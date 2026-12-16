import type { VercelRequest } from '@vercel/node';

// The test world: test profiles, the mock bank and the movable clock. It exists so
// features can be built and walked without touching the owner's real bank or real
// Google Sheet. Everything here is refused unless the test world is switched on,
// and it can never be switched on in production.

/**
 * The only profiles the test world signs in. `owner-test` and `friend-test` arrive set
 * up (mock bank connected); `new-test` arrives with nothing, like a fresh install, so
 * onboarding can be walked: the bank picker, the consent and the first month.
 */
export const TEST_PROFILES = ['owner-test', 'friend-test', 'new-test'] as const;
export type TestProfile = (typeof TEST_PROFILES)[number];

/**
 * On only when `TEST_WORLD=1`, on a local server (never a Vercel preview or
 * production), and when the production database is named and is not the one in
 * use. It fails closed: without `SUPABASE_PROD_URL` to compare against, it stays off.
 */
export function testWorldEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.TEST_WORLD !== '1') return false;
  if (env.VERCEL_ENV !== undefined && env.VERCEL_ENV !== 'development') return false;
  const prodUrl = env.SUPABASE_PROD_URL?.trim();
  const dbUrl = env.SUPABASE_URL?.trim();
  if (!prodUrl || !dbUrl || dbUrl === prodUrl) return false;
  return true;
}

export function isTestProfile(value: unknown): value is TestProfile {
  return typeof value === 'string' && (TEST_PROFILES as readonly string[]).includes(value);
}

const TEST_NOW_HEADER = 'x-test-now';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * "Now" for a request: the one clock for every date the user can see (the mock
 * bank, months, the bank consent). In the test world the app may send
 * `X-Test-Now` (an ISO date or date-time) to move it; anywhere else, and for an
 * unparseable value, it is the real time. A bare date means noon UTC, which is
 * the same calendar day in every European time zone, so "the 1st" never reads
 * as the last day of the month before.
 *
 * Session tokens, consent handles and other security expiries stay on the real
 * clock: moving the test clock must never keep a credential alive.
 */
export function requestNow(
  req: Pick<VercelRequest, 'headers'>,
  env: NodeJS.ProcessEnv = process.env,
): Date {
  if (!testWorldEnabled(env)) return new Date();
  const raw = req.headers[TEST_NOW_HEADER];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!value) return new Date();
  const parsed = new Date(DATE_ONLY.test(value) ? `${value}T12:00:00Z` : value);
  if (Number.isNaN(parsed.getTime())) {
    // Said out loud: otherwise a typo in the debug menu reads as "the clock didn't move".
    console.warn(`test world: unreadable X-Test-Now "${value}", using the real time`);
    return new Date();
  }
  return parsed;
}
