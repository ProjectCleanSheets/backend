import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { requireUser } from '../auth';
import { apiErrorFor, call, idSchema, moneySchema, monthId, monthSchema, parse } from '../budgetdb';
import { sendError, sendFailure } from '../errors';
import { getSupabase } from '../supabase';

// One month's budgets: set an amount (which confirms it) or confirm a copied one as is.

const monthQuery = z.object({ month: monthSchema });
const changeSchema = z.object({ month: monthSchema, categoryId: idSchema, amount: moneySchema.optional() });

async function list(userId: string, month: string) {
  const id = await monthId(userId, month);
  const { data, error } = await getSupabase()
    .from('month_budgets')
    .select('category_id, amount, confirmed')
    .eq('user_id', userId)
    .eq('month_id', id);
  if (error) throw apiErrorFor(error);
  return {
    month,
    budgets: (data ?? []).map((b) => ({ categoryId: b.category_id, amount: Number(b.amount), confirmed: b.confirmed })),
  };
}

/**
 * GET ?month= — the month's budgets, one per category that has one.
 * PATCH {month, categoryId, amount?} — sets the amount and confirms it; without an
 * amount, confirms the copied one as it is. Answers with the GET body.
 */
export async function budgetsRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    if (req.method === 'GET') {
      const { month } = parse(monthQuery, req.query);
      return void res.status(200).json(await list(user.userId, month));
    }
    if (req.method !== 'PATCH') return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    const body = parse(changeSchema, req.body);
    const p_month = await monthId(user.userId, body.month);
    if (body.amount === undefined) {
      await call('confirm_budget', { p_user: user.userId, p_month, p_category: body.categoryId });
    } else {
      await call('set_budget', { p_user: user.userId, p_month, p_category: body.categoryId, p_amount: body.amount });
    }
    res.status(200).json(await list(user.userId, body.month));
  } catch (err) {
    sendFailure(res, err, 'budgets', 'Could not load the budgets');
  }
}
