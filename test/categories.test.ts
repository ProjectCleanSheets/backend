import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { openTestDb, type TestDb } from './fixtures/db';

// Categories and budgets: the database functions the backend calls, on a real Postgres.

let t: TestDb;

before(async () => {
  t = await openTestDb();
});

after(async () => {
  await t.pg.close();
});

type Section = { id: string; kind: string; position: number };

async function userWithSections(subject: string) {
  const user = await t.newUser(subject);
  const sections = await t.rows<Section>(`select * from ensure_sections($1)`, [user]);
  const section = (kind: string) => sections.find((s) => s.kind === kind)!.id;
  return { user, section };
}

async function create(user: string, section: string, name: string): Promise<string> {
  return (await t.one<{ id: string }>(`select create_category($1, $2, $3) as id`, [user, section, name])).id;
}

async function order(user: string, section: string): Promise<string[]> {
  const rows = await t.rows<{ name: string }>(
    `select name from categories where user_id = $1 and section_id = $2 and archived_at is null order by position`,
    [user, section]);
  return rows.map((r) => r.name);
}

async function newMonth(user: string, month = '2027-01-01'): Promise<string> {
  return (await t.one<{ id: string }>(
    `insert into months (user_id, month) values ($1, $2) returning id`, [user, month])).id;
}

async function closeMonth(month: string): Promise<void> {
  await t.pg.query(`update months set status = 'closed', closed_at = now() where id = $1`, [month]);
}

async function file(user: string, month: string, category: string, amount: number): Promise<void> {
  const tx = (await t.one<{ id: string }>(
    `insert into bank_transactions (user_id, account_id, booking_date, amount, currency, raw)
     values ($1, 'acc', '2027-01-10', $2, 'DKK', '{}') returning id`, [user, amount])).id;
  await t.pg.query(
    `insert into filings (user_id, transaction_id, month_id, category_id, amount) values ($1, $2, $3, $4, $5)`,
    [user, tx, month, category, amount]);
}

async function budgetIn(month: string, category: string): Promise<string | undefined> {
  const rows = await t.rows<{ amount: string }>(
    `select amount from month_budgets where month_id = $1 and category_id = $2`, [month, category]);
  return rows[0]?.amount;
}

describe('sections', () => {
  test('every user gets the five sections in order, once', async () => {
    const user = await t.newUser('sections');
    const first = await t.rows<Section>(`select * from ensure_sections($1)`, [user]);
    assert.deepEqual(first.map((s) => s.kind), ['income', 'expenses', 'bills', 'liabilities', 'savings']);
    const again = await t.rows<Section>(`select * from ensure_sections($1)`, [user]);
    assert.deepEqual(again.map((s) => s.id), first.map((s) => s.id));
  });
});

