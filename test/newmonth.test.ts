import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { monthNumber, pickSource } from '../lib/newmonth';
import { startNewMonth } from '../lib/newmonthrun';
import { SaveFlowError } from '../lib/saveflow';
import { formulaMap, type Workbook } from '../lib/sheetedit';
import type { CellValue, TabGrid } from '../lib/sheets';
import { simSheets } from './fixtures/simsheets';
import { gridOf, MAPPING, MONTH, MONTH_MERGES, mergesOf, OVERVIEW, trimmed } from './fixtures/workbook';

// Overview, October and November (the owner's layout); December doesn't exist yet.
function book(overrides: Record<string, CellValue> = {}): Workbook {
  const tab = (title: string, tabId: number, index: number, cells: Record<string, CellValue>, merges: string[] = []): TabGrid => {
    const grid = gridOf(cells);
    const shown = grid.map((row) => row.map((v) => (typeof v === 'string' && /Dec!/.test(v) ? '#REF!' : v)));
    return { title, tabId, index, cells: grid, shown, merges: mergesOf(tabId, merges) };
  };
  return {
    tabs: [
      tab('Overview', 1, 0, OVERVIEW),
      tab('October', 4, 1, { B2: 'October', D18: 1000 }),
      tab('November', 2, 2, { ...MONTH, ...overrides }, MONTH_MERGES),
    ],
    namedRangeTabIds: [],
  };
}
const config = { sheetId: 'id', columnMapping: MAPPING };
const DEC_1 = new Date('2026-12-01T08:00:00Z');
const tabOf = (sim: ReturnType<typeof simSheets>, title: string) => sim.snapshot().tabs.find((t) => t.title === title);
const at = (tab: TabGrid | undefined, ref: string) => {
  const m = /^([A-Z])(\d+)$/.exec(ref)!;
  return tab?.cells[Number(m[2]) - 1]?.[m[1]!.charCodeAt(0) - 65] ?? '';
};

describe('month names and the source tab', () => {
  test('English month names only, any case', () => {
    assert.equal(monthNumber(' december '), 11);
    assert.equal(monthNumber('Dec'), null);
  });

  test('copies the month before; else the last month tab in sheet order', () => {
    const tabs = book().tabs;
    assert.equal(pickSource(tabs, 11)?.title, 'November');
    assert.equal(pickSource(tabs, 0)?.title, 'November'); // no December: latest month tab
    assert.equal(pickSource(tabs, 10)?.title, 'October');
  });
});

