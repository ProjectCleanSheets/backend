import {
  AMOUNT_DECIMALS,
  COLUMN_LETTER_PATTERN,
  DEFAULT_ACTUAL_COLUMN,
  DEFAULT_BUDGET_COLUMN,
  DEFAULT_CATEGORY_COLUMN,
  DEFAULT_LEFT_COLUMN,
  SHEET_SCAN_MAX_ROWS,
} from './constants';
import { ApiError } from './errors';
import { buildLogMatcher, LOG_HEADER, LOG_RANGE, LOG_TAB, parseLogRows } from './logtab';
import { findCategoryRow, numberOrNull } from './sheetlayout';
import {
  addHiddenTab,
  appendRow,
  type CellValue,
  readRange,
  readRanges,
  type Sheets,
  type TabInfo,
  writeCell,
} from './sheets';
import { getSupabase } from './supabase';

// The save pipeline shared by POST /api/sheet/save and POST /api/sheet/category
// (create a category + categorize a transaction in one step). Api files never
// import each other (CLAUDE.md), so every piece both endpoints need lives here;
// both must apply the identical dedup gate and `_log`-first write ordering.

export interface SheetConfig {
  sheetId: string;
  columnMapping: Record<
    string,
    { category_col?: string; budget_col?: string; actual_col?: string; left_col?: string }
  >;
}

export async function loadSheetConfig(userId: string): Promise<SheetConfig> {
  const { data, error } = await getSupabase()
    .from('users')
    .select('sheet_id, column_mapping')
    .eq('id', userId)
    .maybeSingle();
  if (error) {
    throw new ApiError(500, 'SUPABASE_ERROR', 'Could not load user config');
  }
  if (!data?.sheet_id) {
    throw new ApiError(
      404,
      'SHEET_NOT_FOUND',
      'No sheet configured — save your sheet via POST /api/user/config first',
    );
  }
  const columnMapping =
    data.column_mapping && typeof data.column_mapping === 'object' ? data.column_mapping : {};
  return { sheetId: data.sheet_id, columnMapping };
}

// The current month tab is matched by English month name (product decision:
// tab detection by month name, e.g. "July"). In a sheet kept in month order, a
// tab with this month's name that sits before last month's tab is last year's:
// writing to it would file this month's money into a closed month, so it counts
// as missing until the new month is started (POST /api/sheet/month).
export function findMonthTab(tabs: TabInfo[], now: Date = new Date()): TabInfo {
  const month = now.getUTCMonth();
  const found = monthTabAt(tabs, month);
  if (typeof found !== 'string') return found;
  throw new ApiError(
    404,
    'SHEET_NOT_FOUND',
    `No tab found for the current month ("${monthName(month)}")${found} — start it with POST /api/sheet/month`,
  );
}

/**
 * The tab a save or undo works on: the one the app has open (`requested`), or
 * the current month's when none is named. A named tab must be a month tab of
 * this year — last year's tab of that name, still sitting before last month's,
 * is refused rather than written to.
 */
export function resolveSaveTab(tabs: TabInfo[], requested: string | undefined, now: Date = new Date()): TabInfo {
  if (requested === undefined) return findMonthTab(tabs, now);
  const wanted = requested.trim().toLowerCase();
  const month = Array.from({ length: 12 }, (_, m) => m).find((m) => monthName(m).toLowerCase() === wanted);
  if (month === undefined) {
    throw new ApiError(404, 'SHEET_NOT_FOUND', `"${requested}" is not a month tab a save can go to`);
  }
  const found = monthTabAt(tabs, month);
  if (typeof found !== 'string') return found;
  throw new ApiError(404, 'SHEET_NOT_FOUND', `No tab found for "${monthName(month)}"${found} — start it with POST /api/sheet/month`);
}

