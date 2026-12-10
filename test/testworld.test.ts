import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { mockTransactions } from '../lib/mockbank';
import { isTestProfile, requestNow, testWorldEnabled } from '../lib/testworld';
import { assertConsentLive, mockQueue } from '../api/transactions/index';
import { computeBankStatus } from '../api/auth/bank';
import { readTestSignIn } from '../api/auth/session';
import { testConsentExpiry } from '../lib/auth';

const DEV = { TEST_WORLD: '1', VERCEL_ENV: 'development', SUPABASE_URL: 'https://dev.supabase.co', SUPABASE_PROD_URL: 'https://prod.supabase.co' };

describe('test world switch', () => {
  test('is on only when asked for, outside production, on a non-production database', () => {
    assert.equal(testWorldEnabled(DEV), true);
    assert.equal(testWorldEnabled({ ...DEV, TEST_WORLD: undefined }), false);
    assert.equal(testWorldEnabled({ ...DEV, VERCEL_ENV: 'production' }), false);
    assert.equal(testWorldEnabled({ ...DEV, SUPABASE_URL: 'https://prod.supabase.co' }), false);
  });

  test('fails closed: off on a Vercel preview, and off when the production database is not named', () => {
    assert.equal(testWorldEnabled({ ...DEV, VERCEL_ENV: 'preview' }), false);
    assert.equal(testWorldEnabled({ ...DEV, SUPABASE_PROD_URL: undefined }), false);
    assert.equal(testWorldEnabled({ ...DEV, VERCEL_ENV: undefined }), true);
  });

  test('only the two named profiles exist', () => {
    assert.equal(isTestProfile('owner-test'), true);
    assert.equal(isTestProfile('friend-test'), true);
    assert.equal(isTestProfile('admin'), false);
    assert.equal(isTestProfile(undefined), false);
  });
});

describe('movable clock', () => {
  const req = (value?: string) => ({ headers: value ? { 'x-test-now': value } : {} });

  test('the header moves the clock in the test world', () => {
    assert.equal(requestNow(req('2027-01-02'), DEV).toISOString().slice(0, 10), '2027-01-02');
  });

  test('the header is ignored outside the test world, and when unreadable', () => {
    const off = { ...DEV, TEST_WORLD: undefined };
    assert.notEqual(requestNow(req('2001-01-01'), off).getUTCFullYear(), 2001);
    assert.notEqual(requestNow(req('not a date'), DEV).getUTCFullYear(), 2001);
  });

  test('a bare date means noon UTC, so the 1st stays the 1st in Copenhagen', () => {
    assert.equal(requestNow(req('2027-01-01'), DEV).toISOString(), '2027-01-01T12:00:00.000Z');
    assert.equal(requestNow(req(' 2027-01-01 '), DEV).toISOString(), '2027-01-01T12:00:00.000Z');
  });

  test('a full date-time is taken as sent', () => {
    assert.equal(requestNow(req('2027-01-31T23:30:00Z'), DEV).toISOString(), '2027-01-31T23:30:00.000Z');
  });

  test('the mock consent runs from the moved clock and expires on it', () => {
    const signedIn = requestNow(req('2027-03-01'), DEV);
    const expiry = testConsentExpiry(signedIn);
    assert.equal(computeBankStatus(expiry, signedIn.getTime()).status, 'healthy');
    const later = requestNow(req('2027-06-15'), DEV);
    assert.equal(computeBankStatus(expiry, later.getTime()).status, 'expired');
  });

  test('past the mock consent the queue refuses, as for a real bank', () => {
    const expiry = testConsentExpiry(requestNow(req('2027-03-01'), DEV));
    assert.doesNotThrow(() => assertConsentLive(expiry, requestNow(req('2027-05-29'), DEV).getTime()));
    assert.throws(
      () => assertConsentLive(expiry, requestNow(req('2027-06-15'), DEV).getTime()),
      (err: { status?: number; code?: string }) => err.status === 401 && err.code === 'BANK_TOKEN_EXPIRED',
    );
    assert.throws(() => assertConsentLive(null, Date.now()));
  });
});

describe('mock bank', () => {
  const now = new Date('2026-12-15T12:00:00Z');
  const txs = mockTransactions(now);

  test('everything is booked, within 30 days, and newest first', () => {
    assert.ok(txs.length >= 10);
    for (const tx of txs) {
      assert.equal(tx.status, 'BOOK');
      assert.ok(tx.booking_date! <= '2026-12-15' && tx.booking_date! >= '2026-11-15');
    }
    const dates = txs.map((t) => t.booking_date!);
    assert.deepEqual(dates, [...dates].sort().reverse());
  });

  test('a foreign purchase carries its purchase date only in the text', () => {
    const zalando = txs.find((t) => t.creditor?.name === 'Zalando SE')!;
    assert.equal(zalando.transaction_date, null);
    assert.ok(zalando.remittance_information!.includes('Purchase Date            12.12.2026'));
  });

  test('split payment lines share one reference', () => {
    const rent = txs.filter((t) => t.creditor?.name === 'Boligforeningen');
    assert.equal(rent.length, 3);
    assert.equal(new Set(rent.map((t) => t.entry_reference)).size, 1);
  });

  test('salary lands on the 25th and a refund comes in', () => {
    const salary = txs.find((t) => t.debtor?.name === 'Arbejdsgiver ApS')!;
    assert.equal(salary.booking_date, '2026-11-25');
    assert.equal(txs.find((t) => t.debtor?.name === 'Salling Group')?.credit_debit_indicator, 'CRDT');
  });

  test('moving the clock moves the account', () => {
    const later = mockTransactions(new Date('2027-01-03T12:00:00Z'));
    assert.equal(later.find((t) => t.creditor?.name === 'Q8 Aarhus N')?.booking_date, '2027-01-02');
  });

  test('the queue maps every mock transaction, the split lines included', () => {
    const queue = mockQueue(now);
    assert.equal(queue.transactions.length, txs.length);
    assert.equal(queue.logTabMissing, false);
  });
});

describe('test profile sign-in body', () => {
  test('outside the test world the body is ignored, a reset included', () => {
    assert.equal(readTestSignIn({ testProfile: 'owner-test', reset: true }, false), null);
  });

  test('without a test profile the body is ignored', () => {
    assert.equal(readTestSignIn({ reset: true }, true), null);
    assert.equal(readTestSignIn(undefined, true), null);
  });

  test('a reset is asked for only with true', () => {
    assert.deepEqual(readTestSignIn({ testProfile: 'owner-test', reset: true }, true), { profile: 'owner-test', reset: true });
    assert.deepEqual(readTestSignIn({ testProfile: 'friend-test', reset: false }, true), { profile: 'friend-test', reset: false });
    assert.deepEqual(readTestSignIn({ testProfile: 'owner-test' }, true), { profile: 'owner-test', reset: false });
  });

  test('an unknown profile or a reset that is not true/false is refused', () => {
    assert.equal(readTestSignIn({ testProfile: 'someone', reset: true }, true), 'invalid-profile');
    assert.equal(readTestSignIn({ testProfile: 'owner-test', reset: 'yes' }, true), 'invalid-reset');
  });
});
