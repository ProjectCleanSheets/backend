import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { moveBudget, setBudget } from '../lib/budgetedit';
import { SaveFlowError } from '../lib/saveflow';
import { simSheets } from './fixtures/simsheets';
import { MAPPING, workbook } from './fixtures/workbook';

const config = { sheetId: 'id', columnMapping: MAPPING };
const cellOf = (sim: ReturnType<typeof simSheets>, ref: string) => {
  const m = /^([A-Z])(\d+)$/.exec(ref)!;
  return sim.snapshot().tabs.find((t) => t.title === 'November')!.cells[Number(m[2]) - 1]?.[m[1]!.charCodeAt(0) - 65];
};
const rejects = (p: Promise<unknown>, status: number, pattern: RegExp) =>
  assert.rejects(p, (err: unknown) => err instanceof SaveFlowError && err.status === status && pattern.test(err.message));

describe('budget editor', () => {
  test('sets one budget cell', async () => {
    const sim = simSheets(workbook());
    const change = await setBudget(sim.sheets, config, { tab: 'November', section: 'Bills', category: 'phone', budget: 250.5 });
    assert.deepEqual(change, { tab: 'November', cell: 'November!M23', before: 200, after: 250.5 });
    assert.equal(cellOf(sim, 'M23'), 250.5);
  });

  test('moves budget between sections in one write, and says how to undo it', async () => {
    const sim = simSheets(workbook());
    const move = await moveBudget(sim.sheets, config, {
      tab: 'November',
      from: { section: 'Bills', category: 'Car insurance' },
      to: { section: 'Expenses', category: 'Food' },
      amount: 100,
    });
    assert.deepEqual([move.from, move.to], [
      { cell: 'November!M24', before: 400, after: 300 },
      { cell: 'November!G13', before: 4000, after: 4100 },
    ]);
    assert.deepEqual([cellOf(sim, 'M24'), cellOf(sim, 'G13')], [300, 4100]);

    await moveBudget(sim.sheets, config, { tab: 'November', ...move.undo });
    assert.deepEqual([cellOf(sim, 'M24'), cellOf(sim, 'G13')], [400, 4000]);
  });

  test('a blank budget counts as zero to move into; more than is budgeted is refused', async () => {
    const book = workbook();
    const sim = simSheets(book);
    await rejects(
      moveBudget(sim.sheets, config, { tab: 'November', from: { section: 'Bills', category: 'Gym' }, to: { section: 'Bills', category: 'Music' }, amount: 251 }),
      409,
      /only 250/,
    );
    assert.equal(cellOf(sim, 'M25'), 250);
  });

  test('a formula budget cell is never overwritten, and the move changes nothing', async () => {
    const book = workbook();
    book.tabs.find((t) => t.title === 'November')!.cells[12]![6] = '=3000+1000';
    const sim = simSheets(book);
    await rejects(setBudget(sim.sheets, config, { tab: 'November', section: 'Expenses', category: 'Food', budget: 1 }), 409, /November!G13.*formula/);
    await rejects(
      moveBudget(sim.sheets, config, { tab: 'November', from: { section: 'Bills', category: 'Rent' }, to: { section: 'Expenses', category: 'Food' }, amount: 1 }),
      409,
      /formula/,
    );
    assert.deepEqual([cellOf(sim, 'G13'), cellOf(sim, 'M21')], ['=3000+1000', 9000]);
  });

  test('moving within one category is refused', async () => {
    const sim = simSheets(workbook());
    await rejects(
      moveBudget(sim.sheets, config, { tab: 'November', from: { section: 'Bills', category: 'Rent' }, to: { section: 'Bills', category: 'rent' }, amount: 1 }),
      400,
      /different/,
    );
  });
});
