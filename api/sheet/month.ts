import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { getVerifiedUser } from '../../lib/auth';
import { MAX_TAB_NAME_LENGTH } from '../../lib/constants';
import { sendError } from '../../lib/errors';
import { startNewMonth } from '../../lib/newmonthrun';
import { loadSheetConfig, SaveFlowError } from '../../lib/saveflow';
import { getSheetsForUser, SheetsError } from '../../lib/sheets';

const bodySchema = z.object({
  month: z.string().trim().min(1).max(20).optional(),
  dryRun: z.boolean().optional(),
  approve: z.array(z.string().trim().min(1).max(MAX_TAB_NAME_LENGTH + 10)).max(100).optional(),
});

/**
 * POST — start a new month tab as a copy of the latest month tab, with its
 * formulas intact, month references rolled forward and plain Actual amounts
 * emptied (lib/newmonth.ts). `dryRun` returns the same summary without writing;
 * changes to other tabs happen only for the proposal cells listed in `approve`.
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await getVerifiedUser(req);
    if (!user) {
      return sendError(res, 401, 'GOOGLE_TOKEN_EXPIRED', 'Missing or invalid access token');
    }
    if (req.method !== 'POST') {
      return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    }
    const parsed = bodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return sendError(res, 400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid body');
    }

    const config = await loadSheetConfig(user.userId);
    const sheets = await getSheetsForUser(user.userId);
    res.status(200).json(await startNewMonth(sheets, config, parsed.data));
  } catch (err) {
    if (err instanceof SaveFlowError) {
      return sendError(res, err.status, err.code, err.message);
    }
    if (err instanceof SheetsError) {
      const status =
        err.code === 'GOOGLE_TOKEN_EXPIRED' ? 401 : err.code === 'SHEET_NOT_FOUND' ? 404 : 500;
      return sendError(res, status, err.code, err.message);
    }
    console.error('sheet/month failed:', err instanceof Error ? err.message : 'unknown error');
    sendError(res, 500, 'SUPABASE_ERROR', 'Could not start the new month');
  }
}
