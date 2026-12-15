import type { VercelRequest, VercelResponse } from '@vercel/node';
import { ingestForUser } from '../bankingest';
import { call, camel, requireBudgetUser } from '../budgetdb';
import { psuOf } from '../enablebanking';
import { ApiError, sendError, sendFailure } from '../errors';
import { requestNow } from '../testworld';

/**
 * GET — fetches the bank (the mock bank for a test profile), stores what is new and
 * answers with the queue: unfiled transactions, newest first, each with the month it
 * defaults to. When the bank can't be reached or the consent has lapsed, the stored
 * queue still comes back, with `refreshError` saying why, so filing never waits on
 * the bank.
 */
export async function queueRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireBudgetUser(req, res);
    if (!user) return;
    if (req.method !== 'GET') return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    let refreshError: { code: string; message: string } | null = null;
    try {
      await ingestForUser(user, requestNow(req), psuOf(req));
    } catch (err) {
      if (!(err instanceof ApiError) || (err.code !== 'BANK_TOKEN_EXPIRED' && err.status !== 502)) throw err;
      refreshError = { code: err.code, message: err.message };
    }
    const rows = await call<Record<string, unknown>[]>('queue_transactions', { p_user: user.userId });
    res.status(200).json({ transactions: rows.map(camel), refreshError });
  } catch (err) {
    sendFailure(res, err, 'queue', 'Could not load the queue');
  }
}
