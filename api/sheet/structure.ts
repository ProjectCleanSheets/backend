import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { getVerifiedUser } from '../../lib/auth';
import { MAX_TAB_NAME_LENGTH, SHEET_ID_PATTERN, SHEET_SCAN_MAX_ROWS } from '../../lib/constants';
import { sendError } from '../../lib/errors';
import { getAccountEmail, getDriveForUser, listSpreadsheets } from '../../lib/drive';
import { detectSections } from '../../lib/sheetlayout';
import { getSheetsForUser, listTabs, readRange, SheetsError } from '../../lib/sheets';

// sheetId comes from the query (not stored config) because this endpoint runs
// during onboarding, before config is saved. Ownership is still enforced: the
// sheet is opened with the caller's own stored token, so only sheets their
// Google account can access will resolve.
const querySchema = z.object({
  sheetId: z.string().regex(SHEET_ID_PATTERN, 'Invalid Google Sheet ID'),
  tab: z.string().min(1).max(MAX_TAB_NAME_LENGTH).optional(),
});

// Budget dashboards are small; one bounded read covers the whole layout and
// keeps the scan to a single Sheets API call. Column Z also bounds every
// index→letter conversion to a single letter.
const SCAN_LAST_COLUMN = 'Z';
const SCAN_RANGE = `A1:${SCAN_LAST_COLUMN}${SHEET_SCAN_MAX_ROWS}`;

/**
 * GET /api/sheet/structure — a sheet's tabs, or one tab's detected sections.
 * GET /api/sheet/list (rewritten here as `?action=list`) — the spreadsheets the
 * caller's connected Google account can open, for the onboarding picker. The
 * two share a file only because the Vercel plan caps the number of functions.
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    if (req.method !== 'GET') {
      return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    }
    const user = await getVerifiedUser(req);
    if (!user) {
      return sendError(res, 401, 'GOOGLE_TOKEN_EXPIRED', 'Missing or invalid access token');
    }
    if (req.query.action === 'list') {
      return await listSheets(user.userId, res);
    }

    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      return sendError(res, 400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const { sheetId, tab } = parsed.data;

    const sheets = await getSheetsForUser(user.userId);

    if (tab === undefined) {
      res.status(200).json({ tabs: await listTabs(sheets, sheetId) });
      return;
    }

    const grid = await readRange(sheets, sheetId, tab, SCAN_RANGE);
    res.status(200).json({ tab, sections: detectSections(grid) });
  } catch (err) {
    if (err instanceof SheetsError) {
      const status =
        err.code === 'GOOGLE_TOKEN_EXPIRED' ? 401 : err.code === 'SHEET_NOT_FOUND' ? 404 : 500;
      return sendError(res, status, err.code, err.message);
    }
    // lib/sheets sanitizes all Google API failures into SheetsError, so
    // anything reaching here is internal — the message cannot hold sheet data.
    console.error('sheet/structure failed:', err instanceof Error ? err.message : 'unknown error');
    sendError(res, 500, 'SUPABASE_ERROR', 'Could not read sheet structure');
  }
}

/**
 * The connected Google account's spreadsheets, newest first, plus its e-mail.
 * The Drive is whichever one the stored consent belongs to, so the call takes
 * no parameters.
 */
async function listSheets(userId: string, res: VercelResponse): Promise<void> {
  try {
    const drive = await getDriveForUser(userId);
    const [account, sheets] = await Promise.all([getAccountEmail(drive), listSpreadsheets(drive)]);
    res.status(200).json({ account, sheets });
  } catch (err) {
    if (err instanceof SheetsError) {
      // A missing or scope-less grant is GOOGLE_TOKEN_EXPIRED at 401, so the app
      // re-runs the Google consent; anything else from Drive is our fault.
      const status = err.code === 'GOOGLE_TOKEN_EXPIRED' ? 401 : 500;
      return sendError(res, status, err.code, err.message);
    }
    console.error('sheet/list failed:', err instanceof Error ? err.message : 'unknown error');
    sendError(res, 500, 'SUPABASE_ERROR', 'Could not list your spreadsheets');
  }
}
