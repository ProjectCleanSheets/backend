import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { ingestForUser } from '../bankingest';
import { apiErrorFor, call, camel, moneySchema, monthSchema, parse, requireBudgetUser } from '../budgetdb';
import { psuOf } from '../enablebanking';
import { latestStartable, nextMonth } from '../danishmonth';
import { ApiError, sendError, sendFailure } from '../errors';
import { getSupabase } from '../supabase';
import { requestNow } from '../testworld';

// Months: their money, starting the next one (which closes the last and copies its
// budgets as unconfirmed), and the first month's opening amount.

const startSchema = z.object({ month: monthSchema, opening: moneySchema.optional() });
const openingSchema = z.object({ opening: moneySchema });

/**
 * Fetches the bank once when it has never been fetched for this user, so "still
 * reserved" (and the queue count) are there before the Queue has loaded. Best
 * effort: a failed fetch leaves them as they are. After the first fetch, the Queue's
 * own fetches keep them current.
 */
export async function firstFetchIfNeeded(hasFetched: () => Promise<boolean>, fetch: () => Promise<unknown>): Promise<void> {
  if (await hasFetched()) return;
  try {
    await fetch();
  } catch (err) {
    console.error('months: first bank fetch failed:', err instanceof Error ? err.message : 'unknown error');
  }
}

async function hasBalances(userId: string): Promise<boolean> {
  const { count, error } = await getSupabase()
    .from('bank_balances').select('id', { count: 'exact', head: true }).eq('user_id', userId);
  if (error) throw apiErrorFor(error);
  return (count ?? 0) > 0;
}

async function overview(userId: string, now: Date) {
  const [months, inQueue, stillReserved] = await Promise.all([
    call<Record<string, unknown>[]>('month_summaries', { p_user: userId }),
    call<number>('unfiled_count', { p_user: userId }),
    call<number>('still_reserved', { p_user: userId }),
  ]);
  const latest = months.at(-1)?.month as string | undefined;
  const next = latest ? nextMonth(latest) : null;
  return {
    months: months.map(camel),
    nextMonth: next,
    canStartNext: next !== null && next <= latestStartable(now),
    unfiled: inQueue,
    stillReserved,
  };
}

/**
 * GET — every month with its totals, oldest first; the month to start next; how many
 * transactions wait in the queue and how much the bank still has reserved, both as of
 * the last bank fetch (fetched here once if the bank never has been).
 * POST {month, opening?} — starts a month (the first one takes the opening amount).
 * PATCH {opening} — changes the first month's opening amount.
 * Each answers with the GET body.
 */
export async function monthsRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireBudgetUser(req, res);
    if (!user) return;
    if (req.method === 'POST') {
      const body = parse(startSchema, req.body);
      if (body.month > latestStartable(requestNow(req))) {
        throw new ApiError(400, 'INVALID_REQUEST', "That month can't be started yet");
      }
      await call('start_month', { p_user: user.userId, p_month: body.month, p_opening: body.opening ?? null });
    } else if (req.method === 'PATCH') {
      const body = parse(openingSchema, req.body);
      await call('set_opening', { p_user: user.userId, p_amount: body.opening });
    } else if (req.method !== 'GET') {
      return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    } else {
      await firstFetchIfNeeded(() => hasBalances(user.userId), () => ingestForUser(user, requestNow(req), psuOf(req)));
    }
    res.status(200).json(await overview(user.userId, requestNow(req)));
  } catch (err) {
    sendFailure(res, err, 'months', 'Could not load the months');
  }
}
