import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { requireUser } from '../../lib/auth';
import {
  COLUMN_LETTER_PATTERN,
  MAX_SECTION_NAME_LENGTH,
  SHEET_ID_PATTERN,
} from '../../lib/constants';
import { sendError, sendFailure } from '../../lib/errors';
import { getSupabase } from '../../lib/supabase';

// Column mapping per section, e.g. { "Expenses": { "category_col": "F", "actual_col": "H" } }
const columnSchema = z.string().regex(COLUMN_LETTER_PATTERN, 'Column must be a letter like "F"');
const columnMappingSchema = z.record(
  z.string().min(1).max(MAX_SECTION_NAME_LENGTH),
  z.object({
    category_col: columnSchema,
    actual_col: columnSchema,
    budget_col: columnSchema.optional(),
    left_col: columnSchema.optional(),
  }),
);

export const configUpdateSchema = z
  .object({
    sheetId: z.string().regex(SHEET_ID_PATTERN, 'Invalid Google Sheet ID'),
    columnMapping: columnMappingSchema,
    currency: z.string().regex(/^[A-Z]{3}$/, 'Currency must be a three-letter code like "DKK"'),
  })
  .partial()
  .refine((body) => Object.values(body).some((v) => v !== undefined), {
    message: 'Provide currency, sheetId and/or columnMapping',
  });

const CONFIG_COLUMNS = 'sheet_id, column_mapping, currency';

export function configBody(
  row: { sheet_id?: string | null; column_mapping?: unknown; currency?: string | null } | null,
  suggested: string | null = null,
) {
  return {
    currency: row?.currency ?? null,
    suggestedCurrency: row?.currency ? null : suggested,
    sheetId: row?.sheet_id ?? null,
    columnMapping: row?.column_mapping ?? null,
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireUser(req, res);
    if (!user) return;

    if (req.method === 'GET') {
      return await getConfig(user.userId, res);
    }
    if (req.method === 'POST') {
      return await updateConfig(user.userId, req, res);
    }
    sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
  } catch (err) {
    sendFailure(res, err, 'user/config', 'Could not access user config');
  }
}

/**
 * The bank account's currency, offered while the user has none: the stored balances'
 * when they agree, else the newest transaction's (a bank that sends no booked and
 * available balance still has one). Null before the first bank fetch.
 */
export function suggestCurrency(balanceCurrencies: string[], newestTransactionCurrency: string | null): string | null {
  const distinct = new Set(balanceCurrencies);
  if (distinct.size === 1) return [...distinct][0];
  return newestTransactionCurrency;
}

async function bankCurrency(userId: string): Promise<string | null> {
  const db = getSupabase();
  const [balances, newest] = await Promise.all([
    db.from('bank_balances').select('currency').eq('user_id', userId),
    db.from('bank_transactions').select('currency').eq('user_id', userId)
      .order('booking_date', { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (balances.error || newest.error) {
    console.error('user/config: reading the bank currency failed');
    return null;
  }
  return suggestCurrency(
    (balances.data ?? []).map((b) => b.currency as string),
    (newest.data?.currency as string | undefined) ?? null,
  );
}

async function getConfig(userId: string, res: VercelResponse): Promise<void> {
  const { data, error } = await getSupabase()
    .from('users')
    .select(CONFIG_COLUMNS)
    .eq('id', userId)
    .maybeSingle();
  if (error) {
    return sendError(res, 500, 'SUPABASE_ERROR', 'Could not load user config');
  }

  res.status(200).json(configBody(data, data?.currency ? null : await bankCurrency(userId)));
}

async function updateConfig(userId: string, req: VercelRequest, res: VercelResponse): Promise<void> {
  const parsed = configUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid body');
  }

  const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (parsed.data.sheetId !== undefined) {
    update.sheet_id = parsed.data.sheetId;
  }
  if (parsed.data.columnMapping !== undefined) {
    update.column_mapping = parsed.data.columnMapping;
  }
  if (parsed.data.currency !== undefined) {
    update.currency = parsed.data.currency;
  }

  const { data, error } = await getSupabase()
    .from('users')
    .update(update)
    .eq('id', userId)
    .select(CONFIG_COLUMNS)
    .single();
  if (error) {
    return sendError(res, 500, 'SUPABASE_ERROR', 'Could not save user config');
  }

  res.status(200).json(configBody(data));
}
