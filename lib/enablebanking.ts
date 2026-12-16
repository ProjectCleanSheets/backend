import { createSign } from 'node:crypto';
import { MS_PER_DAY, PRODUCTION_ORIGIN } from './constants';
import { toWholeSecondISO } from './time';

// Enable Banking serves sandbox and production from the same base URL; the
// environment is a property of the registered application (app ID + key pair).
const API_BASE = 'https://api.enablebanking.com';

// Must be registered in the Enable Banking control panel (see CLAUDE.md).
// vercel.json rewrites /auth/bank/callback → /api/auth/bank?action=callback
// Locally, ENABLE_BANKING_REDIRECT_URI points at localhost so the flow round-trips in dev.
const REDIRECT_URI =
  process.env.ENABLE_BANKING_REDIRECT_URI ?? `${PRODUCTION_ORIGIN}/auth/bank/callback`;

// PSD2 consent window requested from the bank. Banks cap this server-side
// (180 days max under the SCA RTS); 90 days is broadly accepted.
// ENABLE_BANKING_CONSENT_DAYS overrides it in dev only (fractional days
// allowed, so 0.01 ≈ 15 min) to test consent expiry end-to-end — production
// must not set it. Values outside (0, 180] fall back to the default.
const DEFAULT_CONSENT_VALIDITY_DAYS = 90;
// Regulatory ceiling under the SCA RTS — banks reject longer consent windows.
const MAX_CONSENT_VALIDITY_DAYS = 180;

function consentValidityDays(): number {
  const raw = process.env.ENABLE_BANKING_CONSENT_DAYS;
  if (!raw) {
    return DEFAULT_CONSENT_VALIDITY_DAYS;
  }
  const days = Number(raw);
  if (!Number.isFinite(days) || days <= 0 || days > MAX_CONSENT_VALIDITY_DAYS) {
    return DEFAULT_CONSENT_VALIDITY_DAYS;
  }
  return days;
}

const JWT_TTL_SECONDS = 3600;

// Enough to identify the failing step in an error message without ever
// relaying a full upstream response body.
const ERROR_DETAIL_MAX_CHARS = 200;

export interface Aspsp {
  name: string;
  country: string;
}

// Enable Banking does not issue refresh tokens: POST /sessions returns a
// session_id that stays valid until access.valid_until, and an expired session
// cannot be refreshed — the user must re-run the consent flow. Callers detect
// expiry via bank_token_expiry and respond with BANK_TOKEN_EXPIRED.
export interface ConnectedBank {
  name: string;
  country: string;
}

export interface BankSession {
  sessionId: string;
  validUntil: string;
  bank: ConnectedBank | null;
}

// Thrown for non-2xx Enable Banking responses. Carries status, path, and a
// short extracted reason — never the raw body, so logging it cannot leak
// tokens or keys.
export class EnableBankingError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly detail?: string,
  ) {
    super(`Enable Banking ${path} returned ${status}${detail ? ` — ${detail}` : ''}`);
    this.name = 'EnableBankingError';
  }
}

