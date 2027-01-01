import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { purchaseDate, toBalanceRow, toBankRow, type BankRow } from '../lib/bankrows';
import type { EnableBankingTransaction } from '../lib/enablebanking';
import { MOCK_ACCOUNT, mockSnapshot, snapshotOf } from '../lib/bankingest';
import { mockBalances, mockTransactions } from '../lib/mockbank';
import { openTestDb, type TestDb } from './fixtures/db';

// Bank rows from the mock bank (which has Danske's shapes) through the mapping and
// into `ingest_bank` on a real Postgres: nothing is stored twice, split lines and
// same-day twins stay apart, and the queue is what has no filing.

const NOW = new Date('2027-01-16T12:00:00Z');
const ACCOUNT = 'hash-main';

let t: TestDb;

before(async () => {
  t = await openTestDb();
});

after(async () => {
  await t.pg.close();
});

function rows(now = NOW): BankRow[] {
  return mockTransactions(now).map((tx) => toBankRow(tx, ACCOUNT)).filter((r): r is BankRow => r !== null);
}

async function ingest(user: string, transactions: BankRow[], balances: unknown = null): Promise<number> {
  return (await t.one<{ n: number }>(
    `select ingest_bank($1, $2::jsonb, $3::jsonb) as n`,
    [user, JSON.stringify(transactions), balances === null ? null : JSON.stringify(balances)])).n;
}

type QueueRow = { id: string; booking_date: Date; purchase_date: Date | null; default_month: Date; amount: string; merchant: string; remittance: string | null; skipped: boolean };
const queue = (user: string) => t.rows<QueueRow>(`select * from queue_transactions($1)`, [user]);
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

describe('purchase date', () => {
  test('comes from a "Purchase Date dd.mm.yyyy" line, and only a real date', () => {
    assert.equal(purchaseDate(['SHELL FLENSBURG', 'Purchase Date            31.12.2026']), '2026-12-31');
    assert.equal(purchaseDate(['Netto Aarhus C']), null);
    assert.equal(purchaseDate(['Purchase Date 30.02.2027']), null);
    assert.equal(purchaseDate(['Purchase Date: 2.1.2027']), '2027-01-02');
    assert.equal(purchaseDate(null), null);
  });
});

describe('a bank transaction as a row', () => {
  const base: EnableBankingTransaction = {
    entry_reference: 'ref-1',
    status: 'BOOK',
    booking_date: '2027-01-12',
    credit_debit_indicator: 'DBIT',
    transaction_amount: { currency: 'DKK', amount: '89.95' },
    creditor: { name: ' Rema 1000 Skejby ' },
    remittance_information: ['Rema 1000 Skejby', '  ', null],
    balance_after_transaction: { currency: 'DKK', amount: '12345.67' },
  };

  test('money out is negative, money in positive; the counterparty is the merchant', () => {
    const out = toBankRow(base, ACCOUNT)!;
    assert.deepEqual(
      [out.amount, out.merchant, out.remittance, out.balance_after, out.purchase_date, out.entry_reference],
      [-89.95, 'Rema 1000 Skejby', 'Rema 1000 Skejby', 12345.67, null, 'ref-1']);
    const refund = toBankRow({ ...base, credit_debit_indicator: 'CRDT', creditor: null, debtor: { name: 'Salling Group' } }, ACCOUNT)!;
    assert.deepEqual([refund.amount, refund.merchant], [89.95, 'Salling Group']);
  });

  test('text lines lose their padding; a zero row is left out', () => {
    const row = toBankRow({ ...base, remittance_information: ['Shell Flensburg', 'Amount                   EUR 8.72'] }, ACCOUNT)!;
    assert.equal(row.remittance, 'Shell Flensburg / Amount EUR 8.72');
    assert.equal(toBankRow({ ...base, transaction_amount: { currency: 'DKK', amount: '0.00' } }, ACCOUNT), null);
  });

  test('without a counterparty the first text line is the merchant', () => {
    assert.equal(toBankRow({ ...base, creditor: null }, ACCOUNT)!.merchant, 'Rema 1000 Skejby');
  });

  test('a row that is not booked, or has no readable amount or currency, is left out', () => {
    assert.equal(toBankRow({ ...base, status: 'PDNG' }, ACCOUNT), null);
    assert.equal(toBankRow({ ...base, booking_date: null }, ACCOUNT), null);
    assert.equal(toBankRow({ ...base, transaction_amount: { currency: 'DKK', amount: 'abc' } }, ACCOUNT), null);
    assert.equal(toBankRow({ ...base, transaction_amount: { currency: null, amount: '1.00' } }, ACCOUNT), null);
  });

  test('balances need both booked and available', () => {
    assert.deepEqual(toBalanceRow(mockBalances(NOW), ACCOUNT)?.currency, 'DKK');
    assert.equal(toBalanceRow(mockBalances(NOW).filter((b) => b.balance_type === 'ITBD'), ACCOUNT), null);
    const mixed = mockBalances(NOW).map((b) =>
      b.balance_type === 'ITAV' ? { ...b, balance_amount: { ...b.balance_amount, currency: 'EUR' } } : b);
    assert.equal(toBalanceRow(mixed, ACCOUNT), null, 'booked and available in different currencies');
  });
});

