import type { sheets_v4 } from 'googleapis';
import { lettersToIndex, normalizeFormula, referencedSheets, renameSheetRefs, stringLiterals } from './formularefs';
import { cellKey, type FormulaChange, type Workbook } from './sheetedit';
import type { CellValue, TabGrid } from './sheets';

// Plans a new month tab as a copy of the latest one: the copy keeps every formula,
// references to month tabs roll forward by the gap between the two months, plain
// numbers in the mapped Actual cells are emptied, and the old month's name in
// label cells becomes the new one. Formulas on other tabs are never changed
// unless the caller approves the exact proposal. Anything that can't be predicted
// refuses the whole month. Pure: lib/newmonthrun.ts reads, applies and checks.

export const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

/** 0–11 for an English month name (any case, surrounding spaces ignored); null otherwise. */
export function monthNumber(name: string): number | null {
  const i = MONTHS.findIndex((m) => m.toLowerCase() === name.trim().toLowerCase());
  return i === -1 ? null : i;
}

/** The month tab a new month copies: the month before it, else the last month tab in sheet order. */
export function pickSource(tabs: TabGrid[], target: number): TabGrid | null {
  const months = tabs.filter((t) => monthNumber(t.title) !== null);
  const previous = months.find((t) => monthNumber(t.title) === (target + 11) % 12);
  if (previous) return previous;
  const ordered = [...months].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return ordered.filter((t) => monthNumber(t.title) !== target).pop() ?? null;
}

/** A mapped section's category rows on the source tab, and its Actual column. */
export interface SectionRows {
  section: string;
  actualCol: string;
  categories: { row: number; name: string }[];
}

export interface ClearedCell {
  section: string;
  category: string;
  cell: string;
}

export interface NewMonthPlan {
  source: string;
  target: string;
  /** Last year's tab that held the new month's name, renamed to "<Month> <year>" first. */
  archived: { from: string; to: string } | null;
  newTabId: number;
  /** The workbook as it reads once `archived` is renamed: what the copy is checked against. */
  baseline: Workbook;
  /** Cells as they will read on the new tab. */
  cleared: ClearedCell[];
  formulasKept: number;
  referencesRolled: FormulaChange[];
  labelsRenamed: string[];
  /** Other tabs' formulas that point at a missing tab meant to be this month. Applied only when approved. */
  proposals: FormulaChange[];
  /** Other tabs' formulas that already name the new month and start working once it exists. */
  resolves: string[];
  /** Normalized formula per cell on the new tab. */
  expected: Map<string, string>;
  /** New-tab cells allowed to show an error: the source showed one there too. */
  knownErrors: Set<string>;
  requests: sheets_v4.Schema$Request[];
}

export type NewMonthResult = { ok: true; plan: NewMonthPlan } | { ok: false; message: string };

