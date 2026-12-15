import type { AuthProvider } from './auth';
import { toBalanceRow, toBankRow, type BalanceRow, type BankRow } from './bankrows';
import { decryptToken } from './crypto';
import {
  EnableBankingError,
  type EnableBankingBalance,
  type EnableBankingTransaction,
  fetchAccountBalances,
  fetchAccountHash,
  fetchAccountTransactions,
  getSession,
  type Psu,
} from './enablebanking';
import { ApiError } from './errors';
import { mockBalances, mockTransactions } from './mockbank';
import { getSupabase } from './supabase';

// Fetching a user's bank and storing it through `ingest_bank`. A test profile always
// gets the mock bank and never reaches Enable Banking; everyone else gets their real
// consent.

const FETCH_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

/** The mock bank's single account, standing in for an identification hash. */
export const MOCK_ACCOUNT = 'mock-account';

interface AccountFetch {
  accountId: string;
  transactions: EnableBankingTransaction[];
  balances: EnableBankingBalance[];
}

/** What one fetch stores, and how many bank rows couldn't be read. */
export interface BankSnapshot {
  transactions: BankRow[];
  /** Null when an account's balances were incomplete: the stored ones are then kept. */
  balances: BalanceRow[] | null;
  skipped: number;
}

export function snapshotOf(accounts: readonly AccountFetch[]): BankSnapshot {
  const transactions: BankRow[] = [];
  const balances: BalanceRow[] = [];
  let skipped = 0;
  let balancesComplete = true;
  for (const account of accounts) {
    for (const tx of account.transactions) {
      const row = toBankRow(tx, account.accountId);
      if (row) transactions.push(row);
      else if (tx.status === 'BOOK') skipped++;
    }
    const balance = toBalanceRow(account.balances, account.accountId);
    if (balance) balances.push(balance);
    else balancesComplete = false;
  }
  return { transactions, balances: balancesComplete ? balances : null, skipped };
}

/** The mock bank as of `now`. */
export function mockSnapshot(now: Date): BankSnapshot {
  return snapshotOf([{ accountId: MOCK_ACCOUNT, transactions: mockTransactions(now), balances: mockBalances(now) }]);
}

/**
 * Enable Banking sessions cannot be refreshed: an expired consent always means the
 * user must connect again.
 */
export function assertConsentLive(expiry: string | null | undefined, now: number): void {
  if (!expiry || new Date(expiry).getTime() <= now) {
    throw new ApiError(401, 'BANK_TOKEN_EXPIRED', 'Bank consent has expired — reconnect your bank');
  }
}

/**
 * A failed bank call as the answer: 403/404 mean the session no longer grants access
 * (the consent expired or was revoked at the bank, and sessions cannot be refreshed),
 * 401 means our app credentials were rejected, anything else is the bank being down.
 */
export function bankFailure(err: EnableBankingError): ApiError {
  if (err.status === 403 || err.status === 404) {
    return new ApiError(401, 'BANK_TOKEN_EXPIRED', 'Bank consent has expired or was revoked — reconnect your bank');
  }
  if (err.status === 401) {
    const cause = err.detail ? `: ${err.detail}` : '';
    return new ApiError(500, 'SUPABASE_ERROR',
      `Enable Banking rejected the app credentials (HTTP 401)${cause} — check ENABLE_BANKING_APP_ID and ENABLE_BANKING_PRIVATE_KEY`);
  }
  return new ApiError(502, 'SUPABASE_ERROR',
    `Enable Banking is unavailable — fetching transactions failed (HTTP ${err.status}), please try again`);
}

async function storedConsent(userId: string): Promise<{ token: string | null; expiry: string | null }> {
  const { data, error } = await getSupabase()
    .from('users')
    .select('bank_access_token, bank_token_expiry')
    .eq('id', userId)
    .maybeSingle();
  if (error) {
    throw new ApiError(500, 'SUPABASE_ERROR', 'Could not load stored bank credentials');
  }
  return { token: (data?.bank_access_token as string | null) ?? null, expiry: (data?.bank_token_expiry as string | null) ?? null };
}

async function realSnapshot(userId: string, now: Date, psu: Psu): Promise<BankSnapshot> {
  const consent = await storedConsent(userId);
  if (!consent.token) {
    throw new ApiError(401, 'BANK_TOKEN_EXPIRED', 'No bank connection on file — connect your bank first');
  }
  assertConsentLive(consent.expiry, now.getTime());
  const session = await getSession(decryptToken(consent.token));
  if (session.status !== 'AUTHORIZED') {
    throw new ApiError(401, 'BANK_TOKEN_EXPIRED', 'Bank consent is no longer active — reconnect your bank');
  }
  const dateFrom = new Date(now.getTime() - FETCH_WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10);
  const accounts: AccountFetch[] = [];
  for (const uid of session.accounts) {
    accounts.push({
      accountId: await fetchAccountHash(uid, psu),
      transactions: await fetchAccountTransactions(uid, dateFrom, psu),
      balances: await fetchAccountBalances(uid, psu),
    });
  }
  return snapshotOf(accounts);
}

/**
 * Fetches the user's bank (the mock bank for a test profile, whose consent is checked
 * against the test clock) and stores what is new. Returns how many transactions were
 * new and how many bank rows couldn't be read.
 */
/**
 * The account's currency when every stored balance agrees on one, else null: the
 * default a user's currency takes until they pick one.
 */
export function accountCurrency(balances: BalanceRow[] | null): string | null {
  const currencies = new Set((balances ?? []).map((b) => b.currency));
  return currencies.size === 1 ? [...currencies][0] : null;
}

export async function ingestForUser(
  user: { userId: string; provider: AuthProvider },
  now: Date,
  psu: Psu = {},
): Promise<{ added: number; skipped: number }> {
  let snapshot: BankSnapshot;
  if (user.provider === 'test') {
    assertConsentLive((await storedConsent(user.userId)).expiry, now.getTime());
    snapshot = mockSnapshot(now);
  } else {
    try {
      snapshot = await realSnapshot(user.userId, now, psu);
    } catch (err) {
      throw err instanceof EnableBankingError ? bankFailure(err) : err;
    }
  }
  if (snapshot.skipped > 0) {
    console.warn(`bank ingest: ${snapshot.skipped} booked row(s) could not be read and were left out`);
  }
  const { data, error } = await getSupabase().rpc('ingest_bank', {
    p_user: user.userId,
    p_transactions: snapshot.transactions,
    p_balances: snapshot.balances,
  });
  if (error) {
    throw new ApiError(500, 'SUPABASE_ERROR', 'Could not store bank transactions');
  }
  const currency = accountCurrency(snapshot.balances);
  if (currency) {
    // Only fills an unset currency: one the user picked is never overwritten.
    const { error: currencyError } = await getSupabase()
      .from('users')
      .update({ currency })
      .eq('id', user.userId)
      .is('currency', null);
    if (currencyError) console.error('bank ingest: setting the default currency failed:', currencyError.message);
  }
  return { added: data as number, skipped: snapshot.skipped };
}
