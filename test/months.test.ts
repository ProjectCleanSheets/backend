import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { ApiError } from '../lib/errors';
import { firstFetchIfNeeded } from '../lib/routes/months';
import { openTestDb, type TestDb } from './fixtures/db';

// Months and money: starting a month, the totals, and carry-ins that follow every
// change, on a real Postgres.

let t: TestDb;

before(async () => {
  t = await openTestDb();
});

after(async () => {
  await t.pg.close();
});

type Summary = {
  id: string; month: unknown; status: string; carry_in: string; income: string;
  spent_expenses: string; spent_bills: string; spent_liabilities: string; spent_savings: string;
  spent: string; leftover: string; budgeted: string; unconfirmed: number; available: string; in_queue: number;
};

async function setup(subject: string) {
  const user = await t.newUser(subject);
  const sections = await t.rows<{ id: string; kind: string }>(`select * from ensure_sections($1)`, [user]);
  const section = (kind: string) => sections.find((s) => s.kind === kind)!.id;
  const category = async (kind: string, name: string) =>
    (await t.one<{ id: string }>(`select create_category($1, $2, $3) as id`, [user, section(kind), name])).id;
  const start = async (month: string, opening?: number) =>
    (await t.one<{ id: string }>(`select start_month($1, $2, $3) as id`, [user, month, opening ?? null])).id;
  const transaction = async (amount: number, booking: string, purchase: string | null = null) =>
    (await t.one<{ id: string }>(
      `insert into bank_transactions (user_id, account_id, booking_date, purchase_date, amount, currency, raw)
       values ($1, 'acc', $2, $3, $4, 'DKK', '{}') returning id`, [user, booking, purchase, amount])).id;
  const file = async (tx: string, month: string, cat: string, amount: number) =>
    (await t.one<{ id: string }>(
      `insert into filings (user_id, transaction_id, month_id, category_id, amount) values ($1, $2, $3, $4, $5) returning id`,
      [user, tx, month, cat, amount])).id;
  const summaries = () => t.rows<Summary>(`select * from month_summaries($1)`, [user]);
  const summary = async (month: string) => (await summaries()).find((s) => monthOf(s.month) === month)!;
  const budget = (month: string, cat: string, amount: number) =>
    t.pg.query(`select set_budget($1, $2, $3, $4)`, [user, month, cat, amount]);
  return { user, section, category, start, transaction, file, summaries, summary, budget };
}

/** PGlite returns dates as Date; compare by calendar month. */
function monthOf(value: unknown): string {
  return value instanceof Date ? value.toISOString().slice(0, 7) : String(value).slice(0, 7);
}

