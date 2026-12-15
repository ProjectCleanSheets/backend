import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { openTestDb, type TestDb } from './fixtures/db';

// Filing, re-filing and undoing, and the filed lists, on a real Postgres. Totals come
// from month_summaries, so these also check that the months follow every change.

let t: TestDb;

before(async () => {
  t = await openTestDb();
});

after(async () => {
  await t.pg.close();
});

type Part = { category_id: string; amount: number };

async function setup(subject: string) {
  const user = await t.newUser(subject);
  const sections = await t.rows<{ id: string; kind: string }>(`select * from ensure_sections($1)`, [user]);
  const category = async (kind: string, name: string) =>
    (await t.one<{ id: string }>(`select create_category($1, $2, $3) as id`,
      [user, sections.find((s) => s.kind === kind)!.id, name])).id;
  const start = async (month: string, opening?: number) =>
    (await t.one<{ id: string }>(`select start_month($1, $2, $3) as id`, [user, month, opening ?? null])).id;
  const transaction = async (amount: number, booking = '2027-01-10', merchant = 'Shop', remittance: string | null = null) =>
    (await t.one<{ id: string }>(
      `insert into bank_transactions (user_id, account_id, booking_date, amount, currency, merchant, remittance, raw)
       values ($1, 'acc', $2, $3, 'DKK', $4, $5, '{}') returning id`, [user, booking, amount, merchant, remittance])).id;
  const file = (tx: string, month: string, parts: Part[]) =>
    t.pg.query(`select file_transaction($1, $2, $3, $4::jsonb)`, [user, tx, month, JSON.stringify(parts)]);
  const refile = (tx: string, month: string, parts: Part[]) =>
    t.pg.query(`select refile_transaction($1, $2, $3, $4::jsonb)`, [user, tx, month, JSON.stringify(parts)]);
  const undo = (tx: string) => t.pg.query(`select undo_filing($1, $2)`, [user, tx]);
  const refused = (fn: string, tx: string, month: string, parts: unknown, why: RegExp) =>
    t.refused(`select ${fn}($1, $2, $3, $4::jsonb)`, [user, tx, month, JSON.stringify(parts)], why);
  const summary = async (month: string) =>
    (await t.rows<Record<string, string>>(`select * from month_summaries($1)`, [user]))
      .find((s) => (s.month as unknown as Date).toISOString().startsWith(month))!;
  const queued = async () =>
    (await t.rows<{ id: string }>(`select id from queue_transactions($1)`, [user])).map((r) => r.id);
  return { user, category, start, transaction, file, refile, undo, refused, summary, queued };
}

