import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getVerifiedUser } from '../lib/auth';
import { mintAccessToken, providerAllowed, verifyAccessToken } from '../lib/session';
import googleHandler from '../api/auth/google';

// The guards that keep the test world and the real world apart: a token from one
// is refused in the other, renewing a session follows the same rule, and a test
// profile never reaches Google.

const TEST_WORLD = { TEST_WORLD: '1', VERCEL_ENV: 'development', SUPABASE_URL: 'https://dev.supabase.co', SUPABASE_PROD_URL: 'https://prod.supabase.co' };
const REAL_WORLD = { VERCEL_ENV: 'production', SUPABASE_URL: 'https://prod.supabase.co', SUPABASE_PROD_URL: 'https://prod.supabase.co' };

const saved = { ...process.env };
function useWorld(world: Record<string, string>) {
  for (const key of ['TEST_WORLD', 'VERCEL_ENV', 'SUPABASE_URL', 'SUPABASE_PROD_URL']) delete process.env[key];
  Object.assign(process.env, world);
}
beforeEach(() => {
  process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
});
afterEach(() => {
  process.env = { ...saved };
});

function request(token: string, query: Record<string, string> = {}, method = 'GET'): VercelRequest {
  return { method, query, headers: { authorization: `Bearer ${token}` }, body: {} } as unknown as VercelRequest;
}

function response() {
  const answer: { status?: number; body?: { code: string } } = {};
  const res = {
    status(code: number) { answer.status = code; return res; },
    json(body: { code: string }) { answer.body = body; return res; },
    setHeader() { return res; },
  };
  return { res: res as unknown as VercelResponse, answer };
}

describe('two worlds: tokens', () => {
  test('a test profile token works only in the test world', () => {
    const token = mintAccessToken('u-test', 'test');
    useWorld(TEST_WORLD);
    assert.equal(verifyAccessToken(token)?.provider, 'test');
    useWorld(REAL_WORLD);
    assert.equal(verifyAccessToken(token), null);
  });

  test('a real account token is refused by a backend running the test world', async () => {
    const token = mintAccessToken('u-real', 'apple');
    useWorld(TEST_WORLD);
    assert.equal(await getVerifiedUser(request(token)), null);
    useWorld(REAL_WORLD);
    assert.equal((await getVerifiedUser(request(token)))?.userId, 'u-real');
  });

  test('a token signed with another key is refused', () => {
    const token = mintAccessToken('u-real', 'google');
    process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
    useWorld(REAL_WORLD);
    assert.equal(verifyAccessToken(token), null);
  });
});

describe('two worlds: renewing a session', () => {
  test('follows the same rule as using one', () => {
    assert.equal(providerAllowed('test', TEST_WORLD), true);
    assert.equal(providerAllowed('google', TEST_WORLD), false);
    assert.equal(providerAllowed('apple', TEST_WORLD), false);
    assert.equal(providerAllowed('test', REAL_WORLD), false);
    assert.equal(providerAllowed('google', REAL_WORLD), true);
    assert.equal(providerAllowed('apple', REAL_WORLD), true);
  });
});

describe('two worlds: no Google for test profiles', () => {
  test('starting the Google consent is refused before anything is called', async () => {
    useWorld(TEST_WORLD);
    const { res, answer } = response();
    await googleHandler(request(mintAccessToken('u-test', 'test'), { action: 'start' }), res);
    assert.equal(answer.status, 400);
    assert.equal(answer.body?.code, 'INVALID_REQUEST');
  });

  test('finalizing a Google consent is refused before anything is called', async () => {
    useWorld(TEST_WORLD);
    const { res, answer } = response();
    await googleHandler(request(mintAccessToken('u-test', 'test'), { action: 'finalize' }, 'POST'), res);
    assert.equal(answer.status, 400);
    assert.equal(answer.body?.code, 'INVALID_REQUEST');
  });
});
