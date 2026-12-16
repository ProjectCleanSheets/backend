import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { bankChoices, EnableBankingError } from '../lib/enablebanking';
import { enableBankingFailure } from '../lib/enablebankingerror';
import { parseCountry, testBanks } from '../lib/routes/banks';

describe('the bank picker', () => {
  test('country: two letters, any case, with a plain message when missing', () => {
    assert.deepEqual(parseCountry({ country: 'se' }), { country: 'SE' });
    assert.deepEqual(parseCountry({ country: ' DK ' }), { country: 'DK' });
    for (const query of [{}, { country: 'DNK' }, { country: 'D1' }]) {
      assert.deepEqual(parseCountry(query), { error: 'country must be a two-letter ISO code like "DK"' }, JSON.stringify(query));
    }
  });

  test("Enable Banking's list: unreadable entries dropped, sorted in Danish order", () => {
    const banks = bankChoices([
      { name: 'Ålandsbanken', country: 'FI', logo: 'https://x/a.png' },
      { name: 'Nordea', country: 'FI' },
      { country: 'FI' },
      { name: 'Danske Bank', country: 'FI', logo: 42 },
    ]);
    assert.deepEqual(banks.map((b) => [b.name, b.logo]), [
      ['Danske Bank', null], ['Nordea', null], ['Ålandsbanken', 'https://x/a.png'],
    ]);
    assert.deepEqual(bankChoices(undefined), []);
  });

  test('a test profile picks from a fixed list in the country it asked for', () => {
    const banks = testBanks('SE');
    assert.ok(banks.length > 1);
    assert.ok(banks.every((b) => b.country === 'SE' && b.logo === null));
  });

  test("a refusal says whose fault it is", () => {
    const at = (status: number) => enableBankingFailure(new EnableBankingError(status, '/aspsps'), 'listing banks');
    assert.deepEqual([at(401).status, at(401).code], [500, 'SUPABASE_ERROR']);
    assert.deepEqual([at(422).status, at(422).code], [400, 'INVALID_REQUEST']);
    assert.deepEqual([at(503).status, at(503).code], [502, 'SUPABASE_ERROR']);
    assert.match(at(503).message, /listing banks.*try again/);
  });
});
