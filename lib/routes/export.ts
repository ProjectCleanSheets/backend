import type { VercelRequest, VercelResponse } from '@vercel/node';
import { apiErrorFor, call, requireBudgetUser } from '../budgetdb';
import { sendError, sendFailure } from '../errors';
import { getSupabase } from '../supabase';

// Export: everything the caller has in the budget, as CSV files — their account
// settings, months, categories, budgets, filings, bank transactions and balances. It
// doubles as the user's right to a copy. The bank's original record of each
// transaction (`raw`) is left out: every field the app uses from it is a column here.
//
// Files are comma-separated with a header row, CRLF line ends and a UTF-8 byte-order
// mark, so Numbers (and Excel in English) read them as they are, Danish letters
// included. Amounts use a dot and no grouping; dates are Copenhagen days. Text that
// starts like a formula gets a leading apostrophe, so a merchant name can never run
// as a formula in a spreadsheet.

type Value = string | number | boolean | null | undefined;
type DbRow = Record<string, unknown>;
export type Row = Record<string, Value>;
export interface Column { key: string; title: string; text?: boolean }

const BOM = '﻿';
const FORMULA_START = /^[=+\-@\t\r]/;
const SECTION_NAMES: Record<string, string> = {
  income: 'Income', expenses: 'Expenses', bills: 'Bills', liabilities: 'Liabilities', savings: 'Investments/Savings',
};

