import { LOG_TAB } from './logtab';
import {
  currentActualAt,
  findMonthTab,
  readSectionColumns,
  resolveColumns,
  SaveFlowError,
  type SectionColumns,
  type SheetConfig,
} from './saveflow';
import { boxOf } from './sheetedit';
import { deleteCategoryRow, insertCategoryRow, type RowEditSummary } from './sheeteditrun';
import { scanSection } from './sheetlayout';
import { listTabInfo, readRange, type Sheets, type TabInfo, writeCell } from './sheets';

// Renaming, adding and removing categories on any month tab, for the app's
// categories editor. Adding and removing go through lib/sheeteditrun.ts, which
// keeps every formula intact or changes nothing; renaming writes the name cell
// only. Shared with POST /api/sheet/category, which also files a transaction.

/** The tab an edit works on: the one named, or the current month's when none is. */
export function resolveEditTab(tabs: TabInfo[], requested: string | undefined): TabInfo {
  if (requested === undefined) return findMonthTab(tabs);
  const wanted = requested.trim().toLowerCase();
  const tab = tabs.find((t) => t.title.trim().toLowerCase() === wanted && t.title !== LOG_TAB);
  if (!tab) throw new SaveFlowError(404, 'SHEET_NOT_FOUND', `No tab "${requested}" in the sheet`);
  return tab;
}

/**
 * Names the box scanners treat as structure would hide the row from every later
 * save: a "Total…" prefix ends a box, a section name starts one.
 */
export function assertNameFits(name: string, section: string, columns: SectionColumns): void {
  const lower = name.trim().toLowerCase();
  const sectionNames = [section, ...columns.otherSections];
  if (/^total\b/i.test(name.trim()) || sectionNames.some((s) => s.trim().toLowerCase() === lower)) {
    throw new SaveFlowError(400, 'INVALID_REQUEST', 'Category name conflicts with the sheet structure');
  }
}

export interface SectionOnTab {
  tab: TabInfo;
  columns: SectionColumns;
  categories: { row: number; name: string }[];
  actualColumn: Awaited<ReturnType<typeof readSectionColumns>>['actualColumn'];
}

/** The section's box on the tab, scanned the way saves scan it. */
export async function readSectionOnTab(
  sheets: Sheets,
  config: SheetConfig,
  tabName: string | undefined,
  section: string,
): Promise<SectionOnTab> {
  const tab = resolveEditTab(await listTabInfo(sheets, config.sheetId), tabName);
  const columns = resolveColumns(config.columnMapping, section);
  const { categoryColumn, actualColumn } = await readSectionColumns(sheets, config.sheetId, tab.title, columns);
  const scan = scanSection(categoryColumn, section, columns.otherSections, actualColumn);
  if (!scan) {
    throw new SaveFlowError(404, 'CATEGORY_NOT_FOUND', `No section "${section}" found in tab "${tab.title}"`);
  }
  return { tab, columns, categories: scan.categories, actualColumn };
}

function findCategory(on: SectionOnTab, section: string, name: string) {
  const found = on.categories.find((c) => c.name.toLowerCase() === name.trim().toLowerCase());
  if (!found) {
    throw new SaveFlowError(
      404,
      'CATEGORY_NOT_FOUND',
      `No category "${name}" under section "${section}" in tab "${on.tab.title}"`,
    );
  }
  return found;
}

function assertNotTaken(on: SectionOnTab, section: string, name: string, except?: number): void {
  if (on.categories.some((c) => c.row !== except && c.name.toLowerCase() === name.trim().toLowerCase())) {
    throw new SaveFlowError(409, 'INVALID_REQUEST', `Category "${name.trim()}" already exists in section "${section}"`);
  }
}

export async function addCategory(
  sheets: Sheets,
  config: SheetConfig,
  request: { tab?: string; section: string; name: string; budget: number | null; dryRun?: boolean },
): Promise<RowEditSummary> {
  const on = await readSectionOnTab(sheets, config, request.tab, request.section);
  if (request.budget !== null && on.columns.budgetCol === null) {
    throw new SaveFlowError(400, 'INVALID_REQUEST', 'No Budget column mapped for this section');
  }
  assertNameFits(request.name, request.section, on.columns);
  assertNotTaken(on, request.section, request.name);
  return insertCategoryRow(
    sheets,
    config.sheetId,
    boxOf(on.tab.title, request.section, on.columns, on.categories),
    request.name.trim(),
    request.budget,
    request.dryRun ?? false,
  );
}

export interface RenameSummary {
  tab: string;
  cell: string;
  before: string;
  after: string;
}

/** Writes the new name into the category's name cell; nothing else changes. */
export async function renameCategory(
  sheets: Sheets,
  config: SheetConfig,
  request: { tab?: string; section: string; name: string; newName: string; dryRun?: boolean },
): Promise<RenameSummary> {
  const on = await readSectionOnTab(sheets, config, request.tab, request.section);
  const target = findCategory(on, request.section, request.name);
  const newName = request.newName.trim();
  assertNameFits(newName, request.section, on.columns);
  assertNotTaken(on, request.section, newName, target.row);

  const cell = `${on.columns.categoryCol}${target.row}`;
  const [[typed] = []] = await readRange(sheets, config.sheetId, on.tab.title, cell, 'FORMULA');
  if (typeof typed === 'string' && typed.startsWith('=')) {
    throw new SaveFlowError(409, 'INVALID_REQUEST', `${on.tab.title}!${cell} holds a formula, so it isn't renamed`);
  }
  if (!request.dryRun) await writeCell(sheets, config.sheetId, on.tab.title, cell, newName);
  return { tab: on.tab.title, cell: `${on.tab.title}!${cell}`, before: target.name, after: newName };
}

/**
 * Removes the category's row. A category with money in it this month is kept
 * unless the caller confirms, since removing the row removes the amount too.
 */
export async function removeCategory(
  sheets: Sheets,
  config: SheetConfig,
  request: { tab?: string; section: string; name: string; confirm?: boolean; dryRun?: boolean },
): Promise<RowEditSummary & { actual: number }> {
  const on = await readSectionOnTab(sheets, config, request.tab, request.section);
  const target = findCategory(on, request.section, request.name);
  const actual = currentActualAt(on.actualColumn, target.row);
  if (actual !== 0 && !request.confirm && !request.dryRun) {
    throw new SaveFlowError(
      409,
      'INVALID_REQUEST',
      `"${target.name}" has ${actual} in Actual this month; send confirm: true to remove it anyway`,
    );
  }
  const summary = await deleteCategoryRow(
    sheets,
    config.sheetId,
    boxOf(on.tab.title, request.section, on.columns, on.categories),
    target.name,
    request.dryRun ?? false,
  );
  return { ...summary, actual };
}
