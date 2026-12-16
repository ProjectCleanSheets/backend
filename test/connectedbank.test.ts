import assert from 'node:assert/strict';
import { test } from 'node:test';

import { connectedBank } from '../api/auth/bank';
import { bankSession } from '../lib/enablebanking';

test('a session answer names its bank when it carries both halves', () => {
  const session = bankSession({
    session_id: 's1',
    access: { valid_until: '2027-03-01T00:00:00Z' },
    aspsp: { name: 'Danske Bank', country: 'DK' },
  });
  assert.deepEqual(session, { sessionId: 's1', validUntil: '2027-03-01T00:00:00Z', bank: { name: 'Danske Bank', country: 'DK' } });
});

test('a session answer without a usable bank has none', () => {
  for (const aspsp of [undefined, null, {}, { name: 'Danske Bank' }, { name: '', country: 'DK' }, { name: 1, country: 'DK' }]) {
    assert.equal(bankSession({ session_id: 's', access: { valid_until: 'x' }, aspsp }).bank, null);
  }
});

test('the stored bank is served only when both halves are there', () => {
  assert.deepEqual(connectedBank('Mock Bank', 'DK'), { name: 'Mock Bank', country: 'DK' });
  assert.equal(connectedBank(null, 'DK'), null);
  assert.equal(connectedBank('Mock Bank', null), null);
  assert.equal(connectedBank(undefined, undefined), null);
});
