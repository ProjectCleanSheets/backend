import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { requireUser } from '../auth';
import { call, camel, danishMonth, moneySchema, monthSchema, parse } from '../budgetdb';
import { ApiError, sendError, sendFailure } from '../errors';
import { requestNow } from '../testworld';

// Months: their money, starting the next one (which closes the last and copies its
// budgets as unconfirmed), and the first month's opening amount.

const startSchema = z.object({ month: monthSchema, opening: moneySchema.optional() });
const openingSchema = z.object({ opening: moneySchema });

async function overview(userId: string) {
  const [months, inQueue, stillReserved] = await Promise.all([
    call<Record<string, unknown>[]>('month_summaries', { p_user: userId }),
    call<number>('unfiled_count', { p_user: userId }),
    call<number>('still_reserved', { p_user: userId }),
  ]);
  return { months: months.map(camel), inQueue, stillReserved };
}

/**
 * GET — every month with its totals, newest last; how many transactions wait in the
 * queue; and how much the bank still has reserved.
 * POST {month, opening?} — starts a month (the first one takes the opening amount).
 * PATCH {opening} — changes the first month's opening amount.
 * Each answers with the GET body.
 */
export async function monthsRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    if (req.method === 'POST') {
      const body = parse(startSchema, req.body);
      if (body.month > danishMonth(requestNow(req))) {
        throw new ApiError(400, 'INVALID_REQUEST', "That month hasn't begun yet");
      }
      await call('start_month', { p_user: user.userId, p_month: body.month, p_opening: body.opening ?? null });
    } else if (req.method === 'PATCH') {
      const body = parse(openingSchema, req.body);
      await call('set_opening', { p_user: user.userId, p_amount: body.opening });
    } else if (req.method !== 'GET') {
      return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    }
    res.status(200).json(await overview(user.userId));
  } catch (err) {
    sendFailure(res, err, 'months', 'Could not load the months');
  }
}
