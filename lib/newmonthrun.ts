import { randomInt } from 'node:crypto';
import { SHEET_SCAN_MAX_ROWS } from './constants';
import { normalizeFormula } from './formularefs';
import { LOG_TAB } from './logtab';
import { monthNumber, MONTHS, type NewMonthPlan, parseKey, pickSource, planNewMonth, type SectionRows } from './newmonth';
import { resolveColumns, type SheetConfig } from './saveflow';
import { errorCells, formulaMap, type Workbook } from './sheetedit';
import { scanSection } from './sheetlayout';
import { batchUpdate, readRanges, readWorkbook, type Sheets } from './sheets';
import { ApiError } from './errors';

// Creates a new month tab from lib/newmonth.ts's plan in one batchUpdate, then
// holds Sheets to it: the copy's formulas, emptied cells and labels must read as
// planned, nothing else in the workbook may change except approved proposals,
// and no new error may appear. On any difference the copy is deleted and the
// approved formulas are put back, so a refused month leaves nothing behind.

export interface NewMonthRequest {
  /** English month name; defaults to the current month. */
  month?: string;
  approve?: string[];
  dryRun?: boolean;
}

export type NewMonthSummary = Omit<NewMonthPlan, 'newTabId' | 'baseline' | 'expected' | 'knownErrors' | 'requests'> & {
  created: boolean;
};

export async function startNewMonth(
  sheets: Sheets,
  config: SheetConfig,
  request: NewMonthRequest,
  now: Date = new Date(),
): Promise<NewMonthSummary> {
  const target = request.month ?? MONTHS[now.getUTCMonth()];
  const targetNumber = monthNumber(target);
  if (targetNumber === null) throw new ApiError(400, 'INVALID_REQUEST', `"${target}" is not an English month name`);

  const read = () => readWorkbook(sheets, config.sheetId, [LOG_TAB]);
  const before = await read();
  const source = pickSource(before.tabs, targetNumber);
  if (!source) throw new ApiError(404, 'SHEET_NOT_FOUND', 'No month tab to copy the new month from');

  const sections = await readSections(sheets, config, source.title);
  const usedIds = new Set(before.tabs.map((t) => t.tabId));
  let newTabId = randomInt(1, 2 ** 31 - 1);
  while (usedIds.has(newTabId)) newTabId = randomInt(1, 2 ** 31 - 1);

  // A month far behind the current one is next year's (January, started in December).
  const year = now.getUTCFullYear() + (targetNumber < now.getUTCMonth() - 6 ? 1 : 0);
  const result = planNewMonth(before, source, target, year, sections, request.approve ?? [], newTabId);
  if (!result.ok) {
    throw new ApiError(409, 'INVALID_REQUEST', `The month was not created, to keep the formulas intact: ${result.message}`);
  }
  const { plan } = result;
  if (!request.dryRun) await applyNewMonth(sheets, config.sheetId, plan, read, request.approve ?? []);

  const { newTabId: _id, baseline: _b, expected: _e, knownErrors: _k, requests: _r, ...summary } = plan;
  return { ...summary, created: !request.dryRun };
}

/** Each mapped section's category rows on the source tab, scanned the way saves scan them. */
async function readSections(sheets: Sheets, config: SheetConfig, tab: string): Promise<SectionRows[]> {
  const names = Object.keys(config.columnMapping);
  const columns = names.map((name) => resolveColumns(config.columnMapping, name));
  const ranges = columns.flatMap((c) => [
    `${c.categoryCol}1:${c.categoryCol}${SHEET_SCAN_MAX_ROWS}`,
    `${c.actualCol}1:${c.actualCol}${SHEET_SCAN_MAX_ROWS}`,
  ]);
  const values = names.length === 0 ? [] : await readRanges(sheets, config.sheetId, tab, ranges);
  return names.flatMap((section, i) => {
    const scan = scanSection(values[2 * i] ?? [], section, columns[i]!.otherSections, values[2 * i + 1] ?? []);
    return scan ? [{ section, actualCol: columns[i]!.actualCol, categories: scan.categories }] : [];
  });
}