// Pulls a short human-readable reason out of an Enable Banking error body:
// either a top-level `message` string or FastAPI-style `detail` validation
// errors. Truncated; the raw body is never propagated.
async function errorDetail(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null) {
      return undefined;
    }
    const { message, detail } = body as { message?: unknown; detail?: unknown };
    if (typeof message === 'string') {
      return message.slice(0, ERROR_DETAIL_MAX_CHARS);
    }
    if (typeof detail === 'string') {
      return detail.slice(0, ERROR_DETAIL_MAX_CHARS);
    }
    if (Array.isArray(detail)) {
      const reasons = detail
        .map((item) =>
          item && typeof item === 'object' && typeof (item as { msg?: unknown }).msg === 'string'
            ? (item as { msg: string }).msg
            : null,
        )
        .filter((reason): reason is string => reason !== null);
      if (reasons.length > 0) {
        return reasons.join('; ').slice(0, ERROR_DETAIL_MAX_CHARS);
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * The sandbox app can only talk to the Mock ASPSP, so ENABLE_BANKING_ENV alone
 * decides the default bank. Production has no default — the caller must name
 * the user's bank. Query params can override the sandbox default too.
 */
export function defaultAspsp(): Aspsp | null {
  return process.env.ENABLE_BANKING_ENV === 'sandbox'
    ? { name: 'Mock ASPSP', country: 'FI' }
    : null;
}

function loadPrivateKey(): string {
  const pem = process.env.ENABLE_BANKING_PRIVATE_KEY;
  if (!pem) {
    throw new Error('ENABLE_BANKING_PRIVATE_KEY is not set');
  }
  // Env vars pasted as a single line often carry literal \n instead of newlines.
  return pem.replace(/\\n/g, '\n');
}

// Every API call is authenticated with a short-lived RS256 JWT signed by the
// application's private key; kid identifies the application.
function signApiJwt(): string {
  const appId = process.env.ENABLE_BANKING_APP_ID;
  if (!appId) {
    throw new Error('ENABLE_BANKING_APP_ID is not set');
  }
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: appId })).toString(
    'base64url',
  );
  const payload = Buffer.from(
    JSON.stringify({
      iss: 'enablebanking.com',
      aud: 'api.enablebanking.com',
      iat: now,
      exp: now + JWT_TTL_SECONDS,
    }),
  ).toString('base64url');
  const signature = createSign('RSA-SHA256')
    .update(`${header}.${payload}`)
    .sign(loadPrivateKey(), 'base64url');
  return `${header}.${payload}.${signature}`;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${signApiJwt()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new EnableBankingError(response.status, path, await errorDetail(response));
  }
  return (await response.json()) as T;
}

async function del(path: string): Promise<void> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${signApiJwt()}` },
  });
  if (!response.ok) {
    throw new EnableBankingError(response.status, path, await errorDetail(response));
  }
}

async function get<T>(path: string, params?: Record<string, string>, extraHeaders: Record<string, string> = {}): Promise<T> {
  const url = new URL(`${API_BASE}${path}`);
  for (const [key, value] of Object.entries(params ?? {})) {
    url.searchParams.set(key, value);
  }
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${signApiJwt()}`, ...extraHeaders },
  });
  if (!response.ok) {
    throw new EnableBankingError(response.status, path, await errorDetail(response));
  }
  return (await response.json()) as T;
}

/**
 * Starts a consent flow at the given bank and returns the URL the user must
 * open to authorize (MitID for Danish banks, instant approval at Mock ASPSP).
 * `state` is echoed back on the callback redirect for CSRF validation.
 */
export async function startAuthSession(state: string, aspsp: Aspsp, maxDays: number | null = null): Promise<string> {
  const validUntil = new Date(Date.now() + consentDays(maxDays) * MS_PER_DAY);
  const data = await post<{ url: string }>('/auth', {
    // Whole seconds, because `exchangeCode` stores whatever Enable Banking
    // echoes back and the app cannot decode a fractional `date-time` (see
    // lib/time.ts). `Date.now()` carries milliseconds ~999 times in 1000, so
    // requesting a truncated instant makes a verbatim echo harmless instead of
    // relying on Enable Banking to round it for us.
    access: {
      valid_until: toWholeSecondISO(validUntil),
      // The queue reads 30 days, so never send the user through the extra
      // consent some banks require for history older than 90 days.
      transactions_extended_history: false,
    },
    aspsp,
    redirect_url: REDIRECT_URI,
    state,
    psu_type: 'personal',
  });
  return data.url;
}

/** The consent asked for: ours, or less when the bank grants no longer (it refuses more). */
export function consentDays(bankMaxDays: number | null): number {
  const ours = consentValidityDays();
  if (bankMaxDays === null || bankMaxDays >= ours) return ours;
  // A little under the bank's limit, so a clock a few minutes ahead of the bank's
  // can't push the request over it.
  return bankMaxDays - CAP_MARGIN_DAYS;
}