describe('categories', () => {
  test('a new category goes to the end of its section, its name trimmed', async () => {
    const { user, section } = await userWithSections('create');
    await create(user, section('expenses'), 'Groceries');
    await create(user, section('expenses'), '  Transport ');
    await create(user, section('bills'), 'Rent');
    assert.deepEqual(await order(user, section('expenses')), ['Groceries', 'Transport']);
    assert.deepEqual(await order(user, section('bills')), ['Rent']);
  });

  test("a name already live in the section is refused; another section's is fine", async () => {
    const { user, section } = await userWithSections('names');
    await create(user, section('expenses'), 'Other');
    await t.refused(`select create_category($1, $2, 'other')`, [user, section('expenses')], /unique/);
    await create(user, section('bills'), 'Other');
    await t.refused(`select create_category($1, $2, '   ')`, [user, section('expenses')], /check/);
  });

  test('rename trims, and refuses a name taken in the section', async () => {
    const { user, section } = await userWithSections('rename');
    const food = await create(user, section('expenses'), 'Food');
    await create(user, section('expenses'), 'Fun');
    await t.pg.query(`select rename_category($1, $2, ' Groceries ')`, [user, food]);
    assert.deepEqual(await order(user, section('expenses')), ['Groceries', 'Fun']);
    await t.refused(`select rename_category($1, $2, 'FUN')`, [user, food], /unique/);
  });

  test('reorder takes every live category of the section exactly once', async () => {
    const { user, section } = await userWithSections('reorder');
    const a = await create(user, section('expenses'), 'A');
    const b = await create(user, section('expenses'), 'B');
    const c = await create(user, section('expenses'), 'C');
    const reorder = `select reorder_categories($1, $2, $3::uuid[])`;
    await t.pg.query(reorder, [user, section('expenses'), [c, a, b]]);
    assert.deepEqual(await order(user, section('expenses')), ['C', 'A', 'B']);
    await t.refused(reorder, [user, section('expenses'), [c, a]], /every live category/);
    await t.refused(reorder, [user, section('expenses'), [c, a, a]], /every live category/);
    const elsewhere = await create(user, section('bills'), 'Rent');
    await t.refused(reorder, [user, section('expenses'), [c, a, elsewhere]], /every live category/);
    await t.refused(reorder, [user, section('expenses'), [c, a, null]], /every live category/);
    assert.deepEqual(await order(user, section('expenses')), ['C', 'A', 'B'], 'a refused order changes nothing');
    await t.pg.query(`select archive_category($1, $2)`, [user, b]);
    await t.refused(reorder, [user, section('expenses'), [c, a, b]], /every live category/);
    await t.pg.query(reorder, [user, section('expenses'), [a, c]]);
    assert.deepEqual(await order(user, section('expenses')), ['A', 'C']);
  });

  test('a moved category goes to the end of its new section; a name clash there is refused', async () => {
    const { user, section } = await userWithSections('move');
    const phone = await create(user, section('expenses'), 'Phone');
    await create(user, section('bills'), 'Rent');
    await t.pg.query(`select move_category($1, $2, $3)`, [user, phone, section('bills')]);
    assert.deepEqual(await order(user, section('bills')), ['Rent', 'Phone']);
    assert.deepEqual(await order(user, section('expenses')), []);
    await t.pg.query(`select move_category($1, $2, $3)`, [user, phone, section('bills')]);
    assert.deepEqual(await order(user, section('bills')), ['Rent', 'Phone'], 'moving to its own section changes nothing');
    const otherRent = await create(user, section('expenses'), 'Rent');
    await t.refused(`select move_category($1, $2, $3)`, [user, otherRent, section('bills')], /unique/);
  });

  test('archiving keeps the row and its budgets, frees the name, and cannot be done twice', async () => {
    const { user, section } = await userWithSections('archive');
    const gym = await create(user, section('expenses'), 'Gym');
    const month = await newMonth(user);
    await t.pg.query(`select set_budget($1, $2, $3, 300)`, [user, month, gym]);
    await closeMonth(month);
    await t.pg.query(`select archive_category($1, $2)`, [user, gym]);
    assert.deepEqual(await order(user, section('expenses')), []);
    const kept = await t.one<{ n: number }>(`select count(*)::int as n from month_budgets where category_id = $1`, [gym]);
    assert.equal(kept.n, 1);
    await create(user, section('expenses'), 'Gym');
    await t.refused(`select archive_category($1, $2)`, [user, gym], /category not found/);
    await t.refused(`select rename_category($1, $2, 'X')`, [user, gym], /category not found/);
  });
});

