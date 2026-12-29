import type { VercelRequest, VercelResponse } from '@vercel/node';
import { apiErrorFor, call, requireBudgetUser } from '../budgetdb';
import { sendError, sendFailure } from '../errors';
import { getSupabase } from '../supabase';

// Export: everything the caller has in the budget, as CSV files — months, categories,
// budgets, filings and bank transactions. It doubles as the user's right to a copy.
//
// Files are comma-separated with a header row, CRLF line ends and a UTF-8 byte-order
// mark, so Excel and Numbers both read Danish letters correctly. Amounts use a dot
// and no grouping. Text that starts like a formula gets a leading apostrophe, so a
// merchant name can never run as a formula in a spreadsheet.

type Value = string | number | boolean | null | undefined;
export type Row = Record<string, Value>;

const BOM = '﻿';
const FORMULA_START = /^[=+\-@\t\r]/;

/** One CSV field: quoted when it holds a comma, quote or line break. */
export function field(value: Value, isText: boolean): string {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value);
  if (isText && FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * A CSV file from rows. `columns` names each column and whether it is free text
 * (guarded against formulas); numbers and dates are written as they are.
 */
export function toCsv(columns: readonly { key: string; text?: boolean }[], rows: readonly Row[]): string {
  const lines = [columns.map((c) => field(c.key, true)).join(',')];
  for (const row of rows) lines.push(columns.map((c) => field(row[c.key], c.text ?? false)).join(','));
  return BOM + lines.join('\r\n') + '\r\n';
}

const day = (v: unknown) => (v === null || v === undefined ? null : String(v).slice(0, 10));
const PAGE = 1000;

/** Every row of a user's table, a page at a time: the API returns at most 1,000 per call. */
async function everyRow(table: string, columns: string, userId: string, order: string): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let from = 0; ; from += PAGE) {
    const page = await getSupabase().from(table).select(columns).eq('user_id', userId)
      .order(order).order('id').range(from, from + PAGE - 1);
    if (page.error) throw apiErrorFor(page.error);
    const data = (page.data ?? []) as unknown as Record<string, unknown>[];
    rows.push(...data);
    if (data.length < PAGE) return rows;
  }
}

/** The five files from database rows; names and sections resolved, months as their first day. */
export function buildExport(data: {
  months: Record<string, unknown>[];
  sections: Record<string, unknown>[];
  categories: Record<string, unknown>[];
  budgets: Record<string, unknown>[];
  filings: Record<string, unknown>[];
  transactions: Record<string, unknown>[];
}): { name: string; csv: string }[] {
  const kind = new Map(data.sections.map((s) => [s.id, s.kind as string]));
  // Sections arrive in the app's order; categories follow it, then their own position.
  const sectionOrder = new Map(data.sections.map((s, i) => [s.id, i]));
  const byPlace = (a: Record<string, unknown>, b: Record<string, unknown>) =>
    (sectionOrder.get(a.section_id) ?? 0) - (sectionOrder.get(b.section_id) ?? 0)
      || (a.position as number) - (b.position as number);
  const category = new Map(data.categories.map((c) => [c.id, c]));
  const monthOf = new Map(data.months.map((m) => [m.id, day(m.month)]));
  const transaction = new Map(data.transactions.map((t) => [t.id, t]));
  const filed = new Set(data.filings.map((f) => f.transaction_id));
  const named = (id: unknown) => {
    const c = category.get(id);
    return { section: c ? kind.get(c.section_id) : null, category: c?.name as string | undefined };
  };

  return [
    { name: 'months.csv', csv: toCsv(
      [{ key: 'month' }, { key: 'status' }, { key: 'carried_in' }, { key: 'income' }, { key: 'spent' },
        { key: 'budgeted' }, { key: 'leftover' }],
      data.months.map((m) => ({
        month: day(m.month), status: m.status as string, carried_in: m.carry_in as number, income: m.income as number,
        spent: m.spent as number, budgeted: m.budgeted as number, leftover: m.leftover as number,
      })),
    ) },
    { name: 'categories.csv', csv: toCsv(
      [{ key: 'section' }, { key: 'category', text: true }, { key: 'position' }, { key: 'archived' }, { key: 'created' }],
      [...data.categories].sort(byPlace).map((c) => ({
        section: kind.get(c.section_id), category: c.name as string, position: c.position as number,
        archived: c.archived_at !== null, created: day(c.created_at),
      })),
    ) },
    { name: 'budgets.csv', csv: toCsv(
      [{ key: 'month' }, { key: 'section' }, { key: 'category', text: true }, { key: 'amount' }, { key: 'confirmed' }],
      [...data.budgets]
        .sort((a, b) => String(monthOf.get(a.month_id)).localeCompare(String(monthOf.get(b.month_id)))
          || byPlace(category.get(a.category_id) ?? {}, category.get(b.category_id) ?? {}))
        .map((b) => ({ month: monthOf.get(b.month_id), ...named(b.category_id),
          amount: b.amount as number, confirmed: b.confirmed as boolean })),
    ) },
    { name: 'filings.csv', csv: toCsv(
      [{ key: 'month' }, { key: 'booking_date' }, { key: 'merchant', text: true }, { key: 'section' },
        { key: 'category', text: true }, { key: 'amount' }, { key: 'transaction_id' }],
      data.filings.map((f) => {
        const t = transaction.get(f.transaction_id);
        return { month: monthOf.get(f.month_id), booking_date: day(t?.booking_date), merchant: t?.merchant as string,
          ...named(f.category_id), amount: f.amount as number, transaction_id: f.transaction_id as string };
      }).sort((a, b) => String(a.month).localeCompare(String(b.month)) || String(a.booking_date).localeCompare(String(b.booking_date))),
    ) },
    { name: 'transactions.csv', csv: toCsv(
      [{ key: 'booking_date' }, { key: 'purchase_date' }, { key: 'amount' }, { key: 'currency' },
        { key: 'merchant', text: true }, { key: 'text', text: true }, { key: 'account', text: true }, { key: 'filed' },
        { key: 'transaction_id' }],
      data.transactions.map((t) => ({
        booking_date: day(t.booking_date), purchase_date: day(t.purchase_date), amount: t.amount as number,
        currency: t.currency as string, merchant: t.merchant as string, text: t.remittance as string,
        account: t.account_id as string, filed: filed.has(t.id), transaction_id: t.id as string,
      })),
    ) },
  ];
}

async function everything(userId: string) {
  const [months, sections, categories, budgets, filings, transactions] = await Promise.all([
    call<Record<string, unknown>[]>('month_summaries', { p_user: userId }),
    everyRow('sections', 'id, kind', userId, 'position'),
    everyRow('categories', 'id, section_id, name, position, archived_at, created_at', userId, 'position'),
    everyRow('month_budgets', 'id, month_id, category_id, amount, confirmed', userId, 'month_id'),
    everyRow('filings', 'id, transaction_id, month_id, category_id, amount', userId, 'month_id'),
    everyRow('bank_transactions', 'id, account_id, booking_date, purchase_date, amount, currency, merchant, remittance',
      userId, 'booking_date'),
  ]);
  return buildExport({ months, sections, categories, budgets, filings, transactions });
}

/** GET — every budget file as CSV text: `{ files: [{ name, csv }] }`. */
export async function exportRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireBudgetUser(req, res);
    if (!user) return;
    if (req.method !== 'GET') return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    res.status(200).json({ files: await everything(user.userId) });
  } catch (err) {
    sendFailure(res, err, 'export', 'Could not export your data');
  }
}
