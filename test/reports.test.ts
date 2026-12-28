import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { budgetYear, buildReport, type CategoryRow, type MonthRow, type SectionRow } from '../lib/routes/reports';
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

    // December 2026 opens budget year 2027, so both months are in it.
    const rows = await t.rows<{ category_id: string; month: unknown; budget: string | null; spent: string }>(
      `select * from year_report($1, 2027)`, [user]);
    const got = rows.map((r) => [r.category_id, day(r.month), r.budget === null ? null : Number(r.budget), Number(r.spent)]);
    assert.deepEqual(got.sort(), [
      [groceries, '2026-12-01', 3000, 380],
      [salary, '2026-12-01', null, -28500],
      [groceries, '2027-01-01', 3000, 200],
    ].sort());
    assert.deepEqual(await t.rows(`select * from year_report($1, 2026)`, [user]), []);

    // The grid and the totals row come from two functions; they must agree.
    const summaries = await t.rows<Record<string, unknown>>(`select * from month_summaries($1)`, [user]);
    const cats = await t.rows<{ id: string; section_id: string; name: string; position: number }>(
      `select id, section_id, name, position from categories where user_id = $1`, [user]);
    const report = buildReport(2027, sections.map((x, i) => ({ id: x.id, kind: x.kind, position: i })),
      cats.map((c) => ({ id: c.id, name: c.name, position: c.position, archived: false, since: '2026-12-01',
        sectionKind: sections.find((x) => x.id === c.section_id)!.kind })),
      rows.map((r) => ({ categoryId: r.category_id, month: day(r.month), budget: r.budget === null ? null : Number(r.budget), spent: Number(r.spent) })),
      summaries.map((m) => ({ month: day(m.month), status: String(m.status), carryIn: Number(m.carry_in), income: Number(m.income),
        spent: Number(m.spent), budgeted: Number(m.budgeted), leftover: Number(m.leftover) })));
    report.months.forEach((month, i) => {
      const spentBySections = report.sections.filter((x) => x.kind !== 'income').reduce((sum, x) => sum + x.totals[i].spent, 0);
      const income = report.sections.find((x) => x.kind === 'income')!.totals[i].spent;
      assert.equal(spentBySections, report.totals[i].spent, `${month} spent`);
      assert.equal(0 - income, report.totals[i].income, `${month} income`);
    });
    assert.deepEqual(report.totals.map((x) => x.open), [false, true]);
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
    { id: 'g', sectionKind: 'expenses', name: 'Groceries', archived: false, position: 0, since: '2025-12-01' },
    { id: 'old', sectionKind: 'expenses', name: 'Old', archived: true, position: 1, since: '2025-12-01' },
    { id: 'gone', sectionKind: 'expenses', name: 'Gone', archived: true, position: 2, since: '2025-12-01' },
    { id: 'later', sectionKind: 'expenses', name: 'Later', archived: false, position: 3, since: '2026-12-01' },
    { id: 'sal', sectionKind: 'income', name: 'Salary', archived: false, position: 0, since: '2025-12-01' },
  ];
  const months: MonthRow[] = [
    { month: '2025-11-01', status: 'closed', carryIn: 500, income: 0, spent: 0, budgeted: 0, leftover: 500 },
    { month: '2025-12-01', status: 'closed', carryIn: 500, income: 1000, spent: 300.1, budgeted: 800, leftover: 1199.9 },
    { month: '2026-01-01', status: 'open', carryIn: 1199.9, income: 0, spent: 99.95, budgeted: 800, leftover: 1099.95 },
  ];
  const report = buildReport(2026, sections, categories, [
    { categoryId: 'g', month: '2025-12-01', budget: 800, spent: 0.1 },
    { categoryId: 'old', month: '2025-12-01', budget: null, spent: 300 },
    { categoryId: 'g', month: '2026-01-01', budget: 800, spent: 99.95 },
    { categoryId: 'sal', month: '2025-12-01', budget: null, spent: -1000 },
  ], months);

  test("columns are the budget year's started months, December first; years lists each year", () => {
    assert.deepEqual(report.months, ['2025-12-01', '2026-01-01']);
    assert.deepEqual(report.years, [2025, 2026]);
    assert.equal(budgetYear('2025-12-01'), 2026);
    assert.equal(budgetYear('2026-11-01'), 2026);
  });

  test('sections in order; archived ones only when used, live ones only once they exist; zeros fill gaps', () => {
    assert.deepEqual(report.sections.map((s) => s.kind), ['income', 'expenses']);
    const expenses = report.sections[1];
    assert.deepEqual(expenses.categories.map((c) => c.name), ['Groceries', 'Old']);
    const old = expenses.categories[1];
    assert.deepEqual(old.months, [
      { month: '2025-12-01', budget: null, spent: 300 },
      { month: '2026-01-01', budget: null, spent: 0 },
    ]);
  });

  test('row and section totals add up to the cent', () => {
    const expenses = report.sections[1];
    assert.equal(expenses.categories[0].budget, 1600);
    assert.equal(expenses.categories[0].spent, 100.05);
    assert.deepEqual(expenses.totals, [
      { month: '2025-12-01', budget: 800, spent: 300.1 },
      { month: '2026-01-01', budget: 800, spent: 99.95 },
    ]);
  });

  test('the trend carries each month in, shows what it added, and marks the open month', () => {
    assert.deepEqual(report.trend, [
      { month: '2025-12-01', open: false, carryIn: 500, net: 699.9, leftover: 1199.9 },
      { month: '2026-01-01', open: true, carryIn: 1199.9, net: -99.95, leftover: 1099.95 },
    ]);
  });

  test('a year with no months is empty but keeps its sections', () => {
    const empty = buildReport(2030, sections, categories, [], months);
    assert.deepEqual(empty.months, []);
    assert.deepEqual(empty.trend, []);
    assert.equal(empty.sections[1].categories.length, 0);
  });
});
