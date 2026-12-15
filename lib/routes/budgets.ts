import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { apiErrorFor, call, idSchema, moneySchema, monthId, monthSchema, parse, requireBudgetUser } from '../budgetdb';
import { sendError, sendFailure } from '../errors';
import { getSupabase } from '../supabase';

// One month's budgets and what was spent per category: set an amount (which confirms
// it) or confirm a copied one as is.

const monthQuery = z.object({ month: monthSchema });
const changeSchema = z.object({ month: monthSchema, categoryId: idSchema, amount: moneySchema.optional() });

async function list(userId: string, month: string) {
  const id = await monthId(userId, month);
  const [budgets, filings] = await Promise.all([
    getSupabase().from('month_budgets').select('category_id, amount, confirmed').eq('user_id', userId).eq('month_id', id),
    getSupabase().from('filings').select('category_id, amount').eq('user_id', userId).eq('month_id', id),
  ]);
  if (budgets.error) throw apiErrorFor(budgets.error);
  if (filings.error) throw apiErrorFor(filings.error);
  return { month, categories: perCategory(budgets.data ?? [], filings.data ?? []) };
}

interface BudgetRow { category_id: string; amount: number | string; confirmed: boolean }
interface FilingRow { category_id: string; amount: number | string }

/**
 * One row per category with a budget or a filing this month. Spent is money out as a
 * positive number (refunds lower it); for Income it is money in, as a negative.
 */
export function perCategory(budgets: readonly BudgetRow[], filings: readonly FilingRow[]) {
  const cents = new Map<string, number>();
  for (const f of filings) cents.set(f.category_id, (cents.get(f.category_id) ?? 0) - Math.round(Number(f.amount) * 100));
  const ids = new Set([...budgets.map((b) => b.category_id), ...cents.keys()]);
  return [...ids].map((categoryId) => {
    const budget = budgets.find((b) => b.category_id === categoryId);
    const spent = (cents.get(categoryId) ?? 0) / 100;
    const amount = budget ? Number(budget.amount) : null;
    return {
      categoryId,
      budget: amount,
      confirmed: budget?.confirmed ?? null,
      spent,
      remaining: amount === null ? null : Math.round((amount - spent) * 100) / 100,
    };
  });
}

/**
 * GET ?month= — per category with a budget or a filing: budget, confirmed, spent and
 * remaining.
 * PATCH {month, categoryId, amount?} — sets the amount and confirms it; without an
 * amount, confirms the copied one as it is. Answers with the GET body.
 */
export async function budgetsRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireBudgetUser(req, res);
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