const CAP_MARGIN_DAYS = 10 / (24 * 60);

/** A bank the user can pick, as Enable Banking lists it for one country. */
export interface BankChoice {
  name: string;
  country: string;
  logo: string | null;
  /** The longest consent this bank grants, in days; null when it names none. */
  maxConsentDays: number | null;
}

/** The banks a person can connect in one country (GET /aspsps), by name. */
export async function listBanks(country: string): Promise<BankChoice[]> {
  const data = await get<{ aspsps?: unknown }>('/aspsps', { country, psu_type: 'personal' });
  return bankChoices(data.aspsps);
}

/** Enable Banking's bank list as choices: unreadable entries dropped, by name (Danish order puts Æ, Ø, Å last). */
export function bankChoices(aspsps: unknown): BankChoice[] {
  if (!Array.isArray(aspsps)) return [];
  return (aspsps as { name?: unknown; country?: unknown; logo?: unknown; maximum_consent_validity?: unknown }[])
    .filter((a): a is { name: string; country: string; logo?: unknown; maximum_consent_validity?: unknown } =>
      typeof a.name === 'string' && typeof a.country === 'string')
    .map((a) => ({
      name: a.name,
      country: a.country,
      logo: typeof a.logo === 'string' ? a.logo : null,
      // Enable Banking states it in seconds.
      maxConsentDays: typeof a.maximum_consent_validity === 'number' && a.maximum_consent_validity > 0
        ? a.maximum_consent_validity / 86_400
        : null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'da'));
}

/** Exchanges the callback auth code for a session (see BankSession on refresh). */
export async function exchangeCode(code: string): Promise<BankSession> {
  return bankSession(await post<SessionResponse>('/sessions', { code }));
}

interface SessionResponse {
  session_id: string;
  access: { valid_until: string };
  aspsp?: { name?: unknown; country?: unknown } | null;
}

/** The session, and the bank it is with when the answer names one. */
export function bankSession(data: SessionResponse): BankSession {
  const name = data.aspsp?.name;
  const country = data.aspsp?.country;
  return {
    sessionId: data.session_id,
    validUntil: data.access.valid_until,
    bank: typeof name === 'string' && typeof country === 'string' && name && country ? { name, country } : null,
  };
}

// Session state per GET /sessions/{id}. Anything other than AUTHORIZED
// (expired, closed, revoked at the bank) means the consent is unusable.
export interface SessionDetails {
  status: string;
  accounts: string[];
}

/**
 * Revokes a bank session (DELETE /sessions/{id}). Used best-effort on account
 * deletion to close the consent at Enable Banking rather than let it
 * lapse at valid_until. There is no refresh token to revoke — the session_id is
 * the only credential — so removing the session is the whole revocation. Throws
 * EnableBankingError on a non-2xx (e.g. an already-expired/unknown session),
 * which the caller logs and ignores.
 */
export async function deleteSession(sessionId: string): Promise<void> {
  await del(`/sessions/${encodeURIComponent(sessionId)}`);
}

/** Fetches the session's status and the account uids it grants access to. */
export async function getSession(sessionId: string): Promise<SessionDetails> {
  const data = await get<{ status: string; accounts: string[] }>(
    `/sessions/${encodeURIComponent(sessionId)}`,
  );
  return { status: data.status, accounts: data.accounts ?? [] };
}

// The transaction fields the backend consumes — the API returns more, but
// nothing else is needed and unknown fields are ignored by JSON parsing.
export interface EnableBankingTransaction {
  entry_reference?: string | null;
  transaction_id?: string | null;
  transaction_amount?: { currency?: string | null; amount?: string | null } | null;
  creditor?: { name?: string | null } | null;
  debtor?: { name?: string | null } | null;
  credit_debit_indicator?: string | null; // "DBIT" | "CRDT"
  status?: string | null; // "BOOK" | "PDNG" | ...
  booking_date?: string | null;
  transaction_date?: string | null;
  value_date?: string | null;
  remittance_information?: (string | null)[] | null;
  /** The account balance once this row is booked, as Danske sends it. */
  balance_after_transaction?: { currency?: string | null; amount?: string | null } | null;
}

/** One account balance. Danske sends ITBD (booked) and ITAV (available). */
export interface EnableBankingBalance {
  name?: string | null;
  balance_amount?: { currency?: string | null; amount?: string | null } | null;
  balance_type?: string | null; // "ITBD" | "ITAV" | ...
  reference_date?: string | null;
}

// Guards against a runaway continuation_key loop; a personal account's
// 30-day window fits comfortably in far fewer pages.
const MAX_TRANSACTION_PAGES = 10;

/** The person behind a fetch they started (a refresh), as PSD2 lets a bank tell it apart. */
export interface Psu {
  ipAddress?: string;
  userAgent?: string;
}

/**
 * The caller's IP (first hop of x-forwarded-for, which Vercel sets) and user
 * agent: this fetch is a person refreshing, not a background job. Never logged.
 */
export function psuOf(req: { headers: Record<string, string | string[] | undefined> }): Psu {
  const header = (name: string) => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  return { ipAddress: header('x-forwarded-for')?.split(',')[0]?.trim(), userAgent: header('user-agent') };
}

/**
 * PSU headers for a user-initiated fetch. A bank counts a fetch without them
 * against PSD2's limit of 4 unattended accesses a day; a value we don't have is
 * left out rather than sent empty.
 */
export function psuHeaders(psu: Psu): Record<string, string> {
  const headers: Record<string, string> = {};
  if (psu.ipAddress?.trim()) headers['Psu-Ip-Address'] = psu.ipAddress.trim();
  if (psu.userAgent?.trim()) headers['Psu-User-Agent'] = psu.userAgent.trim();
  return headers;
}

/**
 * Fetches all transactions for one account from `dateFrom` (YYYY-MM-DD, UTC)
 * to today, following continuation_key pagination.
 */
export async function fetchAccountTransactions(
  accountUid: string,
  dateFrom: string,
  psu: Psu = {},
): Promise<EnableBankingTransaction[]> {
  const path = `/accounts/${encodeURIComponent(accountUid)}/transactions`;
  const transactions: EnableBankingTransaction[] = [];
  let continuationKey: string | undefined;
  for (let page = 0; page < MAX_TRANSACTION_PAGES; page++) {
    const data = await get<{ transactions?: EnableBankingTransaction[]; continuation_key?: string | null }>(
      path,
      { date_from: dateFrom, ...(continuationKey ? { continuation_key: continuationKey } : {}) },
      psuHeaders(psu),
    );
    transactions.push(...(data.transactions ?? []));
    if (!data.continuation_key) {
      break;
    }
    continuationKey = data.continuation_key;
  }
  return transactions;
}

/**
 * The account's identification hash: the bank's id for the account, which stays the
 * same across consents (the account uid changes with each new consent).
 */
export async function fetchAccountHash(accountUid: string, psu: Psu = {}): Promise<string> {
  const data = await get<{ identification_hash?: string | null }>(
    `/accounts/${encodeURIComponent(accountUid)}/details`, undefined, psuHeaders(psu));
  if (!data.identification_hash) {
    throw new EnableBankingError(502, '/accounts/{uid}/details', 'no identification_hash');
  }
  return data.identification_hash;
}

/** The account's balances as the bank sends them (Danske: ITBD and ITAV). */
export async function fetchAccountBalances(accountUid: string, psu: Psu = {}): Promise<EnableBankingBalance[]> {
  const data = await get<{ balances?: EnableBankingBalance[] }>(
    `/accounts/${encodeURIComponent(accountUid)}/balances`, undefined, psuHeaders(psu));
  return data.balances ?? [];
}
