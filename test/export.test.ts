import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildExport, field, toCsv } from '../lib/routes/export';

// The CSV export: fields quoted the RFC 4180 way, formulas defused, and every file's
// rows resolved to names a person can read.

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
    const csv = toCsv([{ key: 'name', text: true }, { key: 'amount' }], [{ name: 'Rema', amount: -12.5 }]);
    assert.equal(csv, '﻿name,amount\r\nRema,-12.5\r\n');
  });
});

describe('buildExport', () => {
  const files = buildExport({
    months: [
      { id: 'm1', month: '2026-12-01', status: 'closed', carry_in: 14000, income: 28500, spent: 589.95, budgeted: 3000, leftover: 41910.05 },
      { id: 'm2', month: '2027-01-01', status: 'open', carry_in: 41910.05, income: 0, spent: 0, budgeted: 3000, leftover: 41910.05 },
    ],
    sections: [{ id: 's-exp', kind: 'expenses' }, { id: 's-inc', kind: 'income' }],
    categories: [
      { id: 'c-g', section_id: 's-exp', name: 'Groceries', position: 0, archived_at: null, created_at: '2026-12-01T10:00:00Z' },
      { id: 'c-old', section_id: 's-exp', name: 'Takeaway, old', position: 1, archived_at: '2027-01-02T00:00:00Z', created_at: '2026-12-01T10:00:00Z' },
      { id: 'c-sal', section_id: 's-inc', name: 'Salary', position: 0, archived_at: null, created_at: '2026-12-01T10:00:00Z' },
    ],
    budgets: [
      { id: 'b2', month_id: 'm2', category_id: 'c-g', amount: 3000, confirmed: false },
      { id: 'b1', month_id: 'm1', category_id: 'c-g', amount: 3000, confirmed: true },
    ],
    filings: [
      { id: 'f1', transaction_id: 't1', month_id: 'm1', category_id: 'c-g', amount: -500 },
      { id: 'f2', transaction_id: 't1', month_id: 'm1', category_id: 'c-old', amount: -89.95 },
    ],
    transactions: [
      { id: 't1', account_id: 'DK50…', booking_date: '2026-12-10', purchase_date: '2026-12-08', amount: -589.95, currency: 'DKK', merchant: 'Føtex', remittance: 'Purchase Date 08.12.2026' },
      { id: 't2', account_id: 'DK50…', booking_date: '2026-12-11', purchase_date: null, amount: 249, currency: 'DKK', merchant: null, remittance: '=cmd' },
    ],
  });
  const file = (name: string) => files.find((f) => f.name === name)!.csv.replace('﻿', '').trimEnd().split('\r\n');

  test('five files, by name', () => {
    assert.deepEqual(files.map((f) => f.name), ['months.csv', 'categories.csv', 'budgets.csv', 'filings.csv', 'transactions.csv']);
  });

  test('months carry their money', () => {
    assert.deepEqual(file('months.csv'), [
      'month,status,carried_in,income,spent,budgeted,leftover',
      '2026-12-01,closed,14000,28500,589.95,3000,41910.05',
      '2027-01-01,open,41910.05,0,0,3000,41910.05',
    ]);
  });

  test('categories name their section and say whether they are archived', () => {
    assert.deepEqual(file('categories.csv'), [
      'section,category,position,archived,created',
      'expenses,Groceries,0,no,2026-12-01',
      'expenses,"Takeaway, old",1,yes,2026-12-01',
      'income,Salary,0,no,2026-12-01',
    ]);
  });

  test('budgets and filings use month, section and category names, oldest month first', () => {
    assert.deepEqual(file('budgets.csv'), [
      'month,section,category,amount,confirmed',
      '2026-12-01,expenses,Groceries,3000,yes',
      '2027-01-01,expenses,Groceries,3000,no',
    ]);
    assert.deepEqual(file('filings.csv').slice(1), [
      '2026-12-01,2026-12-10,Føtex,expenses,Groceries,-500,t1',
      '2026-12-01,2026-12-10,Føtex,expenses,"Takeaway, old",-89.95,t1',
    ]);
  });

  test('transactions say whether they were filed; bank text is defused', () => {
    assert.deepEqual(file('transactions.csv'), [
      'booking_date,purchase_date,amount,currency,merchant,text,account,filed,transaction_id',
      '2026-12-10,2026-12-08,-589.95,DKK,Føtex,Purchase Date 08.12.2026,DK50…,yes,t1',
      "2026-12-11,,249,DKK,,'=cmd,DK50…,no,t2",
    ]);
  });
});
