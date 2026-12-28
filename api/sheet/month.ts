import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { requireUser } from '../../lib/auth';
import { MAX_TAB_NAME_LENGTH } from '../../lib/constants';
import { sendError, sendFailure } from '../../lib/errors';
import { startNewMonth } from '../../lib/newmonthrun';
import { loadSheetConfig } from '../../lib/saveflow';
import { getSheetsForUser } from '../../lib/sheets';
import { monthsRoute } from '../../lib/routes/months';
import { reportsRoute } from '../../lib/routes/reports';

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
  if (req.query.action === 'months') return monthsRoute(req, res);
  if (req.query.action === 'reports') return reportsRoute(req, res);
  try {
    const user = await requireUser(req, res);
    if (!user) return;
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
    sendFailure(res, err, 'sheet/month', 'Could not start the new month');
  }
}
