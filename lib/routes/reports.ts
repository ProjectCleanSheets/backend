import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { apiErrorFor, call, parse, requireBudgetUser } from '../budgetdb';
import { sendError, sendFailure } from '../errors';
import { currentMonth } from '../danishmonth';
import { getSupabase } from '../supabase';
import { requestNow } from '../testworld';

// Reports: the year overview (category × month, budget against spent, the month's
// totals) and the leftover trend (what each month carried in and left over).
//
// A budget year runs December to November, as the owner's sheet does, and is named by
// the year its January falls in (013_year_report.sql says the same).

const yearQuery = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() });

/** The budget year a month (YYYY-MM-01) belongs to: December counts toward the next year. */
export function budgetYear(month: string): number {
  const year = Number(month.slice(0, 4));
  return month.slice(5, 7) === '12' ? year + 1 : year;
}

export interface Cell { categoryId: string; month: string; budget: number | null; spent: number }
export interface MonthRow {
  month: string; status: string; carryIn: number; income: number; spent: number; budgeted: number; leftover: number;
}
/** `since` is the first month the category could appear in: the month it was created. */
export interface CategoryRow {
  id: string; sectionKind: string; name: string; archived: boolean; position: number; since: string;
}
export interface SectionRow { id: string; kind: string; position: number }

const cents = (n: number) => Math.round(n * 100);
const money = (c: number) => c / 100;

/**
 * Builds the report from database rows. Every month of the year that has been started
 * gets a column; a category gets a row when it has a budget or a filing in the year, or
 * when it is live and existed by the year's last column. Rows hold one entry per month,
 * zero where nothing happened.
 */
export function buildReport(
  year: number,
  sections: readonly SectionRow[],
  categories: readonly CategoryRow[],
  cells: readonly Cell[],
  allMonths: readonly MonthRow[],
) {
  const inYear = allMonths.filter((m) => budgetYear(m.month) === year);
  const months = inYear.map((m) => m.month);
  const last = months.at(-1);
  const byKey = new Map(cells.map((c) => [`${c.categoryId}|${c.month}`, c]));
  const used = new Set(cells.map((c) => c.categoryId));
  const row = (cat: CategoryRow) => {
    const entries = months.map((month) => {
      const cell = byKey.get(`${cat.id}|${month}`);
      return { month, budget: cell?.budget ?? null, spent: cell?.spent ?? 0 };
    });
    return {
      id: cat.id,
      name: cat.name,
      archived: cat.archived,
      months: entries,
      budget: money(entries.reduce((s, e) => s + cents(e.budget ?? 0), 0)),
      spent: money(entries.reduce((s, e) => s + cents(e.spent), 0)),
    };
  };
  return {
    year,
    years: [...new Set(allMonths.map((m) => budgetYear(m.month)))].sort((a, b) => a - b),
    months,
    sections: [...sections].sort((a, b) => a.position - b.position).map((section) => {
      const rows = categories
        .filter((c) => c.sectionKind === section.kind
          && (used.has(c.id) || (!c.archived && last !== undefined && c.since <= last)))
        .sort((a, b) => a.position - b.position)
        .map(row);
      return {
        kind: section.kind,
        categories: rows,
        totals: months.map((month, i) => ({
          month,
          budget: money(rows.reduce((s, r) => s + cents(r.months[i].budget ?? 0), 0)),
          spent: money(rows.reduce((s, r) => s + cents(r.months[i].spent), 0)),
        })),
      };
    }),
    totals: inYear.map((m) => ({
      month: m.month, open: m.status === 'open', income: m.income, spent: m.spent, budgeted: m.budgeted, leftover: m.leftover,
    })),
    trend: inYear.map((m) => ({
      month: m.month,
      open: m.status === 'open',
      carryIn: m.carryIn,
      net: money(cents(m.leftover) - cents(m.carryIn)),
      leftover: m.leftover,
    })),
  };
}

const iso = (v: unknown) => String(v).slice(0, 10);

const num = (v: unknown) => Number(v);

async function report(userId: string, asked: number | undefined, now: Date) {
  const db = getSupabase();
  const [sections, categories, summaries] = await Promise.all([
    db.from('sections').select('id, kind, position').eq('user_id', userId),
    db.from('categories').select('id, section_id, name, position, archived_at, created_at').eq('user_id', userId),
    call<Record<string, unknown>[]>('month_summaries', { p_user: userId }),
  ]);
  if (sections.error) throw apiErrorFor(sections.error);
  if (categories.error) throw apiErrorFor(categories.error);
  const known = summaries.map((m) => budgetYear(iso(m.month)));
  const today = budgetYear(currentMonth(now));
  const year = asked ?? (known.includes(today) || known.length === 0 ? today : Math.max(...known));
  const cells = await call<Record<string, unknown>[]>('year_report', { p_user: userId, p_year: year });
  const kindOf = new Map((sections.data ?? []).map((s) => [s.id as string, s.kind as string]));
  return buildReport(
    year,
    (sections.data ?? []) as SectionRow[],
    (categories.data ?? []).map((c) => ({
      id: c.id as string,
      name: c.name as string,
      position: c.position as number,
      archived: c.archived_at !== null,
      sectionKind: kindOf.get(c.section_id as string) ?? '',
      since: currentMonth(new Date(c.created_at as string)),
    })),
    cells.map((c) => ({
      categoryId: c.category_id as string,
      month: iso(c.month),
      budget: c.budget === null ? null : num(c.budget),
      spent: num(c.spent),
    })),
    summaries.map((m) => ({
      month: iso(m.month),
      status: m.status as string,
      carryIn: num(m.carry_in),
      income: num(m.income),
      spent: num(m.spent),
      budgeted: num(m.budgeted),
      leftover: num(m.leftover),
    })),
  );
}

/**
 * GET ?year= — the year overview and the leftover trend for one budget year (December to
 * November). Without a year: today's, or the latest with a started month when today's
 * has none.
 */
export async function reportsRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireBudgetUser(req, res);
    if (!user) return;
    if (req.method !== 'GET') return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    const { year } = parse(yearQuery, req.query);
    res.status(200).json(await report(user.userId, year, requestNow(req)));
  } catch (err) {
    sendFailure(res, err, 'reports', 'Could not load the report');
  }
}
