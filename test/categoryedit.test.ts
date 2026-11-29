import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { addCategory, removeCategory, renameCategory, resolveEditTab } from '../lib/categoryedit';
import { SaveFlowError } from '../lib/saveflow';
import { formulaMap } from '../lib/sheetedit';
import type { TabGrid } from '../lib/sheets';
import { simSheets } from './fixtures/simsheets';
import { MAPPING, workbook } from './fixtures/workbook';

// Overview, November (the owner's layout) and a December with the same layout:
// the editor works on any month tab, not only the current one.
function book() {
  const b = workbook();
  const nov = b.tabs.find((t) => t.title === 'November')!;
  const dec: TabGrid = { ...nov, title: 'December', tabId: 3, cells: nov.cells.map((r) => [...r]), shown: nov.shown.map((r) => [...r]) };
  b.tabs = [b.tabs[0]!, nov, dec];
  return b;
}
const config = { sheetId: 'id', columnMapping: MAPPING };
const cellOf = (sim: ReturnType<typeof simSheets>, tab: string, ref: string) => {
  const m = /^([A-Z])(\d+)$/.exec(ref)!;
  return sim.snapshot().tabs.find((t) => t.title === tab)!.cells[Number(m[2]) - 1]?.[m[1]!.charCodeAt(0) - 65];
};
const rejects = (p: Promise<unknown>, status: number, pattern: RegExp) =>
  assert.rejects(p, (err: unknown) => err instanceof SaveFlowError && err.status === status && pattern.test(err.message));

describe('resolveEditTab', () => {
  test('a named tab, any case; never the _log tab', () => {
    const tabs = [{ title: 'December', tabId: 1 }, { title: '_log', tabId: 2 }];
    assert.equal(resolveEditTab(tabs, ' december ').tabId, 1);
    assert.throws(() => resolveEditTab(tabs, '_log'), SaveFlowError);
    assert.throws(() => resolveEditTab(tabs, 'Juni'), SaveFlowError);
  });
});

describe('category editor', () => {
  test('adds a bill to a future month tab only; formulas there stay intact', async () => {
    const sim = simSheets(book());
    const summary = await addCategory(sim.sheets, config, { tab: 'December', section: 'Bills', name: 'Water', budget: 120 });
    assert.deepEqual([summary.tab, summary.row], ['December', 30]);
    assert.equal(cellOf(sim, 'December', 'K30'), 'Water');
    assert.equal(cellOf(sim, 'December', 'M32'), '=sum(M21:M31)');
    assert.equal(cellOf(sim, 'November', 'K30'), 'Software', 'November is untouched');
  });

  test('a dry run add changes nothing', async () => {
    const sim = simSheets(book());
    const before = formulaMap(sim.snapshot().tabs);
    await addCategory(sim.sheets, config, { tab: 'December', section: 'Expenses', name: 'Pets', budget: null, dryRun: true });
    assert.deepEqual(formulaMap(sim.snapshot().tabs), before);
    assert.equal(sim.batchUpdates(), 0);
  });

  test('refuses a name already in the section, or one that reads as structure', async () => {
    const sim = simSheets(book());
    await rejects(addCategory(sim.sheets, config, { tab: 'December', section: 'Bills', name: 'rent', budget: null }), 409, /already exists/);
    await rejects(addCategory(sim.sheets, config, { tab: 'December', section: 'Bills', name: 'Total bills', budget: null }), 400, /structure/);
  });

  test('renames the name cell only', async () => {
    const sim = simSheets(book());
    const summary = await renameCategory(sim.sheets, config, { tab: 'December', section: 'Bills', name: 'Phone', newName: 'Mobile' });
    assert.deepEqual(summary, { tab: 'December', cell: 'December!K23', before: 'Phone', after: 'Mobile' });
    assert.equal(cellOf(sim, 'December', 'K23'), 'Mobile');
    assert.equal(cellOf(sim, 'December', 'M23'), 200);
    assert.equal(sim.batchUpdates(), 0, 'no structural change');
  });

  test('a rename to a name the section already has is refused; the same name in another case is fine', async () => {
    const sim = simSheets(book());
    await rejects(renameCategory(sim.sheets, config, { tab: 'December', section: 'Bills', name: 'Phone', newName: 'Rent' }), 409, /already exists/);
    const ok = await renameCategory(sim.sheets, config, { tab: 'December', section: 'Bills', name: 'Phone', newName: 'PHONE' });
    assert.equal(ok.after, 'PHONE');
  });

  test('an unknown category is CATEGORY_NOT_FOUND', async () => {
    const sim = simSheets(book());
    await assert.rejects(
      renameCategory(sim.sheets, config, { tab: 'December', section: 'Bills', name: 'Yacht', newName: 'Boat' }),
      (err: unknown) => err instanceof SaveFlowError && err.code === 'CATEGORY_NOT_FOUND',
    );
  });

  test('removing a category with money in it needs confirm', async () => {
    const sim = simSheets(book());
    await rejects(removeCategory(sim.sheets, config, { tab: 'December', section: 'Bills', name: 'Rent' }), 409, /confirm/);
    assert.equal(cellOf(sim, 'December', 'K21'), 'Rent');

    const summary = await removeCategory(sim.sheets, config, { tab: 'December', section: 'Bills', name: 'Rent', confirm: true });
    assert.equal(summary.actual, 9000);
    assert.equal(cellOf(sim, 'December', 'K21'), 'Power');
    assert.equal(cellOf(sim, 'December', 'M30'), '=sum(M21:M29)');
  });

  test('a category with no actual is removed without confirm; a dry run reports the actual', async () => {
    const sim = simSheets(book());
    const dry = await removeCategory(sim.sheets, config, { tab: 'December', section: 'Bills', name: 'Rent', dryRun: true });
    assert.equal(dry.actual, 9000);
    assert.equal(sim.batchUpdates(), 0);
    const done = await removeCategory(sim.sheets, config, { tab: 'December', section: 'Bills', name: 'Music' });
    assert.equal(done.actual, 0);
  });
});
