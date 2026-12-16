import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { configBody, configUpdateSchema, suggestCurrency } from '../api/user/config';

describe('user config', () => {
  test('currency is a three-letter code and can be set alone', () => {
    assert.equal(configUpdateSchema.safeParse({ currency: 'DKK' }).success, true);
    for (const bad of ['dkk', 'DK', 'DKKK', 'Kr.']) {
      assert.equal(configUpdateSchema.safeParse({ currency: bad }).success, false, bad);
    }
    assert.equal(configUpdateSchema.safeParse({}).success, false, 'something must be set');
  });

  test('a new user has no currency and no sheet', () => {
    assert.deepEqual(configBody(null), { currency: null, suggestedCurrency: null, sheetId: null, columnMapping: null });
    assert.deepEqual(configBody({ currency: 'EUR', sheet_id: null, column_mapping: null }, 'DKK'),
      { currency: 'EUR', suggestedCurrency: null, sheetId: null, columnMapping: null });
    assert.equal(configBody({ currency: null }, 'DKK').suggestedCurrency, 'DKK');
  });

  test("the suggestion is the bank account's currency", () => {
    assert.equal(suggestCurrency(['DKK', 'DKK'], 'EUR'), 'DKK', 'balances that agree win');
    assert.equal(suggestCurrency(['DKK', 'EUR'], 'EUR'), 'EUR', 'else the newest transaction');
    assert.equal(suggestCurrency([], 'SEK'), 'SEK', 'a bank without those balances');
    assert.equal(suggestCurrency([], null), null, 'before the first fetch');
  });
});