describe('startNewMonth', () => {
  test('December from November: formulas intact, carry-over rolled, plain actuals empty', async () => {
    const before = book();
    const sim = simSheets(before);
    const summary = await startNewMonth(sim.sheets, config, {}, DEC_1);
    const dec = tabOf(sim, 'December')!;

    assert.equal(summary.created, true);
    assert.deepEqual([summary.source, summary.target], ['November', 'December']);
    assert.deepEqual(sim.snapshot().tabs.map((t) => t.title), ['Overview', 'October', 'November', 'December']);
    assert.equal(at(dec, 'C8'), '=November!D18');
    assert.deepEqual(summary.referencesRolled, [{ cell: 'December!C8', before: '=October!D18', after: '=November!D18' }]);
    assert.equal(at(dec, 'B2'), 'December');
    assert.deepEqual(summary.labelsRenamed, ['December!B2']);

    // Every formula on the copy is the source's, apart from the rolled reference.
    const nov = formulaMap([tabOf(sim, 'November')!]);
    const decFormulas = formulaMap([dec]);
    assert.equal(decFormulas.size, nov.size);
    assert.equal(summary.formulasKept, nov.size);
    for (const [key, f] of nov) {
      const there = decFormulas.get(key.replace('November!', 'December!'));
      assert.equal(there, key === 'November!C8' ? '=NOVEMBER!D18' : f, key);
    }

    // Actuals: plain numbers gone, budgets and formulas kept.
    for (const ref of ['H13', 'H14', 'N21', 'N29', 'D23', 'D33', 'M36']) assert.equal(at(dec, ref), '', ref);
    assert.deepEqual([at(dec, 'G13'), at(dec, 'M21'), at(dec, 'L36')], [4000, 9000, 1500]);
    assert.equal(at(dec, 'D18'), '=D13+D14-D15-D16-D17');
    assert.ok(summary.cleared.some((c) => c.section === 'Bills' && c.cell === 'December!N21'));
    assert.ok(!summary.cleared.some((c) => c.cell === 'December!H17')); // was already empty

    // Nothing else changed; Overview's "Dec" reference is only proposed.
    assert.deepEqual(trimmed(tabOf(sim, 'November')!.cells), trimmed(before.tabs[2]!.cells));
    assert.deepEqual(trimmed(tabOf(sim, 'Overview')!.cells), trimmed(before.tabs[0]!.cells));
    assert.deepEqual(summary.proposals, [{ cell: 'Overview!C4', before: '=Dec!D23', after: '=December!D23' }]);
  });

  test('a dry run reports the same summary and writes nothing', async () => {
    const sim = simSheets(book());
    const summary = await startNewMonth(sim.sheets, config, { dryRun: true }, DEC_1);
    assert.equal(summary.created, false);
    assert.equal(summary.target, 'December');
    assert.ok(summary.cleared.length > 10);
    assert.equal(sim.batchUpdates(), 0);
    assert.equal(tabOf(sim, 'December'), undefined);
  });

  test('an approved proposal is applied with the month', async () => {
    const sim = simSheets(book());
    await startNewMonth(sim.sheets, config, { approve: ['Overview!C4'] }, DEC_1);
    assert.equal(at(tabOf(sim, 'Overview'), 'C4'), '=December!D23');
  });

  test('approving a cell that has no proposal is refused before anything changes', async () => {
    const sim = simSheets(book());
    await assert.rejects(
      startNewMonth(sim.sheets, config, { approve: ['Overview!B4'] }, DEC_1),
      (err: unknown) => err instanceof SaveFlowError && err.status === 409 && /Overview!B4/.test(err.message),
    );
    assert.equal(sim.batchUpdates(), 0);
  });

  test('refuses a month that already exists', async () => {
    const sim = simSheets(book());
    await assert.rejects(
      startNewMonth(sim.sheets, config, { month: 'november' }, DEC_1),
      (err: unknown) => err instanceof SaveFlowError && /already exists/.test(err.message),
    );
  });

  test('a formula naming a month inside text refuses the month, naming the cell', async () => {
    const sim = simSheets(book({ P5: '=INDIRECT("October!D18")' }));
    await assert.rejects(
      startNewMonth(sim.sheets, config, {}, DEC_1),
      (err: unknown) => err instanceof SaveFlowError && err.status === 409 && /November!P5/.test(err.message),
    );
    assert.equal(sim.batchUpdates(), 0);
  });

  test('a reference that would roll onto a missing tab refuses the month', async () => {
    // November → December rolls "September" to "October" (fine) and "November" to "December" (fine),
    // but "July" would become "August", which doesn't exist.
    const sim = simSheets(book({ P6: '=July!A1' }));
    await assert.rejects(
      startNewMonth(sim.sheets, config, {}, DEC_1),
      (err: unknown) => err instanceof SaveFlowError && /November!P6.*"August"/.test(err.message),
    );
  });

  test('when the copy comes out differently, it is deleted and nothing is left behind', async () => {
    const before = book();
    const sim = simSheets(before, {
      afterDuplicate: (tab) => {
        tab.cells[28]![7] = '=sum(H13:H27)'; // Sheets "shrinks" a total in the copy
      },
    });
    await assert.rejects(
      startNewMonth(sim.sheets, config, { approve: ['Overview!C4'] }, DEC_1),
      (err: unknown) => err instanceof SaveFlowError && err.status === 409 && /December!H29/.test(err.message),
    );
    assert.equal(tabOf(sim, 'December'), undefined);
    assert.deepEqual(formulaMap(sim.snapshot().tabs), formulaMap(before.tabs));
  });

  test("last year's tab with the same name is renamed in the same step", async () => {
    // The owner's layout: last December sits before January, and January's carry-over points at it.
    const before = book();
    before.tabs.splice(1, 0, {
      title: 'December', tabId: 7, index: 1, cells: gridOf({ B2: 'December', H13: 5 }), shown: [], merges: [],
    });
    before.tabs.push({ title: 'January', tabId: 8, index: 9, cells: gridOf({ C8: '=December!D18' }), shown: [], merges: [] });
    before.tabs.forEach((t, i) => (t.index = i));
    const sim = simSheets(before);
    const summary = await startNewMonth(sim.sheets, config, {}, DEC_1);
    assert.deepEqual(summary.archived, { from: 'December', to: 'December 2025' });
    const titles = sim.snapshot().tabs.map((t) => t.title);
    assert.deepEqual(titles, ['Overview', 'December 2025', 'October', 'November', 'December', 'January']);
    assert.equal(at(tabOf(sim, 'December 2025'), 'H13'), 5); // last year's numbers untouched
    assert.equal(at(tabOf(sim, 'January'), 'C8'), "='December 2025'!D18");
    assert.equal(at(tabOf(sim, 'December'), 'C8'), '=November!D18');

    // Running it again finds this year's December after November and refuses.
    await assert.rejects(
      startNewMonth(sim.sheets, config, {}, DEC_1),
      (err: unknown) => err instanceof SaveFlowError && /already exists/.test(err.message),
    );
  });

  test('a failed copy also puts last year\'s name back', async () => {
    const before = book();
    before.tabs.splice(1, 0, { title: 'December', tabId: 7, index: 1, cells: gridOf({ B2: 'December' }), shown: [], merges: [] });
    before.tabs.forEach((t, i) => (t.index = i));
    const sim = simSheets(before, { afterDuplicate: (tab) => { tab.cells[28]![7] = '=sum(H13:H27)'; } });
    await assert.rejects(startNewMonth(sim.sheets, config, {}, DEC_1), SaveFlowError);
    assert.deepEqual(sim.snapshot().tabs.map((t) => t.title), ['Overview', 'December', 'October', 'November']);
  });

  test('a month name that is not English is refused', async () => {
    const sim = simSheets(book());
    await assert.rejects(
      startNewMonth(sim.sheets, config, { month: 'Dezember' }, DEC_1),
      (err: unknown) => err instanceof SaveFlowError && err.status === 400,
    );
  });
});
