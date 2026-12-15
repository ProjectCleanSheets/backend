import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { apiErrorFor, camel, latestStartable, moneySchema, monthSchema, nextMonth, parse, requireBudgetUser } from '../lib/budgetdb';
import { perCategory } from '../lib/routes/budgets';
import { queueRefreshError } from '../lib/routes/queue';
import { ApiError } from '../lib/errors';

describe('amounts', () => {
  test('cents as numbers or strings; float noise is taken as the cent value', () => {
    assert.equal(moneySchema.parse(-142.5), -142.5);
    assert.equal(moneySchema.parse('7249.00'), 7249);
    assert.equal(moneySchema.parse(0.1 + 0.2), 0.3);
    assert.equal(moneySchema.parse('-0.05'), -0.05);
  });

  test('finer than a cent, not a number, or huge is refused', () => {
    for (const bad of [1.005, '1.005', '1,50', 'abc', Number.NaN, Infinity, 1e13, '']) {
      assert.equal(moneySchema.safeParse(bad).success, false, String(bad));
    }
  });
});

describe('months', () => {
  test('only a first day', () => {
    assert.equal(monthSchema.safeParse('2027-01-01').success, true);
    for (const bad of ['2027-01-02', '2027-13-01', '2027-1-01', 'January']) {
      assert.equal(monthSchema.safeParse(bad).success, false, bad);
    }
  });

  test('the current month can be started, and from the 25th in Denmark the next one too', () => {
    assert.equal(latestStartable(new Date('2027-01-10T12:00:00Z')), '2027-01-01');
    assert.equal(latestStartable(new Date('2027-01-24T22:59:00Z')), '2027-01-01', '23:59 on the 24th in Denmark');
    assert.equal(latestStartable(new Date('2027-01-24T23:00:00Z')), '2027-02-01', 'midnight on the 25th');
    assert.equal(latestStartable(new Date('2026-12-26T12:00:00Z')), '2027-01-01', 'across the year');
    assert.equal(latestStartable(new Date('2026-12-31T23:30:00Z')), '2027-01-01', 'already January in Denmark');
  });

  test('the next month rolls over the year', () => {
    assert.equal(nextMonth('2026-12-01'), '2027-01-01');
    assert.equal(nextMonth('2027-01-01'), '2027-02-01');
  });
});

describe('database refusals', () => {
  const answer = (code: string, message = 'msg') => {
    const err = apiErrorFor({ code, message });
    return [err.status, err.code, err.message];
  };

  test('each refusal gets the status the app acts on', () => {
    assert.deepEqual(answer('P0002', 'transaction not found'), [404, 'INVALID_REQUEST', 'transaction not found']);
    assert.deepEqual(answer('55000', 'start that month first'), [409, 'INVALID_REQUEST', 'start that month first']);
    assert.deepEqual(answer('23505', 'already filed'), [409, 'INVALID_REQUEST', 'already filed']);
    assert.deepEqual(answer('22023', 'archived category'), [400, 'INVALID_REQUEST', 'archived category']);
  });

  test("constraint messages are never shown; unknown failures are the server's", () => {
    assert.deepEqual(answer('23505', 'duplicate key value violates unique constraint "categories_live_name"'),
      [409, 'INVALID_REQUEST', 'That name is already taken']);
    for (const code of ['23514', '23502', '22P02', '22003', '22007', '22008', '2201W']) {
      assert.deepEqual(answer(code, 'internal detail'), [400, 'INVALID_REQUEST', 'Invalid value in the request'], code);
    }
    assert.deepEqual(answer('42883', 'function does not exist'), [500, 'SUPABASE_ERROR', 'Could not reach the database']);
  });
});

describe('budgets per category', () => {
  test('budget, spent and remaining; refunds lower spent; filings without a budget show', () => {
    const rows = perCategory(
      [{ category_id: 'food', amount: '3000.00', confirmed: true }, { category_id: 'gym', amount: 300, confirmed: false }],
      [
        { category_id: 'food', amount: -142.5 }, { category_id: 'food', amount: -89.95 }, { category_id: 'food', amount: 20 },
        { category_id: 'fun', amount: -0.1 }, { category_id: 'fun', amount: -0.2 },
      ],
    );
    assert.deepEqual(rows, [
      { categoryId: 'food', budget: 3000, confirmed: true, spent: 212.45, remaining: 2787.55 },
      { categoryId: 'gym', budget: 300, confirmed: false, spent: 0, remaining: 300 },
      { categoryId: 'fun', budget: null, confirmed: null, spent: 0.3, remaining: null },
    ]);
  });
});

describe('requests', () => {
  test('a bad body names the field', () => {
    assert.throws(() => parse(monthSchema, '2027-01-05'), (err: unknown) =>
      err instanceof ApiError && err.status === 400 && /first day/.test(err.message));
  });

  test('rows come back in camelCase', () => {
    assert.deepEqual(camel({ carry_in: 1, in_queue: 2, month: 'x' }), { carryIn: 1, inQueue: 2, month: 'x' });
  });
});

describe('outside the test world', () => {
  test('the budget routes answer 404 before looking at the caller', async () => {
    const saved = process.env.TEST_WORLD;
    delete process.env.TEST_WORLD;
    try {
      let status = 0;
      let body: unknown;
      const res = { status: (s: number) => ({ json: (b: unknown) => { status = s; body = b; } }) } as unknown as VercelResponse;
      const req = { headers: { authorization: 'Bearer anything' } } as unknown as VercelRequest;
      assert.equal(await requireBudgetUser(req, res), null);
      assert.deepEqual([status, body], [404, { code: 'INVALID_REQUEST', message: 'Not available yet' }]);
    } finally {
      if (saved !== undefined) process.env.TEST_WORLD = saved;
    }
  });
});

describe('a failed bank fetch', () => {
  test('a lapsed consent says so; anything else reads as the bank being unreachable', () => {
    assert.equal(queueRefreshError(new ApiError(401, 'BANK_TOKEN_EXPIRED', 'reconnect')).code, 'BANK_TOKEN_EXPIRED');
    assert.equal(queueRefreshError(new ApiError(502, 'SUPABASE_ERROR', 'down')).code, 'SUPABASE_ERROR');
    assert.equal(queueRefreshError(new TypeError('fetch failed')).code, 'SUPABASE_ERROR');
  });
});
