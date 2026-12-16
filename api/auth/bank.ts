import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { createOAuthState, readOAuthState, requireUser } from '../../lib/auth';
import { MS_PER_DAY } from '../../lib/constants';
import { encryptToken } from '../../lib/crypto';
import { enableBankingFailure } from '../../lib/enablebankingerror';
import {
  defaultAspsp,
  EnableBankingError,
  exchangeCode,
  listBanks,
  startAuthSession,
  aspspFrom,
  type Aspsp,
} from '../../lib/enablebanking';
import { ApiError, sendError } from '../../lib/errors';
import {
  consumePendingGrant,
  HANDLE_MAX_LENGTH,
  mintPendingGrant,
} from '../../lib/pendinggrants';
import { banksRoute } from '../../lib/routes/banks';
import { getSupabase } from '../../lib/supabase';
import { mockCallbackTarget, startMockConsent } from '../../lib/mockconsent';
import { requestNow, testWorldEnabled } from '../../lib/testworld';
import { toWholeSecondISO } from '../../lib/time';

// Deep link the iOS app's ASWebAuthenticationSession listens on.
const APP_CALLBACK = 'cleansheets://oauth/bank';

// Generous cap for ASPSP names as listed by Enable Banking.
const MAX_BANK_NAME_LENGTH = 100;

// A consent close to expiry can be renewed early from iOS Settings; inside this
// window the app shows the renew button ("expiring"), after expiry "expired".
const RENEW_WINDOW_DAYS = 14;

// One-time handle for the two-step connect: the browser callback parks
// the exchanged session behind this handle and the app finalizes it under its own
// auth. Minting and single-use consumption live in lib/pendinggrants.ts.
const finalizeSchema = z.object({
  handle: z.string().min(1).max(HANDLE_MAX_LENGTH),
});

// Bank selection: optional in sandbox (defaults to Mock ASPSP), required in
// production where the app passes the user's bank.
const startQuerySchema = z.object({
  // `+` is decoded as a space before the name reaches Enable Banking.
  //
  // The query parser in front of this schema does not treat `+` as a space, so
  // `?bank=Danske+Bank` arrives — and is forwarded — as the literal string
  // "Danske+Bank", which earns a 422 "Wrong ASPSP name provided" from Enable
  // Banking and a 400 from here. The iOS app sends `%20` (pinned by a test), so
  // nothing is broken today; this removes the trap for any other client.
  //
  // Not theoretical: the production ASPSP name is `Danske Bank`, and every
  // Danish bank in that listing has a space in it.
  //
  // Trimmed after decoding so `?bank=+` becomes empty and is refused here with a
  // 400, rather than being forwarded as a lone space for Enable Banking to
  // reject with a 422 the user cannot act on.
  bank: z
    .string()
    .transform((value) => value.replace(/\+/g, ' ').trim())
    .pipe(z.string().min(1).max(MAX_BANK_NAME_LENGTH))
    .optional(),
  country: z
    .string()
    .transform((value) => value.trim().toUpperCase())
    .pipe(z.string().regex(/^[A-Z]{2}$/, 'country must be a two-letter ISO code like "DK"'))
    .optional(),
});

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.query.action === 'banks') return banksRoute(req, res);
  try {
    if (req.method === 'GET' && req.query.action === 'callback') {
      return await handleCallback(req, res);
    }
    if (req.method === 'POST' && req.query.action === 'finalize') {
      return await handleFinalize(req, res);
    }
    if (req.method === 'GET' && req.query.action === 'status') {
      return await handleStatus(req, res);
    }
    if (req.method === 'GET') {
      return await startConnect(req, res);
    }
    sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method or action');
  } catch (err) {
    // EnableBankingError carries only status + path + short reason — safe to log, never tokens.
    console.error('auth/bank failed:', err instanceof Error ? err.message : String(err));
    if (err instanceof ApiError) {
      return sendError(res, err.status, err.code, err.message);
    }
    if (err instanceof EnableBankingError) {
      const step = err.path === '/sessions' ? 'completing bank authorization' : 'starting bank authorization';
      const failure = enableBankingFailure(err, step);
      return sendError(res, failure.status, failure.code, failure.message);
    }
    sendError(res, 500, 'SUPABASE_ERROR', configHint(err) ?? 'Bank connection failed, please try again');
  }
}

// Our lib helpers throw with exact "X is not set / must be set" messages when
// env config is missing. Those name env vars, never secret values, and are the
// most common failure on a fresh deploy — worth surfacing to the caller.
// Anything else stays in the server log only.
function configHint(err: unknown): string | null {
  if (err instanceof Error && /is not set|must be set|must decode/.test(err.message)) {
    return `Server configuration error: ${err.message}`;
  }
  return null;
}

/**
 * GET /api/auth/bank — starts the Enable Banking consent flow and returns the
 * URL the iOS app opens in ASWebAuthenticationSession.
 */