describe('filing', () => {
  test('a plain filing leaves the queue and counts in its month', async () => {
    const u = await setup('file-plain');
    const food = await u.category('expenses', 'Food');
    const jan = await u.start('2027-01-01', 1000);
    const tx = await u.transaction(-142.50);
    await u.file(tx, jan, [{ category_id: food, amount: -142.50 }]);
    assert.deepEqual(await u.queued(), []);
    const s = await u.summary('2027-01');
    assert.deepEqual([s.spent_expenses, s.leftover], ['142.50', '857.50']);
  });

  test('a split must add up to the total; each category once; each part with the sign', async () => {
    const u = await setup('file-split');
    const rent = await u.category('bills', 'Rent');
    const power = await u.category('bills', 'Power');
    const jan = await u.start('2027-01-01');
    const tx = await u.transaction(-7249);
    await u.refused('file_transaction', tx, jan, [{ category_id: rent, amount: -6500 }, { category_id: power, amount: -700 }], /add up to -7200/);
    await u.refused('file_transaction', tx, jan, [{ category_id: rent, amount: -6500 }, { category_id: rent, amount: -749 }], /each category once/);
    await u.refused('file_transaction', tx, jan, [{ category_id: rent, amount: -7300 }, { category_id: power, amount: 51 }], /transaction's sign/);
    await u.refused('file_transaction', tx, jan, [{ category_id: rent, amount: -7249.001 }], /two decimals/);
    await u.refused('file_transaction', tx, jan, [], /at least one part/);
    await u.file(tx, jan, [{ category_id: rent, amount: -6500 }, { category_id: power, amount: -749 }]);
    assert.equal((await u.summary('2027-01')).spent_bills, '7249.00');
  });

  test('a refund filed into an expense category lowers its spent', async () => {
    const u = await setup('file-refund');
    const clothes = await u.category('expenses', 'Clothes');
    const jan = await u.start('2027-01-01');
    await u.file(await u.transaction(-412.80), jan, [{ category_id: clothes, amount: -412.80 }]);
    await u.file(await u.transaction(249), jan, [{ category_id: clothes, amount: 249 }]);
    const s = await u.summary('2027-01');
    assert.deepEqual([s.income, s.spent_expenses], ['0.00', '163.80']);
  });

  test('a month not started, a filed transaction, or an archived category is refused', async () => {
    const u = await setup('file-refusals');
    const food = await u.category('expenses', 'Food');
    const gym = await u.category('expenses', 'Gym');
    const jan = await u.start('2027-01-01');
    const tx = await u.transaction(-50);
    await t.refused(`select file_transaction($1, $2, '00000000-0000-0000-0000-000000000000', $3::jsonb)`,
      [u.user, tx, JSON.stringify([{ category_id: food, amount: -50 }])], /start that month first/);
    await u.file(tx, jan, [{ category_id: food, amount: -50 }]);
    await u.refused('file_transaction', tx, jan, [{ category_id: food, amount: -50 }], /already filed/);
    await t.pg.query(`select archive_category($1, $2)`, [u.user, gym]);
    await u.refused('file_transaction', await u.transaction(-20), jan, [{ category_id: gym, amount: -20 }], /archived category/);
  });
});

describe('re-filing', () => {
  test('changes category, split and month at once, and both months follow', async () => {
    const u = await setup('refile');
    const food = await u.category('expenses', 'Food');
    const fun = await u.category('expenses', 'Fun');
    const dec = await u.start('2026-12-01', 1000);
    const jan = await u.start('2027-01-01');
    const tx = await u.transaction(-300, '2027-01-02');
    await u.file(tx, jan, [{ category_id: food, amount: -300 }]);
    assert.deepEqual([(await u.summary('2026-12')).leftover, (await u.summary('2027-01')).leftover], ['1000.00', '700.00']);

    await u.refile(tx, dec, [{ category_id: food, amount: -100 }, { category_id: fun, amount: -200 }]);
    const d = await u.summary('2026-12');
    assert.deepEqual([d.spent_expenses, d.leftover], ['300.00', '700.00']);
    const j = await u.summary('2027-01');
    assert.deepEqual([j.carry_in, j.spent_expenses, j.leftover], ['700.00', '0.00', '700.00']);
  });

  test('an archived category stays usable in a month where it already has filings', async () => {
    const u = await setup('refile-archived');
    const gym = await u.category('expenses', 'Gym');
    const food = await u.category('expenses', 'Food');
    const jan = await u.start('2027-01-01');
    const feb = await u.start('2027-02-01');
    const a = await u.transaction(-300);
    const b = await u.transaction(-100);
    await u.file(a, jan, [{ category_id: gym, amount: -300 }]);
    await u.file(b, jan, [{ category_id: food, amount: -100 }]);
    await t.pg.query(`select archive_category($1, $2)`, [u.user, gym]);
    await u.refile(b, jan, [{ category_id: gym, amount: -100 }]);
    await u.refile(a, jan, [{ category_id: gym, amount: -250 }, { category_id: food, amount: -50 }]);
    await u.refused('refile_transaction', a, feb, [{ category_id: gym, amount: -300 }], /archived category/);
  });

  test('a transaction that is not filed cannot be re-filed', async () => {
    const u = await setup('refile-unfiled');
    const food = await u.category('expenses', 'Food');
    const jan = await u.start('2027-01-01');
    await u.refused('refile_transaction', await u.transaction(-5), jan, [{ category_id: food, amount: -5 }], /not filed/);
  });
});

describe('undo', () => {
  test('sends the transaction back to the queue and restores the totals', async () => {
    const u = await setup('undo');
    const food = await u.category('expenses', 'Food');
    const jan = await u.start('2027-01-01', 500);
    await u.start('2027-02-01');
    const tx = await u.transaction(-120);
    await u.file(tx, jan, [{ category_id: food, amount: -120 }]);
    assert.equal((await u.summary('2027-02')).carry_in, '380.00');
    await u.undo(tx);
    assert.deepEqual(await u.queued(), [tx]);
    assert.equal((await u.summary('2027-02')).carry_in, '500.00');
    await t.refused(`select undo_filing($1, $2)`, [u.user, tx], /filing not found/);
  });
});

describe('filed lists', () => {
  test('newest first with parts; limited; one month; searchable by merchant, text or category', async () => {
    const u = await setup('lists');
    const food = await u.category('expenses', 'Food');
    const rent = await u.category('bills', 'Rent');
    const power = await u.category('bills', 'Power');
    const dec = await u.start('2026-12-01');
    const jan = await u.start('2027-01-01');
    const netto = await u.transaction(-142.50, '2026-12-20', 'Netto Aarhus C');
    const flat = await u.transaction(-7249, '2027-01-09', 'Boligforeningen', 'Husleje / El');
    const rema = await u.transaction(-89.95, '2027-01-12', 'Rema 1000');
    await u.file(netto, dec, [{ category_id: food, amount: -142.50 }]);
    await u.file(flat, jan, [{ category_id: rent, amount: -6500 }, { category_id: power, amount: -749 }]);
    await u.file(rema, jan, [{ category_id: food, amount: -89.95 }]);

    type Row = { transaction_id: string; parts: { category: string; amount: number }[] };
    const list = (month: string | null, search: string | null, limit: number | null) =>
      t.rows<Row>(`select * from filed_transactions($1, $2, $3, $4)`, [u.user, month, search, limit]);

    assert.deepEqual((await list(null, null, null)).map((r) => r.transaction_id), [rema, flat, netto]);
    assert.deepEqual((await list(null, null, 2)).map((r) => r.transaction_id), [rema, flat]);
    assert.deepEqual((await list(jan, null, null)).map((r) => r.transaction_id), [rema, flat]);
    const split = (await list(jan, 'boligfor', null))[0];
    assert.deepEqual(split.parts.map((p) => [p.category, p.amount]), [['Rent', -6500], ['Power', -749]]);
    assert.deepEqual((await list(null, 'el', null)).map((r) => r.transaction_id), [flat]);
    assert.deepEqual((await list(null, 'FOOD', null)).map((r) => r.transaction_id), [rema, netto]);
    assert.deepEqual((await list(null, '%', null)).map((r) => r.transaction_id), [], 'no wildcards');
  });
});

describe("another user's", () => {
  test('transactions, months and categories are never found, filed or undone', async () => {
    const a = await setup('iso-a');
    const b = await setup('iso-b');
    const aFood = await a.category('expenses', 'Food');
    const bFood = await b.category('expenses', 'Food');
    const aJan = await a.start('2027-01-01');
    const bJan = await b.start('2027-01-01');
    const aTx = await a.transaction(-10);
    const bTx = await b.transaction(-10);
    await a.refused('file_transaction', bTx, aJan, [{ category_id: aFood, amount: -10 }], /transaction not found/);
    await a.refused('file_transaction', aTx, bJan, [{ category_id: aFood, amount: -10 }], /start that month first/);
    await a.refused('file_transaction', aTx, aJan, [{ category_id: bFood, amount: -10 }], /category not found/);
    await b.file(bTx, bJan, [{ category_id: bFood, amount: -10 }]);
    await t.refused(`select undo_filing($1, $2)`, [a.user, bTx], /filing not found/);
    await a.refused('refile_transaction', bTx, aJan, [{ category_id: aFood, amount: -10 }], /transaction not found/);
    assert.equal((await t.rows(`select * from filed_transactions($1)`, [a.user])).length, 0);
  });
});
