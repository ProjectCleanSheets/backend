import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { apiErrorFor, camel, danishMonth, moneySchema, monthSchema, parse } from '../lib/budgetdb';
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

  test('the month a moment falls in is Denmark’s', () => {
    assert.equal(danishMonth(new Date('2026-12-31T23:30:00Z')), '2027-01-01');
    assert.equal(danishMonth(new Date('2027-06-30T21:59:00Z')), '2027-06-01');
    assert.equal(danishMonth(new Date('2027-06-30T22:00:00Z')), '2027-07-01');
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

describe('requests', () => {
  test('a bad body names the field', () => {
    assert.throws(() => parse(monthSchema, '2027-01-05'), (err: unknown) =>
      err instanceof ApiError && err.status === 400 && /first day/.test(err.message));
  });

  test('rows come back in camelCase', () => {
    assert.deepEqual(camel({ carry_in: 1, in_queue: 2, month: 'x' }), { carryIn: 1, inQueue: 2, month: 'x' });
  });
});
