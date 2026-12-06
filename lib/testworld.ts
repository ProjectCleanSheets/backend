import type { VercelRequest } from '@vercel/node';

// The test world: test profiles, the mock bank and the movable clock. It exists so
// features can be built and walked without touching the owner's real bank or real
// Google Sheet. Everything here is refused unless the test world is switched on,
// and it can never be switched on in production.

/** The only profiles the test world signs in. */
export const TEST_PROFILES = ['owner-test', 'friend-test'] as const;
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

/**
 * "Now" for a request. In the test world the app may send `X-Test-Now`
 * (an ISO date or date-time) to move the clock; anywhere else, and for an
 * unparseable value, it is the real time.
 */
export function requestNow(
  req: Pick<VercelRequest, 'headers'>,
  env: NodeJS.ProcessEnv = process.env,
): Date {
  if (!testWorldEnabled(env)) return new Date();
  const raw = req.headers[TEST_NOW_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return new Date();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}
