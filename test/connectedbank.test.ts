import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { before, test } from 'node:test';

import { storedBank } from '../api/auth/bank';
import { createOAuthState, readOAuthState, verifyOAuthState } from '../lib/auth';
import { aspspFrom } from '../lib/enablebanking';

before(() => {
  process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
});

test('a bank consent state carries the picked bank, signed', () => {
  const state = createOAuthState('user-1', { name: 'Danske Bank', country: 'DK' });
  assert.deepEqual(readOAuthState(state), { userId: 'user-1', bank: { name: 'Danske Bank', country: 'DK' } });
  assert.equal(verifyOAuthState(state), 'user-1');
});

test('a state without a bank reads as none', () => {
  assert.deepEqual(readOAuthState(createOAuthState('user-1')), { userId: 'user-1', bank: null });
});

test('a bank swapped into a signed state is refused', () => {
  const [, signature] = createOAuthState('user-1', { name: 'Danske Bank', country: 'DK' }).split('.');
  const forged = Buffer.from(
    JSON.stringify({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 60, bank: { name: 'Nordea', country: 'DK' } }),
  ).toString('base64url');
  assert.equal(readOAuthState(`${forged}.${signature}`), null);
});

test('a bank is read only when both halves are non-empty strings', () => {
  assert.deepEqual(aspspFrom('Mock Bank', 'DK'), { name: 'Mock Bank', country: 'DK' });
  for (const [name, country] of [[null, 'DK'], ['Mock Bank', null], ['', 'DK'], [1, 'DK'], [undefined, undefined]]) {
    assert.equal(aspspFrom(name, country), null);
  }
});

test('finalize stores the consent bank, or clears a stale one', () => {
  assert.deepEqual(storedBank('Nordea', 'SE'), { bank_name: 'Nordea', bank_country: 'SE' });
  assert.deepEqual(storedBank(null, null), { bank_name: null, bank_country: null });
});
