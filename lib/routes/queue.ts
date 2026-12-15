import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireUser } from '../auth';
import { ingestForUser } from '../bankingest';
import { call, camel } from '../budgetdb';
import { psuOf } from '../enablebanking';
import { sendError, sendFailure } from '../errors';
import { requestNow } from '../testworld';

/**
 * GET — fetches the bank (the mock bank for a test profile), stores what is new and
 * answers with the queue: unfiled transactions, newest first, each with the month it
 * defaults to.
 */
export async function queueRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    if (req.method !== 'GET') return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    await ingestForUser(user, requestNow(req), psuOf(req));
    const rows = await call<Record<string, unknown>[]>('queue_transactions', { p_user: user.userId });
    res.status(200).json({ transactions: rows.map(camel) });
  } catch (err) {
    sendFailure(res, err, 'queue', 'Could not load the queue');
  }
}
