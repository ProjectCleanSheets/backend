import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { configBody, configUpdateSchema } from '../api/user/config';

describe('user config', () => {
  test('currency is a three-letter code and can be set alone', () => {
    assert.equal(configUpdateSchema.safeParse({ currency: 'DKK' }).success, true);
    for (const bad of ['dkk', 'DK', 'DKKK', 'Kr.']) {
      assert.equal(configUpdateSchema.safeParse({ currency: bad }).success, false, bad);
    }
    assert.equal(configUpdateSchema.safeParse({}).success, false, 'something must be set');
  });

  test('a new user has no currency and no sheet', () => {
    assert.deepEqual(configBody(null), { currency: null, sheetId: null, columnMapping: null });
    assert.deepEqual(configBody({ currency: 'EUR', sheet_id: null, column_mapping: null }),
      { currency: 'EUR', sheetId: null, columnMapping: null });
  });
});