describe('archiving in an open month', () => {
  test('frees the budget where nothing was filed, keeps it where something was', async () => {
    const { user, section } = await userWithSections('archive-open');
    const gym = await create(user, section('expenses'), 'Gym');
    const december = await newMonth(user, '2026-12-01');
    await t.pg.query(`select set_budget($1, $2, $3, 300)`, [user, december, gym]);
    await closeMonth(december);
    const january = await newMonth(user, '2027-01-01');
    await t.pg.query(`select set_budget($1, $2, $3, 800)`, [user, january, gym]);
    await t.pg.query(`select archive_category($1, $2)`, [user, gym]);
    assert.equal(await budgetIn(january, gym), undefined, 'an unused budget in the open month goes');
    assert.equal(await budgetIn(december, gym), '300.00', 'a closed month keeps its budget');

    const food = await create(user, section('expenses'), 'Food');
    await t.pg.query(`select set_budget($1, $2, $3, 500)`, [user, january, food]);
    await file(user, january, food, -120);
    await t.pg.query(`select archive_category($1, $2)`, [user, food]);
    assert.equal(await budgetIn(january, food), '500.00', 'a budget that was spent against stays');
  });

  test('touches only the caller\'s own budgets', async () => {
    const mine = await userWithSections('archive-mine');
    const theirs = await userWithSections('archive-theirs');
    const myGym = await create(mine.user, mine.section('expenses'), 'Gym');
    const theirGym = await create(theirs.user, theirs.section('expenses'), 'Gym');
    const myMonth = await newMonth(mine.user);
    const theirMonth = await newMonth(theirs.user);
    await t.pg.query(`select set_budget($1, $2, $3, 300)`, [mine.user, myMonth, myGym]);
    await t.pg.query(`select set_budget($1, $2, $3, 400)`, [theirs.user, theirMonth, theirGym]);
    await t.refused(`select archive_category($1, $2)`, [theirs.user, myGym], /category not found/);
    await t.pg.query(`select archive_category($1, $2)`, [mine.user, myGym]);
    assert.equal(await budgetIn(myMonth, myGym), undefined);
    assert.equal(await budgetIn(theirMonth, theirGym), '400.00', 'another user\'s open month is untouched');
  });
});

describe('moving across Income', () => {
  test('is refused once the category has filings, allowed before', async () => {
    const { user, section } = await userWithSections('move-income');
    const salary = await create(user, section('income'), 'Salary');
    await t.pg.query(`select move_category($1, $2, $3)`, [user, salary, section('expenses')]);
    await t.pg.query(`select move_category($1, $2, $3)`, [user, salary, section('income')]);
    const month = await newMonth(user);
    const tx = (await t.one<{ id: string }>(
      `insert into bank_transactions (user_id, account_id, booking_date, amount, currency, raw)
       values ($1, 'acc', '2027-01-25', 28500, 'DKK', '{}') returning id`, [user])).id;
    await t.pg.query(
      `insert into filings (user_id, transaction_id, month_id, category_id, amount) values ($1, $2, $3, $4, 28500)`,
      [user, tx, month, salary]);
    await t.refused(`select move_category($1, $2, $3)`, [user, salary, section('expenses')], /out of Income/);
    const food = await create(user, section('expenses'), 'Food');
    await t.pg.query(`select move_category($1, $2, $3)`, [user, food, section('bills')]);
  });
});