describe('a fetch as a snapshot', () => {
  test('the mock bank is one account; unreadable booked rows are counted', () => {
    const mock = mockSnapshot(NOW);
    assert.ok(mock.transactions.length > 0);
    assert.ok(mock.transactions.every((r) => r.account_id === MOCK_ACCOUNT));
    assert.equal(mock.balances?.length, 1);
    const snap = snapshotOf([{
      accountId: 'a',
      transactions: [...mockTransactions(NOW).slice(0, 2), { status: 'BOOK', booking_date: '2027-01-01', transaction_amount: { amount: 'x' } }, { status: 'PDNG' }],
      balances: mockBalances(NOW),
    }]);
    assert.deepEqual([snap.transactions.length, snap.skipped], [2, 1]);
  });

  test('balances are left out when any account lacks them', () => {
    const snap = snapshotOf([
      { accountId: 'a', transactions: [], balances: mockBalances(NOW) },
      { accountId: 'b', transactions: [], balances: [] },
    ]);
    assert.equal(snap.balances, null);
  });
});

describe('ingest', () => {
  test('stores every mock row once; a refetch and an overlapping later fetch add only the new ones', async () => {
    const user = await t.newUser('ingest-twice');
    const first = rows();
    assert.equal(await ingest(user, first), first.length);
    assert.equal(await ingest(user, first), 0);
    const later = rows(new Date('2027-01-26T12:00:00Z'));
    const fresh = later.filter((r) => r.booking_date > '2027-01-16').length;
    assert.ok(fresh > 0);
    assert.equal(await ingest(user, later), fresh);
  });

  test('split lines sharing a reference, and two identical purchases on a day, stay separate rows', async () => {
    const user = await t.newUser('ingest-splits');
    await ingest(user, rows());
    const q = await queue(user);
    const rent = q.filter((r) => r.merchant === 'Boligforeningen');
    assert.deepEqual(rent.map((r) => r.remittance).sort(), ['El', 'Husleje', 'TV']);
    assert.equal(new Set(rent.map((r) => r.id)).size, 3);
    assert.equal(q.filter((r) => r.merchant === 'Rema 1000 Skejby').length, 2);
  });

  test("a foreign purchase defaults to the month it was bought in", async () => {
    const user = await t.newUser('ingest-foreign');
    await ingest(user, rows(new Date('2027-01-05T12:00:00Z')));
    const shell = (await queue(user)).find((r) => r.purchase_date !== null)!;
    assert.deepEqual([day(shell.booking_date), day(shell.purchase_date), day(shell.default_month)],
      ['2027-01-02', '2026-12-31', '2026-12-01']);
  });

  test('a filed transaction leaves the queue and is never stored again', async () => {
    const user = await t.newUser('ingest-filed');
    await ingest(user, rows());
    const sections = await t.rows<{ id: string; kind: string }>(`select * from ensure_sections($1)`, [user]);
    const food = (await t.one<{ id: string }>(
      `select create_category($1, $2, 'Food') as id`, [user, sections.find((s) => s.kind === 'expenses')!.id])).id;
    const month = (await t.one<{ id: string }>(`select start_month($1, '2027-01-01', 0) as id`, [user])).id;
    const before = await queue(user);
    const top = before[0];
    await t.pg.query(
      `insert into filings (user_id, transaction_id, month_id, category_id, amount) values ($1, $2, $3, $4, $5)`,
      [user, top.id, month, food, top.amount]);
    assert.equal((await queue(user)).length, before.length - 1);
    assert.equal(await ingest(user, rows()), 0);
    assert.equal((await queue(user)).length, before.length - 1);
  });

  test("balances replace the user's earlier ones, so a dropped account stops counting", async () => {
    const user = await t.newUser('ingest-balances');
    await t.pg.query(`update users set currency = 'DKK' where id = $1`, [user]);
    await ingest(user, [], [
      { account_id: 'old', booked: 100, available: 40, currency: 'DKK' },
      toBalanceRow(mockBalances(NOW), ACCOUNT),
    ]);
    await ingest(user, [], [toBalanceRow(mockBalances(NOW), ACCOUNT)]);
    const accounts = await t.rows<{ account_id: string }>(`select account_id from bank_balances where user_id = $1`, [user]);
    assert.deepEqual(accounts.map((a) => a.account_id), [ACCOUNT]);
    const reserved = (await t.one<{ r: string }>(`select still_reserved($1) as r`, [user])).r;
    const b = toBalanceRow(mockBalances(NOW), ACCOUNT)!;
    assert.equal(Number(reserved), Math.round((b.booked - b.available) * 100) / 100);
    await ingest(user, rows());
    assert.equal((await t.one<{ n: number }>(`select count(*)::int as n from bank_balances where user_id = $1`, [user])).n, 1,
      'a fetch without balances keeps the last ones');
  });

  test('a row without a reference is still stored only once', async () => {
    const user = await t.newUser('ingest-noref');
    const row = { ...rows()[0], entry_reference: null };
    assert.equal(await ingest(user, [row]), 1);
    assert.equal(await ingest(user, [row]), 0);
  });

  test('rows without balance after that match on everything else merge into one (the key needs it)', async () => {
    const user = await t.newUser('ingest-nobalance');
    const [a] = rows();
    assert.equal(await ingest(user, [{ ...a, balance_after: null }, { ...a, balance_after: null, raw: { ...a.raw, remittance_information: ['twin'] } }]), 1);
  });

  test('history from before the first month stays out of the queue and its count', async () => {
    const user = await t.newUser('ingest-history');
    await ingest(user, rows());
    const all = (await queue(user)).length;
    assert.ok(all > 0, 'with no month started the whole fetch shows');
    await t.pg.query(`select start_month($1, '2027-01-01', 0)`, [user]);
    const january = (await queue(user)).filter((r) => day(r.default_month) === '2027-01-01').length;
    assert.ok(january > 0 && january < all);
    assert.equal((await queue(user)).length, january);
    assert.equal((await t.one<{ n: number }>(`select unfiled_count($1) as n`, [user])).n, january);
  });

  test("one user's rows never reach another user's queue", async () => {
    const a = await t.newUser('ingest-a');
    const b = await t.newUser('ingest-b');
    await ingest(a, rows());
    assert.equal((await queue(b)).length, 0);
    assert.equal(await ingest(b, rows()), rows().length, 'the same bank rows are new for another user');
  });

  test('an unknown user is refused', async () => {
    await t.refused(`select ingest_bank('00000000-0000-0000-0000-000000000000', '[]'::jsonb, null)`, [], /user not found/);
  });
});


