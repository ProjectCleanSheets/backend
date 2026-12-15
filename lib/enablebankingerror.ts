import { ApiError } from './errors';
import type { EnableBankingError } from './enablebanking';

/**
 * What a caller is told when Enable Banking refuses a step, so the message says which
 * step and whose fault: 401/403 is our app credentials (a server fault, not the
 * user's), another 4xx the request we built (an unknown bank, an expired code), 5xx
 * Enable Banking itself (worth a retry).
 */
export function enableBankingFailure(err: EnableBankingError, step: string): ApiError {
  const cause = err.detail ? `: ${err.detail}` : '';
  if (err.status === 401 || err.status === 403) {
    return new ApiError(
      500,
      'SUPABASE_ERROR',
      `Enable Banking rejected the app credentials while ${step} (HTTP ${err.status})${cause} — check ENABLE_BANKING_APP_ID and ENABLE_BANKING_PRIVATE_KEY`,
    );
  }
  if (err.status < 500) {
    return new ApiError(400, 'INVALID_REQUEST', `Enable Banking rejected ${step} (HTTP ${err.status})${cause}`);
  }
  return new ApiError(502, 'SUPABASE_ERROR', `Enable Banking is unavailable — ${step} failed (HTTP ${err.status}), please try again`);
}