describe('starting months', () => {
  test('the first month takes an opening amount; later ones must follow the latest', async () => {
    const u = await setup('start');
    await u.start('2027-01-01', 1000);
    await t.refused(`select start_month($1, '2027-03-01', null)`, [u.user], /next month to start is 2027-02/);
    await t.refused(`select start_month($1, '2027-01-01', null)`, [u.user], /next month to start is 2027-02/);
    await t.refused(`select start_month($1, '2027-02-01', 50)`, [u.user], /only the first month/);
    await t.refused(`select start_month($1, '2027-02-15', null)`, [u.user], /first day/);
    await u.start('2027-02-01');
    const months = await t.rows<{ month: unknown; status: string; closed: boolean }>(
      `select month, status, closed_at is not null as closed from months where user_id = $1 order by month`, [u.user]);
    assert.deepEqual(months.map((m) => [monthOf(m.month), m.status, m.closed]),
      [['2027-01', 'closed', true], ['2027-02', 'open', false]]);
  });

  test("starting a month carries the last one's leftover in and copies live budgets as placeholders", async () => {
    const u = await setup('carry');
    const salary = await u.category('income', 'Salary');
    const food = await u.category('expenses', 'Food');
    const rent = await u.category('bills', 'Rent');
    const gym = await u.category('expenses', 'Gym');
    const jan = await u.start('2027-01-01', 500);
    await u.budget(jan, food, 3000);
    await u.budget(jan, rent, 9000);
    await u.budget(jan, gym, 300);
    await u.file(await u.transaction(28500, '2027-01-25'), jan, salary, 28500);
    await u.file(await u.transaction(-2400, '2027-01-10'), jan, food, -2400);
    await u.file(await u.transaction(-9000, '2027-01-01'), jan, rent, -9000);
    await u.file(await u.transaction(-150, '2027-01-12'), jan, gym, -150);
    await t.pg.query(`select archive_category($1, $2)`, [u.user, gym]);

    const feb = await u.start('2027-02-01');
    const s = await u.summary('2027-02');
    assert.equal(s.carry_in, '17450.00'); // 500 + 28500 − 2400 − 9000 − 150
    const placeholders = await t.rows<{ category_id: string; amount: string; confirmed: boolean }>(
      `select category_id, amount, confirmed from month_budgets where month_id = $1 order by amount`, [feb]);
    assert.deepEqual(placeholders, [
      { category_id: food, amount: '3000.00', confirmed: false },
      { category_id: rent, amount: '9000.00', confirmed: false },
    ]);
    assert.equal(s.budgeted, '12000.00', 'placeholders count as budgeted');
    assert.equal(s.unconfirmed, 2);
    assert.equal(s.available, '5450.00');
  });

  test('an unknown user is refused', async () => {
    await t.refused(`select start_month('00000000-0000-0000-0000-000000000000', '2027-01-01', null)`, [], /user not found/);
  });

  test('no opening means 0; an opening with three decimals is refused', async () => {
    const u = await setup('opening');
    await t.refused(`select start_month($1, '2027-01-01', 10.005)`, [u.user], /two decimals/);
    await u.start('2027-01-01');
    assert.equal((await u.summary('2027-01')).carry_in, '0.00');
  });

  test('changing the opening amount moves every later carry-in', async () => {
    const u = await setup('set-opening');
    await t.refused(`select set_opening($1, 100)`, [u.user], /no month started/);
    const food = await u.category('expenses', 'Food');
    const jan = await u.start('2027-01-01', 1000);
    await u.file(await u.transaction(-300, '2027-01-04'), jan, food, -300);
    await u.start('2027-02-01');
    await u.start('2027-03-01');
    await t.pg.query(`select set_opening($1, 2500)`, [u.user]);
    assert.deepEqual((await u.summaries()).map((s) => s.carry_in), ['2500.00', '2200.00', '2200.00']);
  });
});

describe('a month’s money', () => {
  test('income, spent by section, a refund, leftover, budgeted and available', async () => {
    const u = await setup('money');
    const salary = await u.category('income', 'Salary');
    const food = await u.category('expenses', 'Food');
    const rent = await u.category('bills', 'Rent');
    const loan = await u.category('liabilities', 'Loan');
    const saving = await u.category('savings', 'Saving');
    const jan = await u.start('2027-01-01', 1000);
    await u.budget(jan, salary, 28000); // an Income target, not spending
    await u.budget(jan, food, 3000);
    await u.budget(jan, rent, 9000);

    await u.file(await u.transaction(28500, '2027-01-25'), jan, salary, 28500);
    await u.file(await u.transaction(-412.80, '2027-01-12'), jan, food, -412.80);
    await u.file(await u.transaction(249, '2027-01-14'), jan, food, 249); // refund into Food
    const split = await u.transaction(-10500, '2027-01-01');
    await u.file(split, jan, rent, -9000);
    await u.file(split, jan, loan, -1500);
    await u.file(await u.transaction(-2000, '2027-01-26'), jan, saving, -2000);

    const s = await u.summary('2027-01');
    assert.deepEqual(
      [s.income, s.spent_expenses, s.spent_bills, s.spent_liabilities, s.spent_savings, s.spent],
      ['28500.00', '163.80', '9000.00', '1500.00', '2000.00', '12663.80']);
    assert.equal(s.leftover, '16836.20'); // 1000 + 28500 − 12663.80
    assert.equal(s.budgeted, '12000.00');
    assert.equal(s.available, '17500.00'); // 1000 + 28500 − 12000
  });

  test('the unfiled count includes months not started yet', async () => {
    const u = await setup('unfiled');
    await u.start('2026-12-01');
    await u.transaction(-100, '2026-12-20');
    await u.transaction(-75, '2027-01-02'); // January isn't started
    assert.equal((await u.summary('2026-12')).in_queue, 1);
    assert.equal((await t.one<{ n: number }>(`select unfiled_count($1) as n`, [u.user])).n, 2);
  });

  test('in_queue counts unfiled transactions by their default month', async () => {
    const u = await setup('queue');
    const food = await u.category('expenses', 'Food');
    const dec = await u.start('2026-12-01');
    await u.start('2027-01-01');
    await u.transaction(-100, '2026-12-20');
    await u.transaction(-50, '2027-01-02', '2026-12-31'); // foreign purchase from December
    await u.transaction(-75, '2027-01-05');
    await u.file(await u.transaction(-20, '2026-12-22'), dec, food, -20);
    assert.equal((await u.summary('2026-12')).in_queue, 2);
    assert.equal((await u.summary('2027-01')).in_queue, 1);
  });
});