/** One CSV field: quoted when it holds a comma, quote or line break. */
export function field(value: Value, isText: boolean): string {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value);
  if (isText && FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** A CSV file from rows. Text columns are guarded against formulas; numbers and dates are written as they are. */
export function toCsv(columns: readonly Column[], rows: readonly Row[]): string {
  const lines = [columns.map((c) => field(c.title, true)).join(',')];
  for (const row of rows) lines.push(columns.map((c) => field(row[c.key], c.text ?? false)).join(','));
  return BOM + lines.join('\r\n') + '\r\n';
}

const copenhagen = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen', dateStyle: 'short', timeStyle: 'medium' });

/** A date column as written: a plain date stays, a moment becomes its Copenhagen day. */
export function day(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : copenhagen.format(new Date(text)).slice(0, 10);
}

/** A moment as Copenhagen date and time, "2026-12-29 10:04:05". */
export function moment(value: unknown): string | null {
  return value === null || value === undefined ? null : copenhagen.format(new Date(String(value)));
}

export const PAGE = 1000;

/** Every page of a read, one after another, until a short page says there is no more. */
export async function allPages(fetchPage: (from: number, to: number) => Promise<DbRow[]>): Promise<DbRow[]> {
  const rows: DbRow[] = [];
  for (let from = 0; ; from += PAGE) {
    const page = await fetchPage(from, from + PAGE - 1);
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
}

/** Every row of a user's table: the API returns at most 1,000 per call. */
function everyRow(table: string, columns: string, userId: string, order: string): Promise<DbRow[]> {
  return allPages(async (from, to) => {
    const page = await getSupabase().from(table).select(columns).eq('user_id', userId)
      .order(order).order('id').range(from, to);
    if (page.error) throw apiErrorFor(page.error);
    return (page.data ?? []) as unknown as DbRow[];
  });
}

export interface ExportData {
  account: DbRow;
  months: DbRow[];
  monthRows: DbRow[];
  sections: DbRow[];
  categories: DbRow[];
  budgets: DbRow[];
  filings: DbRow[];
  transactions: DbRow[];
  balances: DbRow[];
}

/** The files from database rows: names and sections resolved, in the app's order. */
export function buildExport(data: ExportData): { name: string; csv: string }[] {
  const section = new Map(data.sections.map((s) => [s.id, SECTION_NAMES[s.kind as string] ?? String(s.kind)]));
  const category = new Map(data.categories.map((c) => [c.id, c]));
  const monthOf = new Map(data.monthRows.map((m) => [m.id, day(m.month)]));
  const closedAt = new Map(data.monthRows.map((m) => [day(m.month), m.closed_at]));
  const transaction = new Map(data.transactions.map((t) => [t.id, t]));
  const filed = new Set(data.filings.map((f) => f.transaction_id));
  // Sections arrive in the app's order; categories follow it, then their own position.
  const sectionOrder = new Map(data.sections.map((s, i) => [s.id, i]));
  const place = (c: DbRow | undefined) => [sectionOrder.get(c?.section_id) ?? 0, Number(c?.position ?? 0)];
  const byPlace = (a: DbRow | undefined, b: DbRow | undefined) => {
    const [sa, pa] = place(a);
    const [sb, pb] = place(b);
    return sa - sb || pa - pb;
  };
  const named = (id: unknown) => {
    const c = category.get(id);
    return { section: c ? section.get(c.section_id) : null, category: c?.name as string | undefined };
  };
  const byMonth = (a: unknown, b: unknown) => String(a).localeCompare(String(b));

  return [
    { name: 'account.csv', csv: toCsv(
      [{ key: 'currency', title: 'Currency' }, { key: 'bank', title: 'Bank', text: true },
        { key: 'country', title: 'Bank country' }],
      [{ currency: data.account.currency as string, bank: data.account.bank_name as string,
        country: data.account.bank_country as string }],
    ) },
    { name: 'months.csv', csv: toCsv(
      [{ key: 'month', title: 'Month' }, { key: 'status', title: 'Status' }, { key: 'carried_in', title: 'Carried in' },
        { key: 'income', title: 'Income' }, { key: 'spent', title: 'Spent' }, { key: 'budgeted', title: 'Budgeted' },
        { key: 'leftover', title: 'Leftover' }, { key: 'closed', title: 'Closed at' }],
      data.months.map((m) => ({
        month: day(m.month), status: m.status as string, carried_in: m.carry_in as number, income: m.income as number,
        spent: m.spent as number, budgeted: m.budgeted as number, leftover: m.leftover as number,
        closed: moment(closedAt.get(day(m.month))),
      })),
    ) },
    { name: 'categories.csv', csv: toCsv(
      [{ key: 'section', title: 'Section' }, { key: 'category', title: 'Category', text: true },
        { key: 'position', title: 'Position' }, { key: 'archived', title: 'Archived' }, { key: 'created', title: 'Created' }],
      [...data.categories].sort(byPlace).map((c) => ({
        section: section.get(c.section_id), category: c.name as string, position: c.position as number,
        archived: c.archived_at !== null, created: day(c.created_at),
      })),
    ) },
    { name: 'budgets.csv', csv: toCsv(
      [{ key: 'month', title: 'Month' }, { key: 'section', title: 'Section' },
        { key: 'category', title: 'Category', text: true }, { key: 'amount', title: 'Budget' },
        { key: 'confirmed', title: 'Confirmed' }],
      [...data.budgets]
        .sort((a, b) => byMonth(monthOf.get(a.month_id), monthOf.get(b.month_id))
          || byPlace(category.get(a.category_id), category.get(b.category_id)))
        .map((b) => ({ month: monthOf.get(b.month_id), ...named(b.category_id),
          amount: b.amount as number, confirmed: b.confirmed as boolean })),
    ) },
    { name: 'filings.csv', csv: toCsv(
      [{ key: 'month', title: 'Month' }, { key: 'booking_date', title: 'Booking date' },
        { key: 'merchant', title: 'Merchant', text: true }, { key: 'section', title: 'Section' },
        { key: 'category', title: 'Category', text: true }, { key: 'amount', title: 'Amount' },
        { key: 'filed', title: 'Filed at' }, { key: 'transaction_id', title: 'Transaction id' }],
      data.filings.map((f) => {
        const t = transaction.get(f.transaction_id);
        return { month: monthOf.get(f.month_id), booking_date: day(t?.booking_date), merchant: t?.merchant as string,
          ...named(f.category_id), amount: f.amount as number, filed: moment(f.created_at),
          transaction_id: f.transaction_id as string };
      }).sort((a, b) => byMonth(a.month, b.month) || byMonth(a.booking_date, b.booking_date)),
    ) },
    { name: 'transactions.csv', csv: toCsv(
      [{ key: 'booking_date', title: 'Booking date' }, { key: 'purchase_date', title: 'Purchase date' },
        { key: 'amount', title: 'Amount' }, { key: 'currency', title: 'Currency' },
        { key: 'merchant', title: 'Merchant', text: true }, { key: 'text', title: 'Bank text', text: true },
        { key: 'balance_after', title: 'Balance after' }, { key: 'account', title: 'Account', text: true },
        { key: 'reference', title: 'Bank reference', text: true }, { key: 'filed', title: 'Filed' },
        { key: 'fetched', title: 'Fetched at' }, { key: 'transaction_id', title: 'Transaction id' }],
      data.transactions.map((t) => ({
        booking_date: day(t.booking_date), purchase_date: day(t.purchase_date), amount: t.amount as number,
        currency: t.currency as string, merchant: t.merchant as string, text: t.remittance as string,
        balance_after: t.balance_after as number, account: t.account_id as string,
        reference: t.entry_reference as string, filed: filed.has(t.id), fetched: moment(t.fetched_at),
        transaction_id: t.id as string,
      })),
    ) },
    { name: 'balances.csv', csv: toCsv(
      [{ key: 'fetched', title: 'Fetched at' }, { key: 'account', title: 'Account', text: true },
        { key: 'booked', title: 'Booked' }, { key: 'available', title: 'Available' }, { key: 'currency', title: 'Currency' }],
      data.balances.map((b) => ({ fetched: moment(b.fetched_at), account: b.account_id as string,
        booked: b.booked as number, available: b.available as number, currency: b.currency as string })),
    ) },
  ];
}

async function everything(userId: string) {
  const db = getSupabase();
  const [account, months, monthRows, sections, categories, budgets, filings, transactions, balances] = await Promise.all([
    db.from('users').select('currency, bank_name, bank_country').eq('id', userId).single(),
    call<DbRow[]>('month_summaries', { p_user: userId }),
    everyRow('months', 'id, month, closed_at', userId, 'month'),
    everyRow('sections', 'id, kind', userId, 'position'),
    everyRow('categories', 'id, section_id, name, position, archived_at, created_at', userId, 'position'),
    everyRow('month_budgets', 'id, month_id, category_id, amount, confirmed', userId, 'month_id'),
    everyRow('filings', 'id, transaction_id, month_id, category_id, amount, created_at', userId, 'month_id'),
    everyRow('bank_transactions',
      'id, account_id, entry_reference, booking_date, purchase_date, amount, currency, merchant, remittance, balance_after, fetched_at',
      userId, 'booking_date'),
    everyRow('bank_balances', 'id, account_id, booked, available, currency, fetched_at', userId, 'fetched_at'),
  ]);
  if (account.error) throw apiErrorFor(account.error);
  return buildExport({
    account: account.data as DbRow, months, monthRows, sections, categories, budgets, filings, transactions, balances,
  });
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
