import type { VercelRequest, VercelResponse } from '@vercel/node';
import { ingestForUser } from '../bankingest';
import { z } from 'zod';
import { call, camel, idSchema, parse, requireBudgetUser } from '../budgetdb';
import { psuOf } from '../enablebanking';
import { ApiError, sendError, sendFailure } from '../errors';
import { requestNow } from '../testworld';

/**
 * GET — fetches the bank (the mock bank for a test profile), stores what is new and
 * answers with the queue: unfiled transactions, newest first, each with the month it
 * defaults to. When the bank can't be reached or the consent has lapsed, the stored
 * queue still comes back, with `refreshError` saying why, so filing never waits on
 * the bank. Skipped transactions are included, marked `skipped`.
 */
export function queueRefreshError(err: unknown): { code: 'BANK_TOKEN_EXPIRED' | 'SUPABASE_ERROR'; message: string } {
  if (err instanceof ApiError && err.code === 'BANK_TOKEN_EXPIRED') return { code: err.code, message: err.message };
  console.error('queue: bank fetch failed:', err instanceof Error ? err.message : 'unknown error');
  return { code: 'SUPABASE_ERROR', message: "Couldn't reach the bank — showing what was fetched before" };
}

const skipSchema = z.object({ transactionIds: z.array(idSchema).min(1).max(500), skipped: z.boolean() });

/**
 * POST {transactionIds, skipped} — skips the caller's unfiled transactions (or puts them
 * back). A skipped transaction stays in the queue's list, marked `skipped`, but leaves
 * every count. Answers `{ changed }`.
 */
async function skip(userId: string, req: VercelRequest, res: VercelResponse): Promise<void> {
  const body = parse(skipSchema, req.body);
  const changed = await call<number>('skip_transactions', {
    p_user: userId, p_ids: body.transactionIds, p_skipped: body.skipped,
  });
  res.status(200).json({ changed });
}

export async function queueRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireBudgetUser(req, res);
    if (!user) return;
    if (req.method === 'POST') return await skip(user.userId, req, res);
    if (req.method !== 'GET') return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    let refreshError: { code: string; message: string } | null = null;
    try {
      await ingestForUser(user, requestNow(req), psuOf(req));
    } catch (err) {
      // Any failed fetch (a lapsed consent, the bank down or timing out, a rejected
      // credential) still answers with what is stored.
      refreshError = queueRefreshError(err);
    }
    const rows = await call<Record<string, unknown>[]>('queue_transactions', { p_user: user.userId });
    res.status(200).json({ transactions: rows.map(camel), refreshError });
  } catch (err) {
    sendFailure(res, err, 'queue', 'Could not load the queue');
  }
}
