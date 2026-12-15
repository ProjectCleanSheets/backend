import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { call, camel, idSchema, moneySchema, monthSchema, parse, requireBudgetUser } from '../budgetdb';
import { toWholeSecondISO } from '../time';
import { sendError, sendFailure } from '../errors';

// Filing a transaction (with splits), changing a filing, undoing it, and the list of
// what was filed.

const partSchema = z.object({ categoryId: idSchema, amount: moneySchema });
const fileSchema = z.object({
  transactionId: idSchema,
  month: monthSchema,
  parts: z.array(partSchema).min(1).max(20),
});
const undoSchema = z.object({ transactionId: idSchema });
const listSchema = z.object({
  month: monthSchema.optional(),
  search: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/**
 * GET ?month=&search=&limit= — filed transactions, newest filing first, with parts.
 * POST {transactionId, month, parts} — files one from the queue.
 * PUT {transactionId, month, parts} — changes a filing: month, categories or split.
 * DELETE ?transactionId= — undoes it; the transaction goes back to the queue.
 * Writes answer 204.
 */
export async function filingsRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireBudgetUser(req, res);
    if (!user) return;
    const p_user = user.userId;
    switch (req.method) {
      case 'GET': {
        const q = parse(listSchema, req.query);
        const rows = await call<Record<string, unknown>[]>('filed_transactions', {
          p_user, p_month: q.month ?? null, p_search: q.search || null, p_limit: q.limit ?? null,
        });
        return void res.status(200).json({
          filings: rows.map((row) => ({
            ...camel(row),
            filedAt: toWholeSecondISO(row.filed_at as string),
            parts: (row.parts as Record<string, unknown>[]).map(camel),
          })),
        });
      }
      case 'POST':
      case 'PUT': {
        const body = parse(fileSchema, req.body);
        await call(req.method === 'POST' ? 'file_transaction' : 'refile_transaction', {
          p_user,
          p_transaction: body.transactionId,
          p_month: body.month,
          p_parts: body.parts.map((p) => ({ category_id: p.categoryId, amount: p.amount })),
        });
        return void res.status(204).end();
      }
      case 'DELETE': {
        const q = parse(undoSchema, req.query);
        await call('undo_filing', { p_user, p_transaction: q.transactionId });
        return void res.status(204).end();
      }
      default:
        return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    }
  } catch (err) {
    sendFailure(res, err, 'filings', 'Could not save the filing');
  }
}
