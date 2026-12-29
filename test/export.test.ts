import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { allPages, buildExport, day, field, moment, PAGE, toCsv } from '../lib/routes/export';

// The CSV export: fields quoted the RFC 4180 way, formulas defused, every file's rows
// resolved to names a person can read, and reads that page past the API's limit.

describe('CSV fields', () => {
  test('commas, quotes and line breaks are quoted; quotes doubled', () => {
    assert.equal(field('Netto, Aarhus', true), '"Netto, Aarhus"');
    assert.equal(field('Say "hi"', true), '"Say ""hi"""');
    assert.equal(field('two\nlines', true), '"two\nlines"');
    assert.equal(field('Føtex', true), 'Føtex');
  });

  test('empty values are blank; booleans read yes or no; numbers as they are', () => {
    assert.equal(field(null, false), '');
    assert.equal(field(undefined, true), '');
    assert.equal(field(true, false), 'yes');
    assert.equal(field(-89.95, false), '-89.95');
  });

  test('text that starts like a formula gets an apostrophe; amounts keep their sign', () => {
    assert.equal(field('=HYPERLINK("x")', true), `"'=HYPERLINK(""x"")"`);
    assert.equal(field('+45 1234', true), "'+45 1234");
    assert.equal(field('-CARD', true), "'-CARD");
    assert.equal(field('@sum', true), "'@sum");
    assert.equal(field(-500, false), '-500');
  });

  test('a file starts with a byte-order mark and a header, and ends every line with CRLF', () => {
    const csv = toCsv([{ key: 'name', title: 'Name', text: true }, { key: 'amount', title: 'Amount' }],
      [{ name: 'Rema', amount: -12.5 }]);
    assert.equal(csv, '﻿Name,Amount\r\nRema,-12.5\r\n');
  });

  test('dates are Copenhagen days; a plain date stays as it is', () => {
    assert.equal(day('2026-12-01'), '2026-12-01');
    // 23:30 UTC on 31 December is already New Year's Day in Copenhagen.
    assert.equal(day('2026-12-31T23:30:00Z'), '2027-01-01');
    assert.equal(moment('2026-07-01T10:04:05Z'), '2026-07-01 12:04:05');
    assert.equal(day(null), null);
  });
});

describe('reading every page', () => {
  test('keeps asking until a page comes back short, in order', async () => {
    const total = PAGE * 2 + 5;
    const asked: [number, number][] = [];
    const rows = await allPages(async (from, to) => {
      asked.push([from, to]);
      return Array.from({ length: Math.max(0, Math.min(to, total - 1) - from + 1) }, (_, i) => ({ n: from + i }));
    });
    assert.equal(rows.length, total);
    assert.equal(rows.at(-1)?.n, total - 1);
    assert.deepEqual(asked, [[0, PAGE - 1], [PAGE, PAGE * 2 - 1], [PAGE * 2, PAGE * 3 - 1]]);
  });

  test('an exact multiple of a page asks once more and stops on the empty page', async () => {
    let calls = 0;
    const rows = await allPages(async (from) => {
      calls += 1;
      return from < PAGE ? Array.from({ length: PAGE }, () => ({})) : [];
    });
    assert.equal(rows.length, PAGE);
    assert.equal(calls, 2);
  });
});