describe('a month that ends negative', () => {
  test('makes the next pot start lower', async () => {
    const u = await setup('overspent');
    const food = await u.category('expenses', 'Food');
    const jan = await u.start('2027-01-01', 200);
    await u.file(await u.transaction(-650, '2027-01-09'), jan, food, -650);
    await u.start('2027-02-01');
    assert.equal((await u.summary('2027-01')).leftover, '-450.00');
    assert.equal((await u.summary('2027-02')).carry_in, '-450.00');
  });
});

describe('a change in a closed month', () => {
  test('reaches every later carry-in, and undoing it restores them', async () => {
    const u = await setup('reflow');
    const food = await u.category('expenses', 'Food');
    const jan = await u.start('2027-01-01', 1000);
    const feb = await u.start('2027-02-01');
    await u.file(await u.transaction(-100, '2027-02-03'), feb, food, -100);
    await u.start('2027-03-01');
    const carries = async () => (await u.summaries()).map((s) => s.carry_in);
    assert.deepEqual(await carries(), ['1000.00', '1000.00', '900.00']);

    const late = await u.file(await u.transaction(-250, '2027-02-01', '2027-01-30'), jan, food, -250);
    assert.deepEqual(await carries(), ['1000.00', '750.00', '650.00']);

    await t.pg.query(`update filings set amount = -300 where id = $1`, [late]);
    assert.deepEqual(await carries(), ['1000.00', '700.00', '600.00']);

    await t.pg.query(`update filings set month_id = $2 where id = $1`, [late, feb]);
    assert.deepEqual(await carries(), ['1000.00', '1000.00', '600.00']);

    await t.pg.query(`delete from filings where id = $1`, [late]);
    assert.deepEqual(await carries(), ['1000.00', '1000.00', '900.00']);
  });

  test('a split saved in one statement carries forward like single filings', async () => {
    const u = await setup('split-statement');
    const food = await u.category('expenses', 'Food');
    const fun = await u.category('expenses', 'Fun');
    const jan = await u.start('2027-01-01', 1000);
    await u.start('2027-02-01');
    const tx = await u.transaction(-300, '2027-01-08');
    await t.pg.query(
      `insert into filings (user_id, transaction_id, month_id, category_id, amount)
       values ($1, $2, $3, $4, -200), ($1, $2, $3, $5, -100)`, [u.user, tx, jan, food, fun]);
    assert.equal((await u.summary('2027-02')).carry_in, '700.00');
  });

  test('moving a category between spending sections leaves every leftover as it is', async () => {
    const u = await setup('move-section');
    const phone = await u.category('expenses', 'Phone');
    const jan = await u.start('2027-01-01', 1000);
    await u.file(await u.transaction(-199, '2027-01-03'), jan, phone, -199);
    await u.start('2027-02-01');
    await t.pg.query(`select move_category($1, $2, $3)`, [u.user, phone, u.section('bills')]);
    const s = await u.summary('2027-01');
    assert.deepEqual([s.spent_expenses, s.spent_bills, s.leftover], ['0.00', '199.00', '801.00']);
    assert.equal((await u.summary('2027-02')).carry_in, '801.00');
  });

  test('wiping the user in the account-deletion order works with the trigger live', async () => {
    const u = await setup('wipe');
    const food = await u.category('expenses', 'Food');
    const jan = await u.start('2027-01-01', 1000);
    await u.file(await u.transaction(-10, '2027-01-03'), jan, food, -10);
    await u.start('2027-02-01');
    for (const table of ['filings', 'month_budgets', 'bank_balances', 'bank_transactions', 'categories', 'sections', 'months', 'users']) {
      await t.pg.query(`delete from ${table} where ${table === 'users' ? 'id' : 'user_id'} = $1`, [u.user]);
    }
    assert.equal((await t.one<{ n: number }>(`select count(*)::int as n from months where user_id = $1`, [u.user])).n, 0);
  });

  test("never touches another user's months", async () => {
    const a = await setup('reflow-a');
    const b = await setup('reflow-b');
    const aFood = await a.category('expenses', 'Food');
    const aJan = await a.start('2027-01-01', 100);
    await a.start('2027-02-01');
    await b.start('2027-01-01', 5000);
    await b.start('2027-02-01');
    await a.file(await a.transaction(-40, '2027-01-04'), aJan, aFood, -40);
    assert.deepEqual((await b.summaries()).map((s) => s.carry_in), ['5000.00', '5000.00']);
    assert.deepEqual((await a.summaries()).map((s) => s.carry_in), ['100.00', '60.00']);
  });
});

