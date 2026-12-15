import { z } from 'zod';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { type AuthedUser, requireUser } from './auth';
import { ApiError, sendError } from './errors';
import { getSupabase } from './supabase';
import { testWorldEnabled } from './testworld';

// Calling the budget functions in the database, and the input shapes the budget routes
// share. Every function takes the verified caller's user id first and touches only
// that user's rows; the refusals they raise come back as API errors the app can act on.

/** A month, given as its first day. */
export const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-01$/, 'month must be the first day, YYYY-MM-01');

/**
 * An amount in whole cents, as a number or a decimal string. A float that is a cent
 * value plus rounding noise (0.1 + 0.2) is taken as that cent value; anything finer is
 * refused rather than rounded.
 */
export const moneySchema = z
  .union([z.number(), z.string().trim().regex(/^-?\d{1,12}(\.\d{1,2})?$/, 'amount must have at most two decimals')])
  .transform(Number)
  .refine((v) => Number.isFinite(v) && Math.abs(v) < 1e12, 'amount is out of range')
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'amount must have at most two decimals')
  .transform((v) => Math.round(v * 100) / 100);

export const idSchema = z.string().uuid();
export const nameSchema = z.string().trim().min(1).max(60);

interface PgError {
  code?: string;
  message?: string;
}

/** How a database refusal is answered. Messages raised by our own functions are safe to show. */
export function apiErrorFor(error: PgError): ApiError {
  const message = error.message ?? '';
  switch (error.code) {
    case 'P0002':
      return new ApiError(404, 'INVALID_REQUEST', message || 'Not found');
    case '55000':
      return new ApiError(409, 'INVALID_REQUEST', message || 'Start that month first');
    case '23505':
      return new ApiError(409, 'INVALID_REQUEST',
        message.startsWith('duplicate key') ? 'That name is already taken' : message);
    case '22023':
      return new ApiError(400, 'INVALID_REQUEST', message || 'Invalid request');
    case '23514':
    case '23502':
    case '22P02':
    case '22003':
    case '22007':
    case '22008':
    case '2201W':
      return new ApiError(400, 'INVALID_REQUEST', 'Invalid value in the request');
    default:
      return new ApiError(500, 'SUPABASE_ERROR', 'Could not reach the database');
  }
}

/** Calls one database function and returns its result, or throws the matching API error. */
export async function call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await getSupabase().rpc(fn, args);
  if (error) {
    if (!error.code || !/^(P0002|55000|23|22)/.test(error.code)) {
      console.error(`${fn} failed:`, error.code ?? 'no code');
    }
    throw apiErrorFor(error);
  }
  return data as T;
}

/** The id of the caller's month, or the "start that month first" refusal. */
export async function monthId(userId: string, month: string): Promise<string> {
  const { data, error } = await getSupabase()
    .from('months')
    .select('id')
    .eq('user_id', userId)
    .eq('month', month)
    .maybeSingle();
  if (error) throw apiErrorFor(error);
  if (!data) throw new ApiError(409, 'INVALID_REQUEST', 'Start that month first');
  return data.id as string;
}

function danishParts(now: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Copenhagen', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

function firstDay(year: number, month: number): string {
  const y = year + Math.floor((month - 1) / 12);
  const m = ((month - 1) % 12 + 12) % 12 + 1;
  return `${y}-${String(m).padStart(2, '0')}-01`;
}

/** The month after a month's first day. */
export function nextMonth(month: string): string {
  return firstDay(Number(month.slice(0, 4)), Number(month.slice(5, 7)) + 1);
}

/**
 * The latest month that can be started now: the current one, and from the 25th (in
 * Denmark) the next one too, so the app can offer "Start <month>" before payday.
 */
export function latestStartable(now: Date): string {
  const { year, month, day } = danishParts(now);
  return firstDay(year, day >= 25 ? month + 1 : month);
}

/**
 * The verified caller of a budget route. The budget API runs only in the test world
 * until the real-bank trial: in production it would read the real bank and write the
 * production database for whoever calls it.
 */
export async function requireBudgetUser(req: VercelRequest, res: VercelResponse): Promise<AuthedUser | null> {
  if (!testWorldEnabled()) {
    sendError(res, 404, 'INVALID_REQUEST', 'Not available yet');
    return null;
  }
  return requireUser(req, res);
}

/** The first issue of a failed parse, as the 400 answer. */
function invalid(error: z.ZodError): ApiError {
  const issue = error.issues[0];
  const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
  return new ApiError(400, 'INVALID_REQUEST', `${where}${issue?.message ?? 'Invalid request'}`);
}

export function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value ?? {});
  if (!result.success) throw invalid(result.error);
  return result.data;
}

/** A database row with its keys in the API's camelCase. */
export function camel<T extends Record<string, unknown>>(row: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), v]));
}
