import type { VercelResponse } from '@vercel/node';
import { SheetsError } from './sheets';

export type ErrorCode =
  | 'SHEET_WRITE_FAILED'
  | 'SHEET_NOT_FOUND'
  | 'BANK_TOKEN_EXPIRED'
  | 'GOOGLE_TOKEN_EXPIRED'
  | 'SESSION_EXPIRED'
  | 'SUPABASE_ERROR'
  | 'CATEGORY_NOT_FOUND'
  | 'ALREADY_FILED'
  | 'NOT_FILED'
  | 'MONTH_NOT_STARTED'
  | 'INVALID_REQUEST';

// Every error response carries a machine-readable code and a human-readable message
// — never stack traces or internals (see Error Responses in CLAUDE.md).
export function sendError(
  res: VercelResponse,
  status: number,
  code: ErrorCode,
  message: string,
): void {
  res.status(status).json({ code, message });
}

/** A failure an endpoint detects itself, carrying the exact status and code to answer with. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Answers a caught failure: an ApiError or SheetsError as itself (both carry
 * only safe messages), anything else as a 500 with `fallbackMessage`, logging
 * the error's message only — never sheet contents, tokens or bank data.
 */
export function sendFailure(res: VercelResponse, err: unknown, label: string, fallbackMessage: string): void {
  if (err instanceof ApiError) {
    return sendError(res, err.status, err.code, err.message);
  }
  if (err instanceof SheetsError) {
    const status = err.code === 'GOOGLE_TOKEN_EXPIRED' ? 401 : err.code === 'SHEET_NOT_FOUND' ? 404 : 500;
    return sendError(res, status, err.code, err.message);
  }
  console.error(`${label} failed:`, err instanceof Error ? err.message : 'unknown error');
  sendError(res, 500, 'SUPABASE_ERROR', fallbackMessage);
}