describe('budgets', () => {
  test('setting a budget confirms it; setting again updates the one row', async () => {
    const { user, section } = await userWithSections('budget');
    const food = await create(user, section('expenses'), 'Food');
    const month = await newMonth(user);
    await t.pg.query(`select set_budget($1, $2, $3, 2500)`, [user, month, food]);
    await t.pg.query(`select set_budget($1, $2, $3, 2750.50)`, [user, month, food]);
    const rows = await t.rows<{ amount: string; confirmed: boolean }>(
      `select amount, confirmed from month_budgets where month_id = $1`, [month]);
    assert.deepEqual(rows, [{ amount: '2750.50', confirmed: true }]);
    await t.refused(`select set_budget($1, $2, $3, -1)`, [user, month, food], /zero or more/);
    await t.refused(`select set_budget($1, $2, $3, null)`, [user, month, food], /zero or more/);
    await t.refused(`select set_budget($1, $2, $3, 1.005)`, [user, month, food], /two decimals/);
  });

  test('an archived category keeps its old budgets editable but gets no new one', async () => {
    const { user, section } = await userWithSections('budget-archived');
    const gym = await create(user, section('expenses'), 'Gym');
    const january = await newMonth(user, '2027-01-01');
    await t.pg.query(`select set_budget($1, $2, $3, 300)`, [user, january, gym]);
    await closeMonth(january);
    await t.pg.query(`select archive_category($1, $2)`, [user, gym]);
    await t.pg.query(`select set_budget($1, $2, $3, 250)`, [user, january, gym]);
    const february = await newMonth(user, '2027-02-01');
    await t.refused(`select set_budget($1, $2, $3, 300)`, [user, february, gym], /archived category/);
  });

  test('confirming a placeholder keeps its amount', async () => {
    const { user, section } = await userWithSections('confirm');
    const food = await create(user, section('expenses'), 'Food');
    const month = await newMonth(user);
    await t.pg.query(
      `insert into month_budgets (user_id, month_id, category_id, amount) values ($1, $2, $3, 1800)`, [user, month, food]);
    await t.pg.query(`select confirm_budget($1, $2, $3)`, [user, month, food]);
    const row = await t.one<{ amount: string; confirmed: boolean }>(
      `select amount, confirmed from month_budgets where month_id = $1`, [month]);
    assert.deepEqual(row, { amount: '1800.00', confirmed: true });
    const other = await create(user, section('expenses'), 'Other');
    await t.refused(`select confirm_budget($1, $2, $3)`, [user, month, other], /budget not found/);
  });
});

describe("another user's rows", () => {
  test('are never found, changed or used', async () => {
    const a = await userWithSections('owner-a');
    const b = await userWithSections('owner-b');
    const bFood = await create(b.user, b.section('expenses'), 'Food');
    const aMonth = await newMonth(a.user);
    const bMonth = await newMonth(b.user);
    const aFood = await create(a.user, a.section('expenses'), 'Food');

    await t.refused(`select create_category($1, $2, 'X')`, [a.user, b.section('expenses')], /section not found/);
    await t.refused(`select rename_category($1, $2, 'X')`, [a.user, bFood], /category not found/);
    await t.refused(`select move_category($1, $2, $3)`, [a.user, bFood, a.section('bills')], /category not found/);
    await t.refused(`select move_category($1, $2, $3)`, [a.user, aFood, b.section('bills')], /section not found/);
    await t.refused(`select archive_category($1, $2)`, [a.user, bFood], /category not found/);
    await t.refused(`select reorder_categories($1, $2, $3::uuid[])`, [a.user, b.section('expenses'), [bFood]], /section not found/);
    await t.refused(`select set_budget($1, $2, $3, 1)`, [a.user, bMonth, aFood], /month not found/);
    await t.refused(`select set_budget($1, $2, $3, 1)`, [a.user, aMonth, bFood], /category not found/);
    await t.pg.query(`select set_budget($1, $2, $3, 1)`, [b.user, bMonth, bFood]);
    await t.refused(`select confirm_budget($1, $2, $3)`, [a.user, bMonth, bFood], /budget not found/);

    const untouched = await t.one<{ name: string; archived_at: string | null }>(
      `select name, archived_at from categories where id = $1`, [bFood]);
    assert.deepEqual(untouched, { name: 'Food', archived_at: null });
  });
});

describe('every function', () => {
  test('runs only for service_role', async () => {
    const fns = await t.rows<{ name: string; anon: boolean; authed: boolean; service: boolean }>(
      `select p.oid::regprocedure::text as name,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as authed,
              has_function_privilege('service_role', p.oid, 'execute') as service
       from pg_proc p where p.pronamespace = 'public'::regnamespace`);
    assert.ok(fns.length > 0);
    for (const f of fns) {
      assert.deepEqual([f.anon, f.authed, f.service], [false, false, true], f.name);
    }
  });
});