function monthName(m: number): string {
  return new Date(Date.UTC(2000, (m + 12) % 12, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
}

/**
 * The tab named for `month` (0-based), or why there is none: in a sheet kept
 * in month order, a tab of that name before the previous month's is last
 * year's and counts as missing.
 */
function monthTabAt(tabs: TabInfo[], month: number): TabInfo | string {
  const position = (m: number) => tabs.findIndex((t) => t.title.trim().toLowerCase() === monthName(m).toLowerCase());
  const [current, previous, before] = [position(month), position(month - 1), position(month - 2)];
  const inMonthOrder = previous !== -1 && before !== -1 && before < previous;
  if (current === -1) return '';
  if (inMonthOrder && current < previous) return ` (the "${tabs[current]!.title}" tab is last year's)`;
  return tabs[current]!;
}

export interface SectionColumns {
  categoryCol: string;
  budgetCol: string | null;
  actualCol: string;
  leftCol: string | null;
  otherSections: string[];
}

/**
 * Resolves the section's columns from the stored mapping. A section without
 * a mapping entry gets the CLAUDE.md default layout (F/G/H/I). With an entry,
 * budget/left resolve only if actually mapped — guessing a default position
 * inside a custom layout could land on a foreign column.
 */
export function resolveColumns(
  mapping: SheetConfig['columnMapping'],
  section: string,
): SectionColumns {
  const wanted = section.trim().toLowerCase();
  const match = Object.entries(mapping).find(([name]) => name.trim().toLowerCase() === wanted);
  const otherSections = Object.keys(mapping).filter((name) => name !== match?.[0]);

  const columns = match
    ? {
        categoryCol: match[1].category_col ?? DEFAULT_CATEGORY_COLUMN,
        budgetCol: match[1].budget_col ?? null,
        actualCol: match[1].actual_col ?? DEFAULT_ACTUAL_COLUMN,
        leftCol: match[1].left_col ?? null,
      }
    : {
        categoryCol: DEFAULT_CATEGORY_COLUMN,
        budgetCol: DEFAULT_BUDGET_COLUMN,
        actualCol: DEFAULT_ACTUAL_COLUMN,
        leftCol: DEFAULT_LEFT_COLUMN,
      };
  // Mapping values were zod-validated on write; re-check before splicing into
  // an A1 range so a corrupt row can never widen a read/write.
  for (const col of Object.values(columns)) {
    if (col !== null && !COLUMN_LETTER_PATTERN.test(col)) {
      throw new ApiError(500, 'SUPABASE_ERROR', 'Stored column mapping is invalid');
    }
  }
  return { ...columns, otherSections };
}

/**
 * Dedup gate: rejects with 409 when the transaction's composite
 * key already sits in `_log` (booked: id+amount+date, pending: id only — see
 * lib/logtab.ts). The hidden tab is created on the very first save. Must run
 * BEFORE any sheet mutation so a duplicate leaves no partial state behind.
 */
export async function assertNotAlreadySaved(
  sheets: Sheets,
  sheetId: string,
  tabs: TabInfo[],
  tx: { id: string; amount: number; date: string },
): Promise<void> {
  if (tabs.some((tab) => tab.title === LOG_TAB)) {
    const entries = parseLogRows(await readRange(sheets, sheetId, LOG_TAB, LOG_RANGE));
    const alreadySaved = buildLogMatcher(entries);
    if (alreadySaved(tx)) {
      throw new ApiError(409, 'INVALID_REQUEST', 'Transaction already saved to the sheet');
    }
  } else {
    await addHiddenTab(sheets, sheetId, LOG_TAB);
    await appendRow(sheets, sheetId, LOG_TAB, [...LOG_HEADER]);
  }
}

export interface SaveEntry {
  transactionId: string;
  section: string;
  category: string;
  amount: number;
  date: string;
  status: 'booked' | 'pending';
}

/**
 * Appends the `_log` dedup row. Must run BEFORE the Actual cell write, for
 * crash-safety: if the Actual write fails, the log entry blocks a retry
 * from double-counting.
 */
export async function appendLogEntry(
  sheets: Sheets,
  sheetId: string,
  entry: SaveEntry,
): Promise<void> {
  await appendRow(sheets, sheetId, LOG_TAB, [
    entry.transactionId,
    entry.section,
    entry.category,
    entry.amount,
    entry.date,
    entry.status,
    new Date().toISOString(),
  ]);
}

// Currency amounts: keep the read-modify-write result at AMOUNT_DECIMALS so
// float artifacts (195.32000000000001) never land in the sheet.
const AMOUNT_ROUNDING_FACTOR = 10 ** AMOUNT_DECIMALS;

export function roundAmount(value: number): number {
  return Math.round(value * AMOUNT_ROUNDING_FACTOR) / AMOUNT_ROUNDING_FACTOR;
}

/**
 * Reads a section's category and Actual columns in one batchGet. The Actual
 * column does two jobs: it tells a real box title from a summary row labelled
 * like a section (a title never has a number beside it), and it holds the
 * current values a save adds to, so no second read is needed.
 */
export async function readSectionColumns(
  sheets: Sheets,
  sheetId: string,
  tab: string,
  columns: Pick<SectionColumns, 'categoryCol' | 'actualCol'>,
): Promise<{ categoryColumn: CellValue[][]; actualColumn: CellValue[][] }> {
  const [categoryColumn = [], actualColumn = []] = await readRanges(sheets, sheetId, tab, [
    `${columns.categoryCol}1:${columns.categoryCol}${SHEET_SCAN_MAX_ROWS}`,
    `${columns.actualCol}1:${columns.actualCol}${SHEET_SCAN_MAX_ROWS}`,
  ]);
  return { categoryColumn, actualColumn };
}

/** The Actual value on a 1-based row; a blank or non-numeric cell counts as 0. */
export function currentActualAt(actualColumn: CellValue[][], row: number): number {
  return numberOrNull(actualColumn[row - 1]?.[0]) ?? 0;
}

export interface ActualCell {
  row: number;
  cell: string;
  currentActual: number;
}

/**
 * Finds the section+category row in the month tab and its current Actual value.
 * Throws CATEGORY_NOT_FOUND when the box has no such category.
 */
export async function locateActualCell(
  sheets: Sheets,
  config: SheetConfig,
  monthTab: string,
  section: string,
  category: string,
): Promise<ActualCell> {
  const columns = resolveColumns(config.columnMapping, section);
  const { categoryColumn, actualColumn } = await readSectionColumns(
    sheets,
    config.sheetId,
    monthTab,
    columns,
  );
  const row = findCategoryRow(categoryColumn, section, category, columns.otherSections, actualColumn);
  if (row === null) {
    throw new ApiError(
      404,
      'CATEGORY_NOT_FOUND',
      `No row for category "${category}" under section "${section}" in tab "${monthTab}"`,
    );
  }
  return { row, cell: `${columns.actualCol}${row}`, currentActual: currentActualAt(actualColumn, row) };
}

/**
 * Adds `amount` (negative to undo) to the Actual cell and writes the rounded
 * total back as a plain number. Returns the new total. The Left column is never
 * touched: it is a formula.
 */
export async function addToActual(
  sheets: Sheets,
  sheetId: string,
  tab: string,
  target: ActualCell,
  amount: number,
): Promise<number> {
  const newActual = roundAmount(target.currentActual + amount);
  await writeCell(sheets, sheetId, tab, target.cell, newActual);
  return newActual;
}
