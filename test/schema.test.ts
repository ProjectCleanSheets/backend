import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { OWNED_ROWS } from '../lib/accountdata';

// Every migration, applied in order to a real Postgres (PGlite, in memory), so the
// schema's own rules are tested: RLS and grants on every table, and that one user's
// rows can never point at another user's.

const MIGRATIONS = join(__dirname, '..', 'supabase', 'migrations');
let db: PGlite;

before(async () => {
  db = new PGlite();
  // Supabase's roles, which the migrations grant to.
  await db.exec('create role anon; create role authenticated; create role service_role;');
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
});

after(async () => {
  await db.close();
});

async function rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await db.query<T>(sql, params)).rows;
}

async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
  const [row] = await rows<T>(sql, params);
  return row;
}

async function refused(sql: string, params: unknown[], why: RegExp): Promise<void> {
  await assert.rejects(db.query(sql, params), why);
}

async function newUser(subject: string): Promise<string> {
  const row = await one<{ id: string }>(
    `insert into users (auth_provider, provider_subject) values ('test', $1) returning id`,
    [subject],
  );
  return row.id;
}

/** A user with one section, category, month and transaction. */
async function seed(subject: string) {
  const user = await newUser(subject);
  const section = (await one<{ id: string }>(
    `insert into sections (user_id, kind, position) values ($1, 'expenses', 1) returning id`, [user])).id;
  const category = (await one<{ id: string }>(
    `insert into categories (user_id, section_id, name, position) values ($1, $2, 'Groceries', 1) returning id`,
    [user, section])).id;
  const month = (await one<{ id: string }>(
    `insert into months (user_id, month) values ($1, '2027-01-01') returning id`, [user])).id;
  const transaction = (await one<{ id: string }>(
    `insert into bank_transactions (user_id, account_id, booking_date, amount, currency, raw)
     values ($1, 'acc', '2027-01-05', -142.50, 'DKK', '{}') returning id`, [user])).id;
  return { user, section, category, month, transaction };
}

describe('every table', () => {
  test('has RLS on, a user_id (or is users) and grants only to service_role', async () => {
    const tables = await rows<{ relname: string; relrowsecurity: boolean }>(
      `select relname, relrowsecurity from pg_class
       where relnamespace = 'public'::regnamespace and relkind = 'r'`);
    assert.deepEqual(tables.map((t) => t.relname).sort(), OWNED_ROWS.map((r) => r.table).sort());
    for (const { relname, relrowsecurity } of tables) {
      assert.ok(relrowsecurity, `${relname} has RLS off`);
      const grantees = await rows<{ grantee: string }>(
        `select distinct grantee from information_schema.role_table_grants
         where table_schema = 'public' and table_name = $1 and grantee in ('anon', 'authenticated', 'service_role')`,
        [relname]);
      assert.deepEqual(grantees.map((g) => g.grantee), ['service_role'], `${relname} grants`);
    }
  });

  test('wipe order deletes children before the rows they point at', async () => {
    const order = OWNED_ROWS.map((r) => r.table);
    const fks = await rows<{ child: string; parent: string }>(
      `select conrelid::regclass::text as child, confrelid::regclass::text as parent
       from pg_constraint where contype = 'f' and connamespace = 'public'::regnamespace`);
    assert.ok(fks.length > 0);
    for (const { child, parent } of fks) {
      if (child === parent) continue;
      assert.ok(order.indexOf(child) < order.indexOf(parent), `${child} is wiped after ${parent}`);
    }
  });

  test('the wipe list leaves nothing of the user behind and nothing of anyone else', async () => {
    const mine = await seed('wipe-mine');
    const theirs = await seed('wipe-theirs');
    await db.query(
      `insert into filings (user_id, transaction_id, month_id, category_id, amount) values ($1, $2, $3, $4, -142.50)`,
      [mine.user, mine.transaction, mine.month, mine.category]);
    for (const { table, column } of OWNED_ROWS) {
      await db.query(`delete from ${table} where ${column} = $1`, [mine.user]);
    }
    for (const { table, column } of OWNED_ROWS) {
      const left = await one<{ n: number }>(`select count(*)::int as n from ${table} where ${column} = $1`, [mine.user]);
      assert.equal(left.n, 0, `${table} still holds the user's rows`);
    }
    const kept = await one<{ n: number }>(`select count(*)::int as n from categories where user_id = $1`, [theirs.user]);
    assert.equal(kept.n, 1);
  });
});