describe('buildExport', () => {
  const files = buildExport({
    account: { currency: 'DKK', bank_name: 'Danske Bank', bank_country: 'DK' },
    months: [
      { id: 'm1', month: '2026-12-01', status: 'closed', carry_in: 14000, income: 28500, spent: 589.95, budgeted: 3000, leftover: 41910.05 },
      { id: 'm2', month: '2027-01-01', status: 'open', carry_in: 41910.05, income: 0, spent: 0, budgeted: 3000, leftover: 41910.05 },
    ],
    monthRows: [
      { id: 'm1', month: '2026-12-01', closed_at: '2026-12-26T09:00:00Z' },
      { id: 'm2', month: '2027-01-01', closed_at: null },
    ],
    sections: [{ id: 's-inc', kind: 'income' }, { id: 's-exp', kind: 'expenses' }, { id: 's-sav', kind: 'savings' }],
    categories: [
      { id: 'c-old', section_id: 's-exp', name: 'Takeaway, old', position: 1, archived_at: '2027-01-02T00:00:00Z', created_at: '2026-12-01T10:00:00Z' },
      { id: 'c-buf', section_id: 's-sav', name: 'Buffer', position: 0, archived_at: null, created_at: '2026-12-01T10:00:00Z' },
      { id: 'c-g', section_id: 's-exp', name: 'Groceries', position: 0, archived_at: null, created_at: '2026-12-01T10:00:00Z' },
      { id: 'c-sal', section_id: 's-inc', name: 'Salary', position: 0, archived_at: null, created_at: '2026-12-01T10:00:00Z' },
    ],
    budgets: [
      { id: 'b3', month_id: 'm2', category_id: 'c-g', amount: 3000, confirmed: false },
      { id: 'b2', month_id: 'm1', category_id: 'c-buf', amount: 1000, confirmed: true },
      { id: 'b1', month_id: 'm1', category_id: 'c-g', amount: 3000, confirmed: true },
    ],
    filings: [
      { id: 'f1', transaction_id: 't1', month_id: 'm1', category_id: 'c-g', amount: -500, created_at: '2026-12-10T08:00:00Z' },
      { id: 'f2', transaction_id: 't1', month_id: 'm1', category_id: 'c-old', amount: -89.95, created_at: '2026-12-10T08:00:00Z' },
    ],
    transactions: [
      { id: 't1', account_id: 'DK50', entry_reference: 'R1', booking_date: '2026-12-10', purchase_date: '2026-12-08', amount: -589.95,
        currency: 'DKK', merchant: 'Føtex', remittance: 'Purchase Date 08.12.2026', balance_after: 41310.05, fetched_at: '2026-12-10T07:00:00Z' },
      { id: 't2', account_id: 'DK50', entry_reference: null, booking_date: '2026-12-11', purchase_date: null, amount: 249,
        currency: 'DKK', merchant: null, remittance: '=cmd', balance_after: null, fetched_at: '2026-12-11T07:00:00Z' },
    ],
    balances: [{ account_id: 'DK50', booked: 41559.05, available: 41000, currency: 'DKK', fetched_at: '2026-12-11T07:00:00Z' }],
  });
  const file = (name: string) => files.find((f) => f.name === name)!.csv.replace('﻿', '').trimEnd().split('\r\n');

  test('seven files, by name', () => {
    assert.deepEqual(files.map((f) => f.name),
      ['account.csv', 'months.csv', 'categories.csv', 'budgets.csv', 'filings.csv', 'transactions.csv', 'balances.csv']);
  });

  test('the account says the currency every amount is in', () => {
    assert.deepEqual(file('account.csv'), ['Currency,Bank,Bank country', 'DKK,Danske Bank,DK']);
  });

  test('months carry their money and when they closed', () => {
    assert.deepEqual(file('months.csv'), [
      'Month,Status,Carried in,Income,Spent,Budgeted,Leftover,Closed at',
      '2026-12-01,closed,14000,28500,589.95,3000,41910.05,2026-12-26 10:00:00',
      '2027-01-01,open,41910.05,0,0,3000,41910.05,',
    ]);
  });

  test("categories follow the app's section order and say whether they are archived", () => {
    assert.deepEqual(file('categories.csv'), [
      'Section,Category,Position,Archived,Created',
      'Income,Salary,0,no,2026-12-01',
      'Expenses,Groceries,0,no,2026-12-01',
      'Expenses,"Takeaway, old",1,yes,2026-12-01',
      'Investments/Savings,Buffer,0,no,2026-12-01',
    ]);
  });

  test('budgets and filings use month, section and category names, oldest month first', () => {
    assert.deepEqual(file('budgets.csv'), [
      'Month,Section,Category,Budget,Confirmed',
      '2026-12-01,Expenses,Groceries,3000,yes',
      '2026-12-01,Investments/Savings,Buffer,1000,yes',
      '2027-01-01,Expenses,Groceries,3000,no',
    ]);
    assert.deepEqual(file('filings.csv').slice(1), [
      '2026-12-01,2026-12-10,Føtex,Expenses,Groceries,-500,2026-12-10 09:00:00,t1',
      '2026-12-01,2026-12-10,Føtex,Expenses,"Takeaway, old",-89.95,2026-12-10 09:00:00,t1',
    ]);
  });

  test('transactions say whether they were filed; bank text is defused', () => {
    assert.deepEqual(file('transactions.csv'), [
      'Booking date,Purchase date,Amount,Currency,Merchant,Bank text,Balance after,Account,Bank reference,Filed,Fetched at,Transaction id',
      '2026-12-10,2026-12-08,-589.95,DKK,Føtex,Purchase Date 08.12.2026,41310.05,DK50,R1,yes,2026-12-10 08:00:00,t1',
      "2026-12-11,,249,DKK,,'=cmd,,DK50,,no,2026-12-11 08:00:00,t2",
    ]);
  });

  test('balances list each fetch', () => {
    assert.deepEqual(file('balances.csv'), [
      'Fetched at,Account,Booked,Available,Currency',
      '2026-12-11 08:00:00,DK50,41559.05,41000,DKK',
    ]);
  });
});
