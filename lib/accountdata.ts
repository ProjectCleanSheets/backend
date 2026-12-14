import { getSupabase } from './supabase';

// Everything the backend stores for one user, and the one way to remove it. Account
// deletion and the test world's profile reset both go through here, so a new table
// only has to be added once.

// Children before the rows they point at (filings before transactions, months and
// categories), pending grants and sessions next, the users row last. Each delete
// filters by the given internal user id only.
export const OWNED_ROWS: { table: string; column: string }[] = [
  { table: 'filings', column: 'user_id' },
  { table: 'month_budgets', column: 'user_id' },
  { table: 'bank_balances', column: 'user_id' },
  { table: 'bank_transactions', column: 'user_id' },
  { table: 'categories', column: 'user_id' },
  { table: 'sections', column: 'user_id' },
  { table: 'months', column: 'user_id' },
  { table: 'bank_pending_sessions', column: 'initiator_user_id' },
  { table: 'google_pending_grants', column: 'initiator_user_id' },
  { table: 'user_sessions', column: 'user_id' },
  { table: 'users', column: 'id' },
];

/**
 * Deletes every row stored for `userId`. Stops at the first failure, logs it with
 * `logTag`, and returns false; a user with no rows is not a failure. Never throws.
 */
export async function deleteStoredData(userId: string, logTag: string): Promise<boolean> {
  for (const { table, column } of OWNED_ROWS) {
    const { error } = await getSupabase().from(table).delete().eq(column, userId);
    if (error) {
      console.error(`${logTag}: deleting from ${table} failed:`, error.message);
      return false;
    }
  }
  return true;
}