/** Problems found after the copy, worst first; empty when Sheets did exactly what was planned. */
export function verifyNewMonth(plan: NewMonthPlan, before: Workbook, after: Workbook, approve: string[]): string[] {
  const problems: string[] = [];
  const copy = after.tabs.find((t) => t.title === plan.target);
  if (!copy) return [`No tab "${plan.target}" after the copy`];

  const now = formulaMap(after.tabs);
  const prefix = `${plan.target}!`;
  for (const [key, want] of plan.expected) {
    if (now.get(key) !== want) problems.push(`${key} reads ${now.get(key) ?? '(empty)'}, expected ${want}`);
  }
  for (const key of now.keys()) {
    if (key.startsWith(prefix) && !plan.expected.has(key)) problems.push(`${key} has an unexpected formula`);
  }
  const cellAt = (key: string) => {
    const at = parseKey(key);
    return copy.cells[at.row - 1]?.[at.col] ?? '';
  };
  for (const c of plan.cleared) if (cellAt(c.cell) !== '') problems.push(`${c.cell} was not emptied`);
  for (const key of plan.labelsRenamed) {
    if (String(cellAt(key)).trim() !== plan.target) problems.push(`${key} does not read "${plan.target}"`);
  }

  // Every other tab reads as before, apart from the approved proposals.
  const wanted = formulaMap(before.tabs);
  for (const p of plan.proposals) {
    if (approve.some((a) => a.trim().toLowerCase() === p.cell.toLowerCase())) wanted.set(p.cell, normalizeFormula(p.after));
  }
  for (const key of new Set([...wanted.keys(), ...now.keys()])) {
    if (key.startsWith(prefix)) continue;
    if (wanted.get(key) !== now.get(key)) problems.push(`${key} changed to ${now.get(key) ?? '(empty)'}`);
  }

  const errorsBefore = errorCells(before.tabs);
  for (const key of errorCells(after.tabs)) {
    const known = key.startsWith(prefix) ? plan.knownErrors.has(key) : errorsBefore.has(key);
    if (!known) problems.push(`${key} now shows an error`);
  }
  return problems;
}

async function applyNewMonth(
  sheets: Sheets,
  sheetId: string,
  plan: NewMonthPlan,
  read: () => Promise<Workbook>,
  approve: string[],
): Promise<void> {
  await batchUpdate(sheets, sheetId, plan.requests);
  const problems = verifyNewMonth(plan, plan.baseline, await read(), approve);
  if (problems.length === 0) return;

  console.error('newmonth: copy did not match the plan, removing it:', problems.slice(0, 5).join('; '));
  const restore = plan.proposals
    .filter((p) => approve.some((a) => a.trim().toLowerCase() === p.cell.toLowerCase()))
    .map((p) => {
      const at = parseKey(p.cell);
      const tab = plan.baseline.tabs.find((t) => t.title === at.tab)!;
      return {
        updateCells: {
          start: { sheetId: tab.tabId, rowIndex: at.row - 1, columnIndex: at.col },
          rows: [{ values: [{ userEnteredValue: { formulaValue: p.before } }] }],
          fields: 'userEnteredValue',
        },
      };
    });
  const unrename = plan.archived
    ? [{ updateSheetProperties: { properties: { sheetId: tabIdOf(plan, plan.archived.to), title: plan.archived.from }, fields: 'title' } }]
    : [];
  await batchUpdate(sheets, sheetId, [{ deleteSheet: { sheetId: plan.newTabId } }, ...restore, ...unrename]);
  throw new ApiError(
    409,
    'INVALID_REQUEST',
    `The new month did not come out as planned, so it was removed: ${problems[0]}`,
  );
}

const tabIdOf = (plan: NewMonthPlan, title: string) => plan.baseline.tabs.find((t) => t.title === title)!.tabId;
