import { createHmac, createPublicKey, createVerify, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { deleteStoredData } from './accountdata';
import { currentMonth } from './danishmonth';
import { sendError } from './errors';
import { OAuth2Client } from 'google-auth-library';
import { encryptToken, loadEncryptionKey } from './crypto';
import { aspspFrom, type Aspsp } from './enablebanking';
import { verifyAccessToken } from './session';
import { getSupabase } from './supabase';
import { type TestProfile } from './testworld';

const verifierClient = new OAuth2Client();

// 'test' = a test-world profile (lib/testworld.ts); refused outside the test world.
export type AuthProvider = 'google' | 'apple' | 'test';

export interface AuthedUser {
  // Stable internal identity (users.id, a uuid) — the single key every query
  // filters on. Independent of which provider the caller logged in with.
  userId: string;
  provider: AuthProvider;
}

// Issuers, used both to route an incoming bearer token to the right verifier and
// (re-checked) inside each verifier.
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';

/**
 * Authenticates an app request: verifies the `Authorization: Bearer
 * <access_token>` header — a backend-issued session token — and returns
 * the caller's stable internal identity. Identity comes only from the verified
 * token, never from the request body.
 *
 * Provider identity tokens are NOT accepted here: they are exchanged for a
 * session exactly once, by signInWithIdentityToken. So verification is a local
 * signature check — no provider round-trip and no database lookup, both of which
 * this used to do on every request.
 *
 * Returns null when there is no valid token (→ 401), which the app answers by
 * refreshing the session (POST /api/auth/session/refresh) and, failing that,
 * signing in again.
 */
/** The verified caller, or null after answering 401 — the check every endpoint starts with. */
export async function requireUser(req: VercelRequest, res: VercelResponse): Promise<AuthedUser | null> {
  const user = await getVerifiedUser(req);
  if (!user) sendError(res, 401, 'GOOGLE_TOKEN_EXPIRED', 'Missing or invalid access token');
  return user;
}

export async function getVerifiedUser(req: VercelRequest): Promise<AuthedUser | null> {
  const token = bearerToken(req);
  if (!token) {
    return null;
  }
  return verifyAccessToken(token);
}

/**
 * Sign-in: verifies a provider identity token from the `Authorization: Bearer`
 * header — a Google ID token or an Apple identity token, either way checking
 * signature, issuer, audience and expiry — and maps it to the stable internal
 * user, provisioning the row on first sight. Used only by POST /api/auth/session,
 * which exchanges it for a session token pair.
 *
 * Returns null when there is no valid token (→ 401). Database failures throw
 * (→ 500), keeping the "no token" (null) and "backend broke" (throw) cases
 * distinct for callers.
 */
export async function signInWithIdentityToken(req: VercelRequest): Promise<AuthedUser | null> {
  const token = bearerToken(req);
  if (!token) {
    return null;
  }

  const provider = detectProvider(token);
  let subject: string | null = null;
  if (provider === 'google') {
    subject = await verifyGoogleToken(token);
  } else if (provider === 'apple') {
    subject = await verifyAppleToken(token);
  }
  if (!provider || !subject) {
    return null;
  }

  return { userId: await resolveUserId(provider, subject), provider };
}

function bearerToken(req: VercelRequest): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return null;
  }
  return header.slice('Bearer '.length).trim() || null;
}

/**
 * Peeks at the (still unverified) `iss` claim only to pick which verifier to run.
 * The chosen verifier independently re-checks the issuer, so a forged `iss` here
 * cannot bypass verification — at worst it routes to a verifier that rejects it.
 */
function detectProvider(token: string): AuthProvider | null {
  const claims = decodeJwtSegment(token, 1);
  if (!claims) {
    return null;
  }
  if (claims.iss === APPLE_ISSUER) {
    return 'apple';
  }
  if (typeof claims.iss === 'string' && GOOGLE_ISSUERS.includes(claims.iss)) {
    return 'google';
  }
  return null;
}

/**
 * Every OAuth client of ours whose ID tokens we accept at sign-in.
 *
 * Two, because the same Google project has two clients doing different jobs:
 *
 * - `GOOGLE_CLIENT_ID` is the **web** client. It is paired with a secret and a
 *   redirect URI and drives the server-side Sheets consent flow.
 * - `GOOGLE_IOS_CLIENT_ID` is the **iOS** client the app signs in with. Its
 *   tokens carry `aud = <ios client id>`, so verifying only against the web
 *   client rejected every single sign-in from the app (401
 *   GOOGLE_TOKEN_EXPIRED) — the bug this list exists to fix.
 *
 * Neither id is a secret; the iOS one ships inside the app binary. Optional, so
 * an unset `GOOGLE_IOS_CLIENT_ID` simply keeps the previous single-audience
 * behaviour instead of breaking the web flow.
 */
