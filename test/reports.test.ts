import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { buildReport, type CategoryRow, type MonthRow, type SectionRow } from '../lib/routes/reports';
import { openTestDb, type TestDb } from './fixtures/db';

// Reports: the year overview's numbers come from year_report on a real Postgres, and
// buildReport lays them out by section, category and month.

let t: TestDb;

before(async () => {
  t = await openTestDb();
});

after(async () => {
  await t.pg.close();
});

const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

describe('year_report', () => {
  test('per category and month: budget and spent, refunds lowering spent, income negative', async () => {
    const user = await t.newUser('report');
    const sections = await t.rows<{ id: string; kind: string }>(`select * from ensure_sections($1)`, [user]);
    const section = (kind: string) => sections.find((s) => s.kind === kind)!.id;
    const cat = async (kind: string, name: string) =>
      (await t.one<{ id: string }>(`select create_category($1, $2, $3) as id`, [user, section(kind), name])).id;
    const groceries = await cat('expenses', 'Groceries');
    const salary = await cat('income', 'Salary');
    const dec = (await t.one<{ id: string }>(`select start_month($1, '2026-12-01', 1000) as id`, [user])).id;
    await t.pg.query(`select set_budget($1, $2, $3, 3000)`, [user, dec, groceries]);
    const jan = (await t.one<{ id: string }>(`select start_month($1, '2027-01-01', null) as id`, [user])).id;
    const tx = async (amount: number, booking: string) =>
      (await t.one<{ id: string }>(
        `insert into bank_transactions (user_id, account_id, booking_date, amount, currency, raw)
         values ($1, 'acc', $2, $3, 'DKK', '{}') returning id`, [user, booking, amount])).id;
    const file = (id: string, month: string, category: string, amount: number) =>
      t.pg.query(`insert into filings (user_id, transaction_id, month_id, category_id, amount) values ($1, $2, $3, $4, $5)`,
        [user, id, month, category, amount]);
    await file(await tx(-500, '2026-12-10'), dec, groceries, -500);
    await file(await tx(120, '2026-12-12'), dec, groceries, 120);
    await file(await tx(28500, '2026-12-25'), dec, salary, 28500);
    await file(await tx(-200, '2027-01-05'), jan, groceries, -200);

    const rows = await t.rows<{ category_id: string; month: unknown; budget: string | null; spent: string }>(
      `select * from year_report($1, 2026)`, [user]);
    const got = rows.map((r) => [r.category_id, day(r.month), r.budget === null ? null : Number(r.budget), Number(r.spent)]);
    assert.deepEqual(got.sort(), [
      [groceries, '2026-12-01', 3000, 380],
      [salary, '2026-12-01', null, -28500],
    ].sort());

    const next = await t.rows<{ category_id: string; budget: string | null; spent: string }>(
      `select * from year_report($1, 2027)`, [user]);
    assert.deepEqual(next.map((r) => [r.category_id, Number(r.budget), Number(r.spent)]), [[groceries, 3000, 200]]);
  });

  test("another user's months and filings never appear", async () => {
    const a = await t.newUser('report-a');
    const b = await t.newUser('report-b');
    const sections = await t.rows<{ id: string; kind: string }>(`select * from ensure_sections($1)`, [b]);
    const cat = (await t.one<{ id: string }>(`select create_category($1, $2, 'Rent') as id`,
      [b, sections.find((s) => s.kind === 'bills')!.id])).id;
    const m = (await t.one<{ id: string }>(`select start_month($1, '2026-12-01', 0) as id`, [b])).id;
    await t.pg.query(`select set_budget($1, $2, $3, 9000)`, [b, m, cat]);
    assert.deepEqual(await t.rows(`select * from year_report($1, 2026)`, [a]), []);
  });

  test('only the service role may run it', async () => {
    const r = await t.one<{ ok: boolean }>(
      `select has_function_privilege('anon', 'public.year_report(uuid,integer)', 'execute') as ok`);
    assert.equal(r.ok, false);
  });
});

describe('buildReport', () => {
  const sections: SectionRow[] = [
    { id: 's2', kind: 'expenses', position: 1 },
    { id: 's1', kind: 'income', position: 0 },
  ];
  const categories: CategoryRow[] = [
    { id: 'g', sectionKind: 'expenses', name: 'Groceries', archived: false, position: 0 },
    { id: 'old', sectionKind: 'expenses', name: 'Old', archived: true, position: 1 },
    { id: 'gone', sectionKind: 'expenses', name: 'Gone', archived: true, position: 2 },
    { id: 'sal', sectionKind: 'income', name: 'Salary', archived: false, position: 0 },
  ];
  const months: MonthRow[] = [
    { month: '2025-12-01', carryIn: 500, income: 0, spent: 0, budgeted: 0, leftover: 500 },
    { month: '2026-01-01', carryIn: 500, income: 1000, spent: 300.1, budgeted: 800, leftover: 1199.9 },
    { month: '2026-02-01', carryIn: 1199.9, income: 0, spent: 99.95, budgeted: 800, leftover: 1099.95 },
  ];
  const report = buildReport(2026, sections, categories, [
    { categoryId: 'g', month: '2026-01-01', budget: 800, spent: 0.1 },
    { categoryId: 'old', month: '2026-01-01', budget: null, spent: 300 },
    { categoryId: 'g', month: '2026-02-01', budget: 800, spent: 99.95 },
    { categoryId: 'sal', month: '2026-01-01', budget: null, spent: -1000 },
  ], months);

  test("columns are the year's started months; years lists every year with a month", () => {
    assert.deepEqual(report.months, ['2026-01-01', '2026-02-01']);
    assert.deepEqual(report.years, [2025, 2026]);
  });

  test('sections in order; archived categories only when used in the year; zeros fill gaps', () => {
    assert.deepEqual(report.sections.map((s) => s.kind), ['income', 'expenses']);
    const expenses = report.sections[1];
    assert.deepEqual(expenses.categories.map((c) => c.name), ['Groceries', 'Old']);
    const old = expenses.categories[1];
    assert.deepEqual(old.months, [
      { month: '2026-01-01', budget: null, spent: 300 },
      { month: '2026-02-01', budget: null, spent: 0 },
    ]);
  });

  test('row and section totals add up to the cent', () => {
    const expenses = report.sections[1];
    assert.equal(expenses.categories[0].budget, 1600);
    assert.equal(expenses.categories[0].spent, 100.05);
    assert.deepEqual(expenses.totals, [
      { month: '2026-01-01', budget: 800, spent: 300.1 },
      { month: '2026-02-01', budget: 800, spent: 99.95 },
    ]);
  });

  test('the trend carries each month in and shows what it added', () => {
    assert.deepEqual(report.trend, [
      { month: '2026-01-01', carryIn: 500, net: 699.9, leftover: 1199.9 },
      { month: '2026-02-01', carryIn: 1199.9, net: -99.95, leftover: 1099.95 },
    ]);
  });

  test('a year with no months is empty but keeps its sections', () => {
    const empty = buildReport(2030, sections, categories, [], months);
    assert.deepEqual(empty.months, []);
    assert.deepEqual(empty.trend, []);
    assert.equal(empty.sections[1].categories.length, 1);
  });
});