async function startConnect(req: VercelRequest, res: VercelResponse): Promise<void> {
  const user = await requireUser(req, res);
  if (!user) return;
  const parsed = startQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid query');
  }
  if (user.provider === 'test') {
    const url = await startMockConsent(req, user.userId, parsed.data.bank, parsed.data.country, requestNow(req));
    res.status(200).json({ url });
    return;
  }

  const fallback = defaultAspsp();
  const name = parsed.data.bank ?? fallback?.name;
  const country = parsed.data.country ?? fallback?.country;
  if (!name || !country) {
    return sendError(
      res,
      400,
      'INVALID_REQUEST',
      'bank and country query parameters are required (there is no default bank outside sandbox)',
    );
  }

  // The consent asks for no more days than this bank grants, or the bank refuses it.
  // The sandbox's default bank needs no lookup.
  let maxDays: number | null = null;
  if (parsed.data.bank) {
    const listed = (await listBanks(country)).find((b) => b.name === name);
    if (!listed) {
      return sendError(res, 400, 'INVALID_REQUEST', `${name} isn't a bank Enable Banking lists for ${country}`);
    }
    maxDays = listed.maxConsentDays;
  }
  const url = await startAuthSession(createOAuthState(user.userId, { name, country }), { name, country }, maxDays);
  res.status(200).json({ url });
}

/**
 * GET /auth/bank/callback (rewritten to ?action=callback) — browser redirect
 * from Enable Banking. Validates state (CSRF), exchanges the code for a session,
 * and parks it behind a one-time handle rather than storing it directly: the
 * state only proves who *started* the flow, and anyone can be phished
 * into completing a consent against someone else's state. The app finalizes the
 * handle under its own verified auth (POST /api/auth/bank/finalize), so the
 * session can only ever land on the account that both initiated and
 * re-authenticated. Redirects to the app deep link with the handle attached.
 */
async function handleCallback(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (testWorldEnabled()) {
    const target = mockCallbackTarget(req.query, APP_CALLBACK);
    if (target) {
      res.redirect(302, target);
      return;
    }
  }
  const { code, state, error: consentError } = req.query;
  if (typeof consentError === 'string') {
    res.redirect(302, `${APP_CALLBACK}?status=denied`);
    return;
  }
  if (typeof code !== 'string' || typeof state !== 'string') {
    return sendError(res, 400, 'INVALID_REQUEST', 'Missing code or state');
  }

  const verified = readOAuthState(state);
  if (!verified) {
    return sendError(
      res,
      400,
      'INVALID_REQUEST',
      'Invalid or expired state — authorization must finish within 10 minutes, restart the bank connection from the app',
    );
  }

  const session = await exchangeCode(code);

  // Enable Banking issues no refresh token — the session_id is the credential
  // until valid_until, then the user must reconnect (BANK_TOKEN_EXPIRED). Store
  // it encrypted (same format as users.bank_access_token) behind a random handle
  // that expires in minutes; finalize moves the ciphertext across verbatim, so
  // the plaintext session never resurfaces here.
  const minted = await mintPendingGrant('bank_pending_sessions', verified.userId, {
    session_ciphertext: encryptToken(session.sessionId),
    valid_until: session.validUntil,
    ...(verified.bank ? { bank_name: verified.bank.name, bank_country: verified.bank.country } : {}),
  });
  if ('error' in minted) {
    console.error('auth/bank: storing pending session failed:', minted.error);
    return sendError(res, 500, 'SUPABASE_ERROR', 'Database write failed while completing bank authorization');
  }

  res.redirect(302, `${APP_CALLBACK}?status=success&handle=${encodeURIComponent(minted.handle)}`);
}

/**
 * POST /api/auth/bank/finalize (rewritten to ?action=finalize) — the app's
 * authenticated second step. Consumes the one-time handle from the callback deep
 * link and stores the parked bank session on the *verified caller's* row. The
 * handle is single-use (deleted up front) and short-lived, and only the account
 * that started the flow may finalize it — so a consent completed against a
 * different user's flow, or a handle replayed on another device, can never
 * attach a bank connection to the wrong account.
 */