function googleAudiences(): string[] {
  const web = process.env.GOOGLE_CLIENT_ID;
  if (!web) {
    throw new Error('GOOGLE_CLIENT_ID is not set');
  }
  const ios = process.env.GOOGLE_IOS_CLIENT_ID;
  return ios ? [web, ios] : [web];
}

/** Returns the verified Google `sub`, or null if the token is not valid for us. */
async function verifyGoogleToken(idToken: string): Promise<string | null> {
  try {
    // `audience` takes an array: the token must match *one* of our clients. This
    // widens the accepted set, it does not weaken the check — a token minted for
    // anyone else's client is still rejected.
    const ticket = await verifierClient.verifyIdToken({
      idToken,
      audience: googleAudiences(),
    });
    return ticket.getPayload()?.sub ?? null;
  } catch {
    return null;
  }
}

interface AppleJwk {
  kty: string;
  kid: string;
  n: string;
  e: string;
}

// Apple's signing keys rotate rarely; cache the JWKS and refetch on a kid miss.
let appleJwksCache: { keys: AppleJwk[]; fetchedAt: number } | null = null;
const APPLE_JWKS_TTL_MS = 60 * 60 * 1000;

async function appleKeyForKid(kid: string): Promise<AppleJwk | null> {
  const fresh = appleJwksCache && Date.now() - appleJwksCache.fetchedAt < APPLE_JWKS_TTL_MS;
  let key = fresh ? appleJwksCache!.keys.find((k) => k.kid === kid) : undefined;
  if (!key) {
    // Cache miss or possible key rotation — (re)fetch and look again.
    const res = await fetch(APPLE_JWKS_URL);
    if (!res.ok) {
      throw new Error(`Apple JWKS fetch failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { keys: AppleJwk[] };
    appleJwksCache = { keys: body.keys, fetchedAt: Date.now() };
    key = body.keys.find((k) => k.kid === kid);
  }
  return key ?? null;
}

/**
 * Verifies an Apple identity token: RS256 signature against Apple's JWKS, then
 * issuer, audience (APPLE_CLIENT_ID) and expiry. RS256 is hard-required from the
 * header and the key is used only for RSA-SHA256 verification, so there is no
 * `alg: none`/HS256 confusion path. Returns the verified Apple `sub`, or null on
 * any failure.
 */
async function verifyAppleToken(idToken: string): Promise<string | null> {
  const clientId = process.env.APPLE_CLIENT_ID;
  if (!clientId) {
    throw new Error('APPLE_CLIENT_ID is not set');
  }

  const parts = idToken.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [headerB64, payloadB64, signatureB64] = parts;

  const header = decodeJwtSegment(idToken, 0);
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') {
    return null;
  }

  const jwk = await appleKeyForKid(header.kid);
  if (!jwk || jwk.kty !== 'RSA') {
    return null;
  }

  const publicKey = createPublicKey({ key: jwk as unknown as object, format: 'jwk' });
  const signatureValid = createVerify('RSA-SHA256')
    .update(`${headerB64}.${payloadB64}`)
    .verify(publicKey, Buffer.from(signatureB64, 'base64url'));
  if (!signatureValid) {
    return null;
  }

  const payload = decodeJwtSegment(idToken, 1);
  if (!payload || payload.iss !== APPLE_ISSUER) {
    return null;
  }
  const audOk = Array.isArray(payload.aud)
    ? payload.aud.includes(clientId)
    : payload.aud === clientId;
  if (!audOk) {
    return null;
  }
  if (typeof payload.exp !== 'number' || payload.exp <= Math.floor(Date.now() / 1000)) {
    return null;
  }
  if (typeof payload.sub !== 'string' || !payload.sub) {
    return null;
  }
  return payload.sub;
}

// Decodes JWT segment `index` (0 = header, 1 = payload) as JSON without verifying
// anything — used only for routing/claim reads after (or before) verification.
function decodeJwtSegment(token: string, index: number): Record<string, unknown> | null {
  const segment = token.split('.')[index];
  if (!segment) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Maps a verified (provider, subject) to the internal user id, provisioning the
 * row on first sign-in. The upsert makes concurrent first sign-ins for the same
 * identity converge on a single row instead of racing to insert duplicates.
 */
async function resolveUserId(provider: AuthProvider, subject: string): Promise<string> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('users')
    .select('id')
    .eq('auth_provider', provider)
    .eq('provider_subject', subject)
    .maybeSingle();
  if (error) {
    throw new Error(`user lookup failed: ${error.message}`);
  }
  if (data) {
    return data.id as string;
  }

  const { data: created, error: insertError } = await supabase
    .from('users')
    .upsert(
      { auth_provider: provider, provider_subject: subject, updated_at: new Date().toISOString() },
      { onConflict: 'auth_provider,provider_subject' },
    )
    .select('id')
    .single();
  if (insertError) {
    throw new Error(`user provisioning failed: ${insertError.message}`);
  }
  return created.id as string;
}

/**
 * Signs in a test-world profile. `owner-test` and `friend-test` are set up again on
 * every sign-in (a stand-in sheet config, a mock bank consent, a currency, categories
 * and a month with budgets, each only where missing), so the app lands on the queue; `new-test` is left as it is, so a fresh or reset one has no bank and
 * onboarding connects one through the mock consent. The consent runs from the test clock's `now`, so a profile
 * signed in on a moved clock starts with a healthy bank, and moving the clock far
 * enough later shows the expiry. The caller must have checked `testWorldEnabled()`.
 */
export async function signInTestProfile(profile: TestProfile, now: Date): Promise<AuthedUser> {
  const userId = await resolveUserId('test', profile);
  if (profile !== 'new-test') await connectTestProfile(userId, now);
  // Every user has the five sections; a reset profile gets them back at once.
  const sections = await getSupabase().rpc('ensure_sections', { p_user: userId });
  if (sections.error) {
    throw new Error(`test profile setup failed: ${sections.error.message}`);
  }
  if (profile !== 'new-test') {
    await setUpBudget(userId, sections.data as { id: string; kind: string }[]);
    await startTestMonth(userId, now);
  }
  return { userId, provider: 'test' };
}

/** The categories a set-up test profile starts with, by section kind. */
const TEST_CATEGORIES: Record<string, string[]> = {
  income: ['Salary'],
  expenses: ['Groceries', 'Transport', 'Eating out'],
  bills: ['Rent', 'Internet'],
  savings: ['Buffer'],
};

/**
 * A set-up profile also has a currency and categories, so it lands past onboarding.
 * Both are filled only when missing (no live category at all): a currency or
 * categories changed while testing stay as they are.
 */
async function setUpBudget(userId: string, sections: { id: string; kind: string }[]): Promise<void> {
  const db = getSupabase();
  const currency = await db
    .from('users')
    .update({ currency: 'DKK', updated_at: new Date().toISOString() })
    .eq('id', userId)
    .is('currency', null);
  if (currency.error) throw new Error(`test profile setup failed: ${currency.error.message}`);

  const existing = await db
    .from('categories')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .is('archived_at', null);
  if (existing.error) throw new Error(`test profile setup failed: ${existing.error.message}`);
  if ((existing.count ?? 0) > 0) return;
  for (const section of sections) {
    for (const name of TEST_CATEGORIES[section.kind] ?? []) {
      const created = await db.rpc('create_category', { p_user: userId, p_section: section.id, p_name: name });
      // A sign-in at the same moment created it first: fine, it exists.
      if (created.error && created.error.code !== '23505') {
        throw new Error(`test profile setup failed: ${created.error.message}`);
      }
    }
  }
}

/** What a set-up profile's first month starts with: a carry-in and budgets by name. */
const TEST_OPENING = 14000;
const TEST_BUDGETS: Record<string, number> = {
  Groceries: 3000,
  Transport: 600,
  'Eating out': 800,
  Rent: 7500,
  Internet: 249,
  Buffer: 1000,
};

/**
 * A set-up profile has a month open, the month of the test clock's `now`, so the
 * Budget screen has something to show. The month is started only when the profile
 * has none, and a test category gets its budget only when it has none in that month:
 * months and budgets changed while testing stay as they are, and a setup cut short
 * by a sign-in at the same moment is finished by the next one.
 */
async function startTestMonth(userId: string, now: Date): Promise<void> {
  const db = getSupabase();
  const latest = await db.from('months').select('id').eq('user_id', userId).order('month', { ascending: false }).limit(1).maybeSingle();
  if (latest.error) throw new Error(`test profile setup failed: ${latest.error.message}`);
  let monthId = latest.data?.id as string | undefined;
  if (!monthId) {
    const month = currentMonth(now);
    const started = await db.rpc('start_month', { p_user: userId, p_month: month, p_opening: TEST_OPENING });
    monthId = started.error ? undefined : (started.data as string | null) ?? undefined;
    if (!monthId) {
      const row = await db.from('months').select('id').eq('user_id', userId).eq('month', month).maybeSingle();
      // A refusal with the month there is a sign-in at the same moment that started it first.
      if (!row.data) throw new Error(`test profile setup failed: ${started.error?.message ?? row.error?.message ?? 'no month'}`);
      monthId = row.data.id as string;
    }
  }
  const [categories, budgets] = await Promise.all([
    db.from('categories').select('id, name').eq('user_id', userId).is('archived_at', null),
    db.from('month_budgets').select('category_id').eq('user_id', userId).eq('month_id', monthId),
  ]);
  if (categories.error) throw new Error(`test profile setup failed: ${categories.error.message}`);
  if (budgets.error) throw new Error(`test profile setup failed: ${budgets.error.message}`);
  const budgeted = new Set((budgets.data ?? []).map((b) => b.category_id as string));
  for (const category of categories.data ?? []) {
    const amount = TEST_BUDGETS[category.name as string];
    if (amount === undefined || budgeted.has(category.id as string)) continue;
    const set = await db.rpc('set_budget', { p_user: userId, p_month: monthId, p_category: category.id, p_amount: amount });
    if (set.error) throw new Error(`test profile setup failed: ${set.error.message}`);
  }
}

/** A set-up test profile: a stand-in sheet config and a mock bank consent from `now`. */
async function connectTestProfile(userId: string, now: Date): Promise<void> {
  const { error } = await getSupabase()
    .from('users')
    .update({
      sheet_id: 'test-world',
      column_mapping: TEST_COLUMN_MAPPING,
      bank_access_token: encryptToken('mock-bank'),
      bank_token_expiry: testConsentExpiry(now),
      bank_name: 'Mock Bank',
      bank_country: 'DK',
      updated_at: new Date().toISOString(),
    })
    .eq('id', userId);
  if (error) {
    throw new Error(`test profile setup failed: ${error.message}`);
  }
}

/**
 * Wipes everything stored for a test profile, so its next sign-in starts it afresh
 * (a new internal id included). Looks the profile up by its test identity only, so
 * no real account can be reached. False when a delete failed. The caller must have
 * checked `testWorldEnabled()`.
 */
export async function resetTestProfile(profile: TestProfile): Promise<boolean> {
  const { data, error } = await getSupabase()
    .from('users')
    .select('id')
    .eq('auth_provider', 'test')
    .eq('provider_subject', profile)
    .maybeSingle();
  if (error) {
    console.error('auth/session: test profile lookup failed:', error.message);
    return false;
  }
  return data ? deleteStoredData(data.id as string, 'auth/session') : true;
}

// Read by the app only to decide that setup is finished; no sheet sits behind it.
const TEST_COLUMN_MAPPING = {
  Expenses: { category_col: 'F', budget_col: 'G', actual_col: 'H' },
};
const TEST_CONSENT_MS = 90 * 86_400_000;

/** When a test profile's mock bank consent runs out: 90 days, like a real one. */
export function testConsentExpiry(now: Date): string {
  return new Date(now.getTime() + TEST_CONSENT_MS).toISOString();
}

// OAuth `state` parameter: HMAC-signed payload binding the consent flow to the
// user who initiated it (CSRF protection). Key is derived from ENCRYPTION_KEY so
// no extra secret is needed.
const STATE_TTL_SECONDS = 600;
// 256-bit key, matching the HMAC-SHA256 block recommendation.
const STATE_HMAC_KEY_BYTES = 32;

function stateHmacKey(): Buffer {
  return Buffer.from(
    hkdfSync('sha256', loadEncryptionKey(), '', 'cleansheets-oauth-state', STATE_HMAC_KEY_BYTES),
  );
}

function sign(payload: string): string {
  return createHmac('sha256', stateHmacKey()).update(payload).digest('base64url');
}

// Binds the consent flow to the internal user id (any provider), not to a Google
// account — Apple users connect Google Sheets too.
export function createOAuthState(userId: string, bank?: Aspsp): string {
  const payload = Buffer.from(
    JSON.stringify({ sub: userId, exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS, ...(bank ? { bank } : {}) }),
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

/** Returns the internal user id the state was issued for, or null if invalid/expired. */
export function verifyOAuthState(state: string): string | null {
  return readOAuthState(state)?.userId ?? null;
}

/**
 * The user and, for a bank consent, the bank the consent was started with: signed,
 * so the callback stores the bank the user picked under the name the bank list uses.
 */
export function readOAuthState(state: string): { userId: string; bank: Aspsp | null } | null {
  const [payload, signature] = state.split('.');
  if (!payload || !signature) {
    return null;
  }
  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof parsed.sub !== 'string' || typeof parsed.exp !== 'number') {
      return null;
    }
    if (parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return { userId: parsed.sub, bank: aspspFrom(parsed.bank?.name, parsed.bank?.country) };
  } catch {
    return null;
  }
}
