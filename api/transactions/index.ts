import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireUser } from '../../lib/auth';
import { ISO_DATE_LENGTH, MS_PER_DAY } from '../../lib/constants';
import { decryptToken } from '../../lib/crypto';
import {
  type EnableBankingTransaction,
  EnableBankingError,
  fetchAccountTransactions,
  getSession,
  type Psu,
} from '../../lib/enablebanking';
import { ApiError, sendError, sendFailure } from '../../lib/errors';
import { buildLogMatcher, LOG_RANGE, LOG_TAB, parseLogRows } from '../../lib/logtab';
import { getSheetsForUser, listTabs, readRange } from '../../lib/sheets';
import { getSupabase } from '../../lib/supabase';
import { mockTransactions } from '../../lib/mockbank';
import { requestNow } from '../../lib/testworld';

// How far back the queue looks. PSD2 banks serve at least 90 days without
// re-authentication; 30 days comfortably covers "transactions since I last
// opened the app" for the MVP.
const FETCH_WINDOW_DAYS = 30;

interface QueueTransaction {
  id: string;
  merchant: string;
  amount: number; // always positive — direction carries the sign
  currency: string;
  date: string;
  direction: 'debit' | 'credit';
  // "pending" = reserved at the bank, not yet settled, for banks that publish
  // reservations (Danske publishes none). The amount and, rarely, the id can
  // still change when it books.
  status: 'booked' | 'pending';
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    if (req.method !== 'GET') {
      return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    }
    const user = await requireUser(req, res);
    if (!user) return;

    if (user.provider === 'test') {
      // Test profiles read the mock bank and have no sheet, so nothing is filed yet.
      // Their mock consent lapses on the test clock, the same way a real one does.
      const now = requestNow(req);
      assertConsentLive(await storedConsentExpiry(user.userId), now.getTime());
      return void res.status(200).json(mockQueue(now));
    }
    res.status(200).json(await fetchUncategorized(user.userId, psuOf(req)));
  } catch (err) {
    if (err instanceof EnableBankingError) {
      return sendEnableBankingError(res, err);
    }
    sendFailure(res, err, 'transactions', 'Could not fetch transactions');
  }
}

/**
 * The caller's IP (first hop of x-forwarded-for, which Vercel sets) and user
 * agent: this fetch is a person refreshing, not a background job. Never logged.
 */
export function psuOf(req: Pick<VercelRequest, 'headers'>): Psu {
  const header = (name: string) => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  return { ipAddress: header('x-forwarded-for')?.split(',')[0]?.trim(), userAgent: header('user-agent') };
}

// Enable Banking failure mapping for the read path: 401 means our app JWT was
// rejected (credential config), 403/404 mean the session no longer grants
// access — the consent expired or was revoked at the bank, so the user must
// reconnect. Sessions cannot be refreshed (see lib/enablebanking.ts).
function sendEnableBankingError(res: VercelResponse, err: EnableBankingError): void {
  const cause = err.detail ? `: ${err.detail}` : '';
  if (err.status === 403 || err.status === 404) {
    return sendError(
      res,
      401,
      'BANK_TOKEN_EXPIRED',
      'Bank consent has expired or was revoked — reconnect your bank',
    );
  }
  if (err.status === 401) {
    return sendError(
      res,
      500,
      'SUPABASE_ERROR',
      `Enable Banking rejected the app credentials (HTTP 401)${cause} — check ENABLE_BANKING_APP_ID and ENABLE_BANKING_PRIVATE_KEY`,
    );
  }
  sendError(
    res,
    502,
    'SUPABASE_ERROR',
    `Enable Banking is unavailable — fetching transactions failed (HTTP ${err.status}), please try again`,
  );
}

async function fetchUncategorized(
  userId: string,
  psu: Psu,
): Promise<{ transactions: QueueTransaction[]; logTabMissing: boolean }> {
  const { data, error } = await getSupabase()
    .from('users')
    .select('sheet_id, bank_access_token, bank_token_expiry')
    .eq('id', userId)
    .maybeSingle();
  if (error) {
    throw new ApiError(500, 'SUPABASE_ERROR', 'Could not load stored bank credentials');
  }
  if (!data?.bank_access_token) {
    throw new ApiError(
      401,
      'BANK_TOKEN_EXPIRED',
      'No bank connection on file — connect your bank first',
    );
  }
  assertConsentLive(data.bank_token_expiry as string | null, Date.now());
  if (!data.sheet_id) {
    throw new ApiError(
      404,
      'SHEET_NOT_FOUND',
      'No sheet configured — save your sheet via POST /api/user/config first',
    );
  }

  const session = await getSession(decryptToken(data.bank_access_token));
  if (session.status !== 'AUTHORIZED') {
    throw new ApiError(
      401,
      'BANK_TOKEN_EXPIRED',
      'Bank consent is no longer active — reconnect your bank',
    );
  }

  const dateFrom = new Date(Date.now() - FETCH_WINDOW_DAYS * MS_PER_DAY)
    .toISOString()
    .slice(0, ISO_DATE_LENGTH);
  const fetched: EnableBankingTransaction[] = [];
  for (const accountUid of session.accounts) {
    fetched.push(...(await fetchAccountTransactions(accountUid, dateFrom, psu)));
  }

  const { alreadySaved, logTabMissing } = await readLogMatcher(userId, data.sheet_id);

  const transactions = fetched
    .map(toQueueTransaction)
    .filter((tx): tx is QueueTransaction => tx !== null && !alreadySaved(tx))
    .sort((a, b) => b.date.localeCompare(a.date));

  return { transactions, logTabMissing };
}