describe('ownership', () => {
  test("a filing can't point at another user's transaction, month or category", async () => {
    const a = await seed('own-a');
    const b = await seed('own-b');
    const insert = `insert into filings (user_id, transaction_id, month_id, category_id, amount) values ($1, $2, $3, $4, -10)`;
    await refused(insert, [a.user, b.transaction, a.month, a.category], /foreign key/);
    await refused(insert, [a.user, a.transaction, b.month, a.category], /foreign key/);
    await refused(insert, [a.user, a.transaction, a.month, b.category], /foreign key/);
    await db.query(insert, [a.user, a.transaction, a.month, a.category]);
  });

  test("a budget or category can't point at another user's month, category or section", async () => {
    const a = await seed('own-c');
    const b = await seed('own-d');
    const budget = `insert into month_budgets (user_id, month_id, category_id, amount) values ($1, $2, $3, 100)`;
    await refused(budget, [a.user, b.month, a.category], /foreign key/);
    await refused(budget, [a.user, a.month, b.category], /foreign key/);
    await refused(
      `insert into categories (user_id, section_id, name, position) values ($1, $2, 'Rent', 2)`,
      [a.user, b.section], /foreign key/);
  });
});

describe('rules', () => {
  test('a month is the first of a calendar month, once per user', async () => {
    const u = await newUser('rules-month');
    await refused(`insert into months (user_id, month) values ($1, '2027-01-15')`, [u], /check/);
    await db.query(`insert into months (user_id, month) values ($1, '2027-02-01')`, [u]);
    await refused(`insert into months (user_id, month) values ($1, '2027-02-01')`, [u], /unique/);
  });

  test('a closed month has closed_at, an open one has none', async () => {
    const u = await newUser('rules-closed');
    await refused(`insert into months (user_id, month, status) values ($1, '2027-03-01', 'closed')`, [u], /check/);
    await refused(`insert into months (user_id, month, closed_at) values ($1, '2027-03-01', now())`, [u], /check/);
    await db.query(`insert into months (user_id, month, status, closed_at) values ($1, '2027-03-01', 'closed', now())`, [u]);
  });

  test('two live categories in one section cannot share a name; archiving one frees it', async () => {
    const s = await seed('rules-names');
    const add = `insert into categories (user_id, section_id, name, position) values ($1, $2, $3, 2)`;
    await refused(add, [s.user, s.section, ' groceries '], /unique/);
    const bills = (await one<{ id: string }>(
      `insert into sections (user_id, kind, position) values ($1, 'bills', 2) returning id`, [s.user])).id;
    await db.query(add, [s.user, bills, 'Groceries']);
    await db.query(`update categories set archived_at = now() where id = $1`, [s.category]);
    await db.query(add, [s.user, s.section, 'Groceries']);
  });

  test('a bank row with filings cannot be deleted', async () => {
    const s = await seed('rules-keep-filings');
    await db.query(
      `insert into filings (user_id, transaction_id, month_id, category_id, amount) values ($1, $2, $3, $4, -142.50)`,
      [s.user, s.transaction, s.month, s.category]);
    await refused(`delete from bank_transactions where id = $1`, [s.transaction], /foreign key/);
  });

  test('one budget per month and category, never negative, unconfirmed by default', async () => {
    const s = await seed('rules-budget');
    const add = `insert into month_budgets (user_id, month_id, category_id, amount) values ($1, $2, $3, $4) returning confirmed`;
    await refused(add, [s.user, s.month, s.category, -1], /check/);
    const row = await one<{ confirmed: boolean }>(add, [s.user, s.month, s.category, 2500]);
    assert.equal(row.confirmed, false);
    await refused(add, [s.user, s.month, s.category, 100], /unique/);
  });

  test('a split is several filings for one transaction; a zero part is refused', async () => {
    const s = await seed('rules-split');
    const add = `insert into filings (user_id, transaction_id, month_id, category_id, amount) values ($1, $2, $3, $4, $5)`;
    await db.query(add, [s.user, s.transaction, s.month, s.category, -100]);
    await db.query(add, [s.user, s.transaction, s.month, s.category, -42.50]);
    await refused(add, [s.user, s.transaction, s.month, s.category, 0], /check/);
  });

  test('currencies are three capital letters', async () => {
    const u = await newUser('rules-currency');
    await refused(`update users set currency = 'dkk' where id = $1`, [u], /check/);
    await db.query(`update users set currency = 'DKK' where id = $1`, [u]);
    await refused(
      `insert into bank_balances (user_id, account_id, booked, available, currency) values ($1, 'acc', 1, 1, 'DK')`,
      [u], /check/);
  });

  test('deleting a user removes everything they own', async () => {
    const s = await seed('rules-cascade');
    await db.query(
      `insert into filings (user_id, transaction_id, month_id, category_id, amount) values ($1, $2, $3, $4, -142.50)`,
      [s.user, s.transaction, s.month, s.category]);
    await db.query(`delete from users where id = $1`, [s.user]);
    const left = await one<{ n: number }>(
      `select (select count(*) from filings where user_id = $1) + (select count(*) from months where user_id = $1)
            + (select count(*) from categories where user_id = $1) as n`, [s.user]);
    assert.equal(Number(left.n), 0);
  });
});
