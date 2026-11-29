import { readSectionOnTab } from './categoryedit';
import { roundAmount, SaveFlowError, type SheetConfig } from './saveflow';
import { readRange, type Sheets, writeCells } from './sheets';

// Setting a category's budget, and moving budget from one category to another,
// on a month tab. A budget cell holding a formula is never overwritten. A move
// writes both cells in one call, so it can't half-apply, and it is undone by
// moving the same amount back (the response spells that request out).

export interface CellChange {
  cell: string;
  before: number | null;
  after: number;
}

export interface CategoryRef {
  section: string;
  category: string;
}

interface BudgetCell {
  tab: string;
  cell: string;
  value: number | null;
}

/** The category's Budget cell on the tab and its plain value; refuses a formula. */
async function budgetCell(sheets: Sheets, config: SheetConfig, tab: string | undefined, ref: CategoryRef): Promise<BudgetCell> {
  const on = await readSectionOnTab(sheets, config, tab, ref.section);
  if (on.columns.budgetCol === null) {
    throw new SaveFlowError(400, 'INVALID_REQUEST', `No Budget column mapped for section "${ref.section}"`);
  }
  const found = on.categories.find((c) => c.name.toLowerCase() === ref.category.trim().toLowerCase());
  if (!found) {
    throw new SaveFlowError(
      404,
      'CATEGORY_NOT_FOUND',
      `No category "${ref.category}" under section "${ref.section}" in tab "${on.tab.title}"`,
    );
  }
  const cell = `${on.columns.budgetCol}${found.row}`;
  const [[typed] = []] = await readRange(sheets, config.sheetId, on.tab.title, cell, 'FORMULA');
  if (typeof typed === 'string' && typed.startsWith('=')) {
    throw new SaveFlowError(
      409,
      'INVALID_REQUEST',
      `The budget for "${found.name}" (${on.tab.title}!${cell}) is a formula, so it isn't changed; edit it in the sheet`,
    );
  }
  if (typeof typed === 'string' && typed.trim() !== '') {
    throw new SaveFlowError(409, 'INVALID_REQUEST', `${on.tab.title}!${cell} holds text, not a budget`);
  }
  return { tab: on.tab.title, cell, value: typeof typed === 'number' ? typed : null };
}

export async function setBudget(
  sheets: Sheets,
  config: SheetConfig,
  request: { tab?: string; section: string; category: string; budget: number },
): Promise<{ tab: string } & CellChange> {
  const target = await budgetCell(sheets, config, request.tab, request);
  const after = roundAmount(request.budget);
  await writeCells(sheets, config.sheetId, target.tab, [{ cell: target.cell, value: after }]);
  return { tab: target.tab, cell: `${target.tab}!${target.cell}`, before: target.value, after };
}

export async function moveBudget(
  sheets: Sheets,
  config: SheetConfig,
  request: { tab?: string; from: CategoryRef; to: CategoryRef; amount: number },
): Promise<{ tab: string; amount: number; from: CellChange; to: CellChange; undo: { from: CategoryRef; to: CategoryRef; amount: number } }> {
  const from = await budgetCell(sheets, config, request.tab, request.from);
  const to = await budgetCell(sheets, config, request.tab, request.to);
  if (from.cell === to.cell) throw new SaveFlowError(400, 'INVALID_REQUEST', 'Move budget between two different categories');
  const amount = roundAmount(request.amount);
  const fromAfter = roundAmount((from.value ?? 0) - amount);
  if (fromAfter < 0) {
    throw new SaveFlowError(
      409,
      'INVALID_REQUEST',
      `"${request.from.category}" has only ${from.value ?? 0} budgeted, less than ${amount}`,
    );
  }
  const toAfter = roundAmount((to.value ?? 0) + amount);
  await writeCells(sheets, config.sheetId, from.tab, [
    { cell: from.cell, value: fromAfter },
    { cell: to.cell, value: toAfter },
  ]);
  return {
    tab: from.tab,
    amount,
    from: { cell: `${from.tab}!${from.cell}`, before: from.value, after: fromAfter },
    to: { cell: `${to.tab}!${to.cell}`, before: to.value, after: toAfter },
    undo: { from: request.to, to: request.from, amount },
  };
}