// Functions that read a target from text: a month name inside their strings
// would not roll forward with the references around it.
const TEXT_TARGET = /\b(INDIRECT|IMPORTRANGE)\s*\(/i;
const MONTH_WORD = new RegExp(`\\b(${MONTHS.map((m) => m.slice(0, 3)).join('|')})`, 'i');

function isFormula(v: CellValue | undefined): boolean {
  return typeof v === 'string' && v.startsWith('=');
}

/**
 * Plans `target` (an English month name, in `year`) copied from `source`.
 * `approve` lists proposal cells ("Overview!C4") to apply; `newTabId` is an id
 * no tab uses yet. A tab already holding the name that sits before the source is
 * last year's: it is renamed to "<Month> <year - 1>" in the same update.
 */
export function planNewMonth(
  original: Workbook,
  originalSource: TabGrid,
  target: string,
  year: number,
  sections: SectionRows[],
  approve: string[],
  newTabId: number,
): NewMonthResult {
  const targetNumber = monthNumber(target);
  const sourceNumber = monthNumber(originalSource.title);
  if (targetNumber === null || sourceNumber === null) return refuse(`"${target}" is not a month name`);
  const name = MONTHS[targetNumber];

  let book = original;
  let archived: NewMonthPlan['archived'] = null;
  const rename: sheets_v4.Schema$Request[] = [];
  const taken = original.tabs.find((t) => t.title.trim().toLowerCase() === name.toLowerCase());
  if (taken) {
    if ((taken.index ?? 0) > (originalSource.index ?? 0)) return refuse(`A tab named "${name}" already exists`);
    const to = `${name} ${year - 1}`;
    if (original.tabs.some((t) => t.title.toLowerCase() === to.toLowerCase())) {
      return refuse(`"${taken.title}" is last year's tab, and "${to}" exists too; rename one of them first`);
    }
    archived = { from: taken.title, to };
    book = renameTab(original, taken, to);
    rename.push({ updateSheetProperties: { properties: { sheetId: taken.tabId, title: to }, fields: 'title' } });
  }
  const source = book.tabs.find((t) => t.tabId === originalSource.tabId)!;
  if (book.namedRangeTabIds.includes(source.tabId)) {
    return refuse(`Tab "${source.title}" has named ranges, which a copy would leave pointing at "${source.title}"`);
  }
  const gap = (targetNumber - sourceNumber + 12) % 12;
  const exists = (tab: string) =>
    tab.toLowerCase() === name.toLowerCase() || book.tabs.some((t) => t.title.toLowerCase() === tab.toLowerCase());

  const updates: sheets_v4.Schema$Request[] = [];
  const write = (tabId: number, col: number, row: number, cell: sheets_v4.Schema$CellData) =>
    updates.push({
      updateCells: {
        start: { sheetId: tabId, rowIndex: row - 1, columnIndex: col },
        rows: [{ values: [cell] }],
        fields: 'userEnteredValue',
      },
    });

  // Formulas: copied as they are, with month references rolled forward.
  const expected = new Map<string, string>();
  const referencesRolled: FormulaChange[] = [];
  const labelsRenamed: string[] = [];
  let formulasKept = 0;
  for (let r = 0; r < source.cells.length; r++) {
    const row = source.cells[r] ?? [];
    for (let c = 0; c < row.length; c++) {
      const cellValue = row[c];
      const here = cellKey(source.title, c, r + 1);
      if (!isFormula(cellValue)) {
        const value = cellValue;
        if (typeof value === 'string' && value.trim().toLowerCase() === source.title.trim().toLowerCase()) {
          labelsRenamed.push(cellKey(name, c, r + 1));
          write(newTabId, c, r + 1, { userEnteredValue: { stringValue: value.replace(value.trim(), name) } });
        }
        continue;
      }
      const value = cellValue as string;
      if (TEXT_TARGET.test(value) && stringLiterals(value).some((s) => MONTH_WORD.test(s))) {
        return refuse(`${here} (${value}) names a month inside text, which can't be rolled forward`);
      }
      let missing: string | null = null;
      const rolled = renameSheetRefs(value, (tab) => {
        const n = monthNumber(tab);
        if (n === null) return null;
        const next = MONTHS[(n + gap) % 12];
        if (!exists(next)) missing ??= `refers to "${tab}", which would become "${next}", and there is no such tab`;
        return next;
      });
      if (missing) return refuse(`${here} (${value}) ${missing}`);
      formulasKept++;
      const key = cellKey(name, c, r + 1);
      expected.set(key, normalizeFormula(rolled));
      if (rolled !== value) {
        referencesRolled.push({ cell: key, before: value, after: rolled });
        write(newTabId, c, r + 1, { userEnteredValue: { formulaValue: rolled } });
      }
    }
  }

  // Plain numbers in the mapped Actual cells start the month empty.
  const cleared: ClearedCell[] = [];
  for (const s of sections) {
    const col = lettersToIndex(s.actualCol);
    for (const category of s.categories) {
      if (typeof source.cells[category.row - 1]?.[col] !== 'number') continue;
      cleared.push({ section: s.section, category: category.name, cell: cellKey(name, col, category.row) });
      write(newTabId, col, category.row, {});
    }
  }

  const { proposals, resolves } = otherTabChanges(book, source, name);
  for (const cell of approve) {
    const proposal = proposals.find((p) => p.cell.toLowerCase() === cell.trim().toLowerCase());
    if (!proposal) return refuse(`There is no proposed change for ${cell}; run a dry run and approve one it lists`);
    const at = parseKey(proposal.cell);
    const tab = book.tabs.find((t) => t.title === at.tab)!;
    write(tab.tabId, at.col, at.row, { userEnteredValue: { formulaValue: proposal.after } });
  }

  const knownErrors = new Set<string>();
  source.shown.forEach((row, r) =>
    row.forEach((v, c) => {
      if (typeof v === 'string' && v.startsWith('#')) knownErrors.add(cellKey(name, c, r + 1));
    }),
  );

  return {
    ok: true,
    plan: {
      source: source.title,
      target: name,
      archived,
      newTabId,
      baseline: book,
      cleared,
      formulasKept,
      referencesRolled,
      labelsRenamed,
      proposals,
      resolves,
      expected,
      knownErrors,
      requests: [
        ...rename,
        {
          duplicateSheet: {
            sourceSheetId: source.tabId,
            insertSheetIndex: (source.index ?? 0) + 1,
            newSheetId: newTabId,
            newSheetName: name,
          },
        },
        ...updates,
      ],
    },
  };
}

/**
 * Formulas outside the source tab that point at a tab that doesn't exist and is
 * plainly the new month: its exact name (works once the tab exists), or a
 * shortening like "Dec" (proposed as a rename).
 */
function otherTabChanges(book: Workbook, source: TabGrid, name: string) {
  const proposals: FormulaChange[] = [];
  const resolves: string[] = [];
  const lower = name.toLowerCase();
  const missing = (tab: string) => !book.tabs.some((t) => t.title.toLowerCase() === tab.toLowerCase());
  const meansTarget = (tab: string) => tab.length >= 3 && lower.startsWith(tab.toLowerCase()) && tab.toLowerCase() !== lower;
  for (const tab of book.tabs) {
    if (tab.title === source.title) continue;
    tab.cells.forEach((row, r) =>
      row.forEach((value, c) => {
        if (!isFormula(value)) return;
        const formula = value as string;
        const names = referencedSheets(formula).filter(missing);
        if (names.length === 0) return;
        const key = cellKey(tab.title, c, r + 1);
        if (names.some((n) => n.toLowerCase() === lower)) resolves.push(key);
        if (!names.some(meansTarget)) return;
        const after = renameSheetRefs(formula, (n) => (missing(n) && meansTarget(n) ? name : null));
        proposals.push({ cell: key, before: formula, after });
      }),
    );
  }
  return { proposals, resolves };
}

/** The workbook as Sheets shows it after renaming `tab`: its title and every reference to it change. */
function renameTab(book: Workbook, tab: TabGrid, to: string): Workbook {
  const from = tab.title.toLowerCase();
  const rename = (name: string) => (name.toLowerCase() === from ? to : null);
  return {
    ...book,
    tabs: book.tabs.map((t) => ({
      ...t,
      title: t.tabId === tab.tabId ? to : t.title,
      cells: t.cells.map((row) => row.map((v) => (isFormula(v) ? renameSheetRefs(v as string, rename) : v))),
    })),
  };
}

export function parseKey(key: string): { tab: string; col: number; row: number } {
  const m = /^(.*)!([A-Z]+)(\d+)$/.exec(key)!;
  return { tab: m[1]!, col: lettersToIndex(m[2]!), row: Number(m[3]) };
}

function refuse(message: string): { ok: false; message: string } {
  return { ok: false, message };
}
