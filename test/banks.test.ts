import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { bankChoices, consentDays, EnableBankingError } from '../lib/enablebanking';
import { mockCallbackTarget, startMockConsent } from '../lib/mockconsent';
import { ApiError } from '../lib/errors';
import type { VercelRequest } from '@vercel/node';
import { enableBankingFailure } from '../lib/enablebankingerror';
import { DECLINING_TEST_BANK, parseCountry, testBanks } from '../lib/routes/banks';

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

describe('the consent asked of a bank', () => {
  test("no longer than the bank grants, else ours", () => {
    const saved = process.env.ENABLE_BANKING_CONSENT_DAYS;
    delete process.env.ENABLE_BANKING_CONSENT_DAYS;
    try {
      assert.equal(consentDays(null), 90);
      assert.equal(consentDays(180), 90);
      assert.ok(consentDays(30) < 30 && consentDays(30) > 29.99, 'just under the bank\'s limit');
    } finally {
      if (saved !== undefined) process.env.ENABLE_BANKING_CONSENT_DAYS = saved;
    }
  });

  test("Enable Banking's cap comes in seconds", () => {
    const [bank] = bankChoices([{ name: 'X', country: 'DK', maximum_consent_validity: 15_552_000 }]);
    assert.equal(bank.maxConsentDays, 180);
    assert.equal(bankChoices([{ name: 'Y', country: 'DK' }])[0].maxConsentDays, null);
  });
});

describe('the mock bank consent', () => {
  const app = 'cleansheets://oauth/bank';
  test('the callback hands the app a handle, or a refusal', () => {
    assert.equal(mockCallbackTarget({ test_handle: 'h-1' }, app), `${app}?status=success&handle=h-1`);
    assert.equal(mockCallbackTarget({ test: 'declined' }, app), `${app}?status=denied`);
    assert.equal(mockCallbackTarget({ code: 'real', state: 's' }, app), null, 'a real callback is left alone');
  });

  test('only a mock bank can be picked', async () => {
    const req = { headers: { host: 'localhost:3000' } } as unknown as VercelRequest;
    const now = new Date('2027-01-10T12:00:00Z');
    for (const bank of ['Danske Bank', 'Nope']) {
      await assert.rejects(startMockConsent(req, 'u', bank, 'DK', now),
        (err) => err instanceof ApiError && err.status === 400, bank);
    }
    assert.equal(await startMockConsent(req, 'u', DECLINING_TEST_BANK, 'DK', now),
      'http://localhost:3000/auth/bank/callback?test=declined');
  });

  test('one mock bank declines, so the refusal can be walked', () => {
    assert.ok(testBanks('DK').some((b) => b.name === DECLINING_TEST_BANK));
  });
});