describe('skips', () => {
  const skip = async (user: string, ids: string[], skipped: boolean) =>
    (await t.one<{ n: number }>(`select skip_transactions($1, $2::uuid[], $3) as n`, [user, ids, skipped])).n;
  const count = async (user: string) => (await t.one<{ n: number }>(`select unfiled_count($1) as n`, [user])).n;

  test('a skip stays in the queue marked, leaves every count, and can be put back', async () => {
    const user = await t.newUser('skip-basic');
    await ingest(user, rows());
    await t.pg.query(`select start_month($1, '2027-01-01', 0)`, [user]);
    const before = await queue(user);
    const all = await count(user);
    const target = before.find((r) => day(r.default_month) === '2027-01-01')!;
    assert.equal(await skip(user, [target.id], true), 1);
    const after = await queue(user);
    assert.equal(after.length, before.length, 'still listed');
    assert.equal(after.find((r) => r.id === target.id)?.skipped, true);
    assert.equal(await count(user), all - 1);
    const month = day(target.default_month);
    const inQueue = async () => (await t.rows<{ month: Date; in_queue: number }>(
      `select month, in_queue from month_summaries($1)`, [user])).find((m) => day(m.month) === month)?.in_queue;
    const skippedQueue = await inQueue();
    assert.ok(skippedQueue !== undefined, 'its month is started');
    assert.equal(await skip(user, [target.id], true), 0, 'skipping twice changes nothing');
    assert.equal(await skip(user, [target.id], false), 1);
    assert.equal(await count(user), all);
    assert.equal(await inQueue(), skippedQueue + 1);
  });

  test("another user's transaction is never skipped", async () => {
    const a = await t.newUser('skip-a');
    const b = await t.newUser('skip-b');
    await ingest(a, rows());
    const theirs = (await queue(a))[0].id;
    assert.equal(await skip(b, [theirs], true), 0);
    assert.equal((await queue(a)).find((r) => r.id === theirs)?.skipped, false);
  });

  test('a filed transaction is never skipped, and filing ends a skip so undo brings it back', async () => {
    const user = await t.newUser('skip-filed');
    await ingest(user, rows());
    await t.pg.query(`select start_month($1, '2027-01-01', 0)`, [user]);
    const section = (await t.rows<{ id: string; kind: string }>(`select * from ensure_sections($1)`, [user]))
      .find((x) => x.kind === 'expenses')!;
    const category = await t.one<{ id: string }>(
      `select create_category($1, $2, 'Groceries') as id`, [user, section.id]);
    const rowsNow = (await queue(user)).filter((r) => day(r.default_month) === '2027-01-01' && Number(r.amount) < 0);
    const [filedFirst, skippedFirst] = rowsNow;
    const file = (r: QueueRow) => t.pg.query(`select file_transaction($1, $2, '2027-01-01', $3::jsonb)`,
      [user, r.id, JSON.stringify([{ category_id: category.id, amount: Number(r.amount) }])]);

    await file(filedFirst);
    assert.equal(await skip(user, [filedFirst.id], true), 0, 'filed: not skippable');

    assert.equal(await skip(user, [skippedFirst.id], true), 1);
    await file(skippedFirst);
    await t.pg.query(`select undo_filing($1, $2)`, [user, skippedFirst.id]);
    assert.equal((await queue(user)).find((r) => r.id === skippedFirst.id)?.skipped, false, 'back in the queue, not hidden');
  });
});
