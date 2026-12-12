import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getVerifiedUser } from '../lib/auth';
import { mintAccessToken, providerAllowed, rotateSession, verifyAccessToken } from '../lib/session';
import { getGoogleAuthForUser } from '../lib/sheets';
import googleHandler from '../api/auth/google';

// The guards that keep the test world and the real world apart: a token from one
// is refused in the other, renewing a session follows the same rule, and a test
// profile never reaches Google.

const TEST_WORLD = { TEST_WORLD: '1', VERCEL_ENV: 'development', SUPABASE_URL: 'https://dev.supabase.co', SUPABASE_PROD_URL: 'https://prod.supabase.co' };
const REAL_WORLD = { VERCEL_ENV: 'production', SUPABASE_URL: 'https://prod.supabase.co', SUPABASE_PROD_URL: 'https://prod.supabase.co' };

const saved = { ...process.env };
const realFetch = globalThis.fetch;

/**
 * Stands in for Supabase's REST API: a stored session that belongs to a user of
 * `provider`, and a record of every request, so a test can show a refusal came
 * before anything was called.
 */
function fakeSupabase(provider: string) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if ((init?.method ?? 'GET') === 'GET' && url.includes('/user_sessions')) {
      return json({ user_id: 'u-1', expires_at: new Date(Date.now() + 86_400_000).toISOString() });
    }
    if ((init?.method ?? 'GET') === 'GET' && url.includes('/users')) {
      return json({ auth_provider: provider, google_refresh_token: null });
    }
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  return calls;
}
function useWorld(world: Record<string, string>) {
  for (const key of ['TEST_WORLD', 'VERCEL_ENV', 'SUPABASE_URL', 'SUPABASE_PROD_URL']) delete process.env[key];
  Object.assign(process.env, world);
}
beforeEach(() => {
  process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
});
afterEach(() => {
  process.env = { ...saved };
  globalThis.fetch = realFetch;
});

function request(token: string, query: Record<string, string> = {}, method = 'GET'): VercelRequest {
  return { method, query, headers: { authorization: `Bearer ${token}` }, body: {} } as unknown as VercelRequest;
}

function response() {
  const answer: { status?: number; body?: { code: string; message?: string } } = {};
  const res = {
    status(code: number) { answer.status = code; return res; },
    json(body: { code: string; message?: string }) { answer.body = body; return res; },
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
  test('a test profile session is not renewed outside the test world', async () => {
    useWorld({ ...REAL_WORLD, SUPABASE_URL: 'https://fake.supabase.co' });
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake';
    fakeSupabase('test');
    assert.equal(await rotateSession('refresh'), null);
  });

  test('a real account session is not renewed by a backend running the test world', async () => {
    useWorld({ ...TEST_WORLD, SUPABASE_URL: 'https://fake.supabase.co' });
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake';
    fakeSupabase('google');
    assert.equal(await rotateSession('refresh'), null);
  });

  test('a test profile session is renewed in the test world', async () => {
    useWorld({ ...TEST_WORLD, SUPABASE_URL: 'https://fake.supabase.co' });
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake';
    fakeSupabase('test');
    const tokens = await rotateSession('refresh');
    assert.equal(verifyAccessToken(tokens!.accessToken)?.provider, 'test');
  });
});

describe('two worlds: no Google for test profiles', () => {
  test('starting the Google consent is refused before anything is called', async () => {
    useWorld(TEST_WORLD);
    const calls = fakeSupabase('test');
    const { res, answer } = response();
    await googleHandler(request(mintAccessToken('u-test', 'test'), { action: 'start' }), res);
    assert.equal(answer.status, 400);
    assert.match(answer.body?.message ?? '', /Test profiles/);
    assert.deepEqual(calls, []);
  });

  test('finalizing a Google consent is refused before the handle is looked at', async () => {
    useWorld(TEST_WORLD);
    const calls = fakeSupabase('test');
    const { res, answer } = response();
    const req = request(mintAccessToken('u-test', 'test'), { action: 'finalize' }, 'POST');
    (req as { body: unknown }).body = { handle: 'a'.repeat(43) };
    await googleHandler(req, res);
    assert.equal(answer.status, 400);
    assert.match(answer.body?.message ?? '', /Test profiles/);
    assert.deepEqual(calls, []);
  });

  test('the Sheets client refuses a test profile before reaching Google', async () => {
    useWorld({ ...TEST_WORLD, SUPABASE_URL: 'https://fake.supabase.co' });
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake';
    const calls = fakeSupabase('test');
    await assert.rejects(getGoogleAuthForUser('u-test'), { code: 'SHEET_NOT_FOUND' });
    assert.ok(calls.every((call) => call.includes('fake.supabase.co')), 'only the user row was read');
  });
});