async function handleFinalize(req: VercelRequest, res: VercelResponse): Promise<void> {
  const user = await requireUser(req, res);
  if (!user) return;

  const parsed = finalizeSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid body');
  }
  const { handle } = parsed.data;

  // Single-use, initiator-bound consumption is the shared task-15/17 mechanism.
  const result = await consumePendingGrant('bank_pending_sessions', handle, user.userId, [
    'session_ciphertext',
    'valid_until',
    'bank_name',
    'bank_country',
  ]);
  if (!result.ok) {
    switch (result.reason) {
      case 'db_error':
        console.error('auth/bank: reading pending session failed:', result.detail);
        return sendError(res, 500, 'SUPABASE_ERROR', 'Could not complete bank authorization');
      case 'not_found':
        return sendError(
          res,
          404,
          'INVALID_REQUEST',
          'Unknown or already-used bank authorization — restart the bank connection from the app',
        );
      case 'expired':
        return sendError(
          res,
          400,
          'INVALID_REQUEST',
          'Bank authorization expired before it was finalized — restart the bank connection from the app',
        );
      case 'wrong_initiator':
        return sendError(res, 403, 'INVALID_REQUEST', 'This bank authorization belongs to a different account');
    }
  }
  const { session_ciphertext, valid_until, bank_name, bank_country } = result.payload;

  // Move the ciphertext across as-is — both columns hold AES-256-GCM(session_id)
  // under the same key, so there is nothing to re-encrypt.
  const { error: updateError } = await getSupabase()
    .from('users')
    .update({
      bank_access_token: session_ciphertext,
      bank_refresh_token: null,
      bank_token_expiry: valid_until,
      ...storedBank(bank_name, bank_country),
      updated_at: new Date().toISOString(),
    })
    .eq('id', user.userId)
    .select('id')
    .single();
  if (updateError) {
    // PGRST116 = zero rows matched: the user row was never created (no sign-in).
    if (updateError.code === 'PGRST116') {
      return sendError(
        res,
        500,
        'SUPABASE_ERROR',
        'No user row to attach the bank connection to — sign in via POST /api/auth/session first',
      );
    }
    console.error('auth/bank: storing bank credentials failed:', updateError.message);
    return sendError(res, 500, 'SUPABASE_ERROR', 'Database write failed while storing bank credentials');
  }

  // Whole seconds on the way out (lib/time.ts): the app decodes this field with a
  // transcoder that takes no fractional part, and a `date-time` failure fails the
  // whole response. What was stored stays exactly as Enable Banking sent it —
  // only what the client is handed is normalised, and a value too malformed to
  // parse falls through verbatim rather than being hidden behind an empty string.
  res.status(200).json({ status: 'connected', expiresAt: toWholeSecondISO(valid_until) || valid_until });
}

export interface BankStatus {
  status: 'healthy' | 'expiring' | 'expired';
  expiresAt: string | null;
  renewAvailable: boolean;
}

/**
 * The bank columns finalize writes: the consent's bank, or nulls when it came
 * without one, so a stale bank never sits next to another bank's consent and Renew
 * falls back to the device's pick instead.
 */
export function storedBank(name: unknown, country: unknown): { bank_name: string | null; bank_country: string | null } {
  const bank: Aspsp | null = aspspFrom(name, country);
  return { bank_name: bank?.name ?? null, bank_country: bank?.country ?? null };
}

/**
 * Pure status computation, exported for test/bank.test.ts. A missing consent (never
 * connected, or no expiry stored) reports as expired — from Settings' point of
 * view the fix is the same: (re)connect the bank.
 */
export function computeBankStatus(storedExpiry: string | null, now: number): BankStatus {
  const expiryMs = storedExpiry ? new Date(storedExpiry).getTime() : Number.NaN;
  // Whole seconds on the way out (lib/time.ts) — a stored value with
  // milliseconds, including one Enable Banking echoed back, is still
  // decodable by the app. '' means there was nothing parseable to serve, which
  // is the same answer as no consent at all, and reports below as `expired`.
  const expiresAt = toWholeSecondISO(storedExpiry) || null;
  if (Number.isNaN(expiryMs) || expiryMs <= now) {
    return { status: 'expired', expiresAt, renewAvailable: true };
  }
  if (expiryMs - now <= RENEW_WINDOW_DAYS * MS_PER_DAY) {
    return { status: 'expiring', expiresAt, renewAvailable: true };
  }
  return { status: 'healthy', expiresAt, renewAvailable: false };
}

/**
 * GET /api/auth/bank/status (rewritten to ?action=status) — reports the bank
 * consent's health for the iOS Settings screen.
 */
async function handleStatus(req: VercelRequest, res: VercelResponse): Promise<void> {
  const user = await requireUser(req, res);
  if (!user) return;

  const { data, error } = await getSupabase()
    .from('users')
    .select('bank_access_token, bank_token_expiry, bank_name, bank_country')
    .eq('id', user.userId)
    .maybeSingle();
  if (error) {
    console.error('auth/bank: reading bank status failed:', error.message);
    return sendError(res, 500, 'SUPABASE_ERROR', 'Could not read bank connection status');
  }

  // No stored session counts the same as no expiry: the consent is unusable.
  const expiresAt = data?.bank_access_token ? (data.bank_token_expiry as string | null) : null;
  res.status(200).json({
    ...computeBankStatus(expiresAt, requestNow(req).getTime()),
    bank: aspspFrom(data?.bank_name, data?.bank_country),
  });
}