/** The queue a test profile sees: the mock bank's transactions, mapped as real ones are. */
/**
 * Enable Banking sessions cannot be refreshed: an expired consent always means
 * the user must re-run the connect flow. Exported for tests.
 */
export function assertConsentLive(expiry: string | null | undefined, now: number): void {
  if (!expiry || new Date(expiry).getTime() <= now) {
    throw new ApiError(401, 'BANK_TOKEN_EXPIRED', 'Bank consent has expired — reconnect your bank');
  }
}

async function storedConsentExpiry(userId: string): Promise<string | null> {
  const { data, error } = await getSupabase()
    .from('users')
    .select('bank_token_expiry')
    .eq('id', userId)
    .maybeSingle();
  if (error) {
    throw new ApiError(500, 'SUPABASE_ERROR', 'Could not load stored bank credentials');
  }
  return (data?.bank_token_expiry as string | null) ?? null;
}

export function mockQueue(now: Date): { transactions: QueueTransaction[]; logTabMissing: boolean } {
  const transactions = mockTransactions(now)
    .map(toQueueTransaction)
    .filter((tx): tx is QueueTransaction => tx !== null)
    .sort((a, b) => b.date.localeCompare(a.date));
  return { transactions, logTabMissing: false };
}

// Builds the already-saved matcher from the sheet's _log tab (the composite-key
// rules live in lib/logtab.ts, shared with the save endpoint).
// A missing _log tab is not an error: nothing has been saved yet (or the user
// deleted it) — return logTabMissing so the app can warn. The sheet is opened
// with the caller's own stored Google consent, so ownership is enforced by
// access.
async function readLogMatcher(
  userId: string,
  sheetId: string,
): Promise<{
  alreadySaved: (tx: { id: string; amount: number; date: string }) => boolean;
  logTabMissing: boolean;
}> {
  const sheets = await getSheetsForUser(userId);
  const tabs = await listTabs(sheets, sheetId);
  if (!tabs.includes(LOG_TAB)) {
    return { alreadySaved: () => false, logTabMissing: true };
  }

  const entries = parseLogRows(await readRange(sheets, sheetId, LOG_TAB, LOG_RANGE));
  return { alreadySaved: buildLogMatcher(entries), logTabMissing: false };
}

/**
 * Maps an Enable Banking transaction to the queue shape, or null for entries
 * the queue cannot use. Booked (BOOK) and pending (PDNG) both appear, so a
 * reservation shows up while the user still remembers it, for banks that
 * publish them (product decision; the rare id change on settlement is accepted). Cancelled/rejected/informational entries and entries without a
 * bank-assigned id (nothing to dedup or save against) are dropped.
 * Exported for test/bank.test.ts; Vercel routes only the default export.
 */
export function toQueueTransaction(tx: EnableBankingTransaction): QueueTransaction | null {
  if (tx.status !== 'BOOK' && tx.status !== 'PDNG') {
    return null;
  }
  const id = tx.entry_reference || tx.transaction_id;
  if (!id) {
    return null;
  }
  const amount = Number(tx.transaction_amount?.amount);
  if (!Number.isFinite(amount)) {
    return null;
  }

  const direction = tx.credit_debit_indicator === 'CRDT' ? 'credit' : 'debit';
  // The counterparty is the merchant: money flows to the creditor on a debit,
  // from the debtor on a credit.
  const counterparty = direction === 'debit' ? tx.creditor?.name : tx.debtor?.name;
  const remittance = tx.remittance_information?.find(
    (line): line is string => typeof line === 'string' && line.trim() !== '',
  );

  return {
    id,
    merchant: counterparty?.trim() || remittance?.trim() || 'Unknown',
    amount: Math.abs(amount),
    currency: tx.transaction_amount?.currency ?? '',
    date: tx.booking_date ?? tx.transaction_date ?? tx.value_date ?? '',
    direction,
    status: tx.status === 'BOOK' ? 'booked' : 'pending',
  };
}