describe('still reserved', () => {
  test('is booked − available of the latest balance per account in the user’s currency, null before any', async () => {
    const u = await setup('reserved');
    await t.pg.query(`update users set currency = 'DKK' where id = $1`, [u.user]);
    assert.equal((await t.one<{ r: string | null }>(`select still_reserved($1) as r`, [u.user])).r, null);
    const add = `insert into bank_balances (user_id, account_id, booked, available, currency, fetched_at)
                 values ($1, $2, $3, $4, 'DKK', $5)`;
    await t.pg.query(add, [u.user, 'main', 15000, 14000, '2027-01-05T08:00:00Z']);
    await t.pg.query(add, [u.user, 'main', 15174.87, 12475.32, '2027-01-06T08:00:00Z']);
    await t.pg.query(add, [u.user, 'card', 500, 450, '2027-01-06T08:00:00Z']);
    await t.pg.query(
      `insert into bank_balances (user_id, account_id, booked, available, currency) values ($1, 'eur', 90, 10, 'EUR')`,
      [u.user]);
    assert.equal((await t.one<{ r: string }>(`select still_reserved($1) as r`, [u.user])).r, '2749.55',
      'another currency is left out');
  });
});

describe('the first bank fetch', () => {
  test('fetches once when the bank never has been, so reserved money shows before the Queue', async () => {
    let fetched = 0;
    assert.equal(await firstFetchIfNeeded(async () => false, async () => { fetched += 1; }), true);
    assert.equal(await firstFetchIfNeeded(async () => true, async () => { fetched += 1; }), false);
    assert.equal(fetched, 1);
  });

  test('neither a failed fetch nor a failed check fails the months answer', async () => {
    assert.equal(await firstFetchIfNeeded(async () => false, async () => { throw new Error('bank down'); }), false);
    assert.equal(await firstFetchIfNeeded(async () => { throw new Error('db down'); }, async () => {}), false);
    assert.equal(await firstFetchIfNeeded(async () => false,
      async () => { throw new ApiError(401, 'BANK_TOKEN_EXPIRED', 'no bank'); }), false);
  });
});
