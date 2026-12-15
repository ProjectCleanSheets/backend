import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { requireUser } from '../../lib/auth';
import {
  ISO_DATE_PATTERN,
  MAX_CATEGORY_NAME_LENGTH,
  MAX_SECTION_NAME_LENGTH,
  MAX_TAB_NAME_LENGTH,
  MAX_TRANSACTION_AMOUNT,
  MAX_TRANSACTION_ID_LENGTH,
} from '../../lib/constants';
import { sendError, sendFailure } from '../../lib/errors';
import { LOG_RANGE, LOG_TAB, type LogEntry, parseLogRows } from '../../lib/logtab';
import { addToActual, appendLogEntry, assertNotAlreadySaved, loadSheetConfig, locateActualCell, resolveSaveTab } from '../../lib/saveflow';
import { deleteRow, getSheetsForUser, listTabInfo, readRange } from '../../lib/sheets';
import { filingsRoute } from '../../lib/routes/filings';

// `date` and `status` describe the queue entry being saved: together with
// transactionId and amount they form the composite dedup key (banks reuse one
// id across split transaction lines — see lib/logtab.ts). `tab` is the month
// the app has open; without it the save goes to the current month.
const tab = z.string().trim().min(1).max(MAX_TAB_NAME_LENGTH).optional();

const saveSchema = z.object({
  tab,
  section: z.string().trim().min(1).max(MAX_SECTION_NAME_LENGTH),
  category: z.string().trim().min(1).max(MAX_CATEGORY_NAME_LENGTH),
  amount: z.number().finite().gte(-MAX_TRANSACTION_AMOUNT).lte(MAX_TRANSACTION_AMOUNT),
  transactionId: z.string().trim().min(1).max(MAX_TRANSACTION_ID_LENGTH),
  date: z.string().regex(ISO_DATE_PATTERN, 'date must be YYYY-MM-DD'),
  status: z.enum(['booked', 'pending']),
});

// `tab` is the one the save went to (its response said so); without it, the
// current month.
const undoSchema = z.object({
  tab,
  transactionId: z.string().trim().min(1).max(MAX_TRANSACTION_ID_LENGTH),
});

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.query.action === 'filings') return filingsRoute(req, res);
  try {
    const user = await requireUser(req, res);
    if (!user) return;

    if (req.method === 'POST') {
      return await handleSave(user.userId, req, res);
    }
    if (req.method === 'DELETE') {
      return await handleUndo(user.userId, req, res);
    }
    sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
  } catch (err) {
    sendFailure(res, err, 'sheet/save', 'Could not save to the sheet');
  }
}

/**
 * POST — categorize a transaction: add its amount to the section+category
 * Actual cell of the month tab the app has open (`tab`), or the current month's. The `_log` row is written BEFORE the
 * Actual cell: if the Actual write fails, the log
 * entry blocks a retry from double-counting.
 */
async function handleSave(userId: string, req: VercelRequest, res: VercelResponse): Promise<void> {
  const parsed = saveSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid body');
  }
  const { section, category, amount, transactionId, date, status } = parsed.data;

  const config = await loadSheetConfig(userId);
  const sheets = await getSheetsForUser(userId);
  const tabs = await listTabInfo(sheets, config.sheetId);
  const monthTab = resolveSaveTab(tabs, parsed.data.tab).title;

  await assertNotAlreadySaved(sheets, config.sheetId, tabs, { id: transactionId, amount, date });

  const target = await locateActualCell(sheets, config, monthTab, section, category);

  await appendLogEntry(sheets, config.sheetId, {
    transactionId,
    section,
    category,
    amount,
    date,
    status,
  });
  const newActual = await addToActual(sheets, config.sheetId, monthTab, target, amount);

  res.status(200).json({ tab: monthTab, row: target.row, cell: target.cell, newActual });
}

/**
 * DELETE — undo a save: subtract the logged amount from the Actual cell, then
 * remove the `_log` row so the transaction returns to the queue. Ownership is
 * inherent: the sheet id comes from the verified caller's own config row and
 * is opened with their own stored Google consent.
 */
async function handleUndo(userId: string, req: VercelRequest, res: VercelResponse): Promise<void> {
  const parsed = undoSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid body');
  }
  const { transactionId } = parsed.data;

  const config = await loadSheetConfig(userId);
  const sheets = await getSheetsForUser(userId);
  const tabs = await listTabInfo(sheets, config.sheetId);
  const logTab = tabs.find((tab) => tab.title === LOG_TAB);
  if (!logTab) {
    return sendError(res, 404, 'INVALID_REQUEST', 'Nothing to undo — no saves recorded yet');
  }

  const entries = parseLogRows(await readRange(sheets, config.sheetId, LOG_TAB, LOG_RANGE));
  // Split transaction lines can share one id; undo follows right after a save
  // (5-second toast), so the newest matching row is the one being undone.
  const entry = findLastById(entries, transactionId);
  if (!entry) {
    return sendError(res, 404, 'INVALID_REQUEST', 'No saved entry found for this transaction');
  }
  if (entry.amount === null || !entry.section || !entry.category) {
    return sendError(res, 409, 'INVALID_REQUEST', 'Saved entry is incomplete and cannot be undone');
  }

  // Reverse the Actual cell first, then drop the log row.
  const monthTab = resolveSaveTab(tabs, parsed.data.tab).title;
  const target = await locateActualCell(sheets, config, monthTab, entry.section, entry.category);
  const newActual = await addToActual(sheets, config.sheetId, monthTab, target, -entry.amount);
  await deleteRow(sheets, config.sheetId, logTab.tabId, entry.rowNumber);

  res.status(200).json({ tab: monthTab, row: target.row, cell: target.cell, newActual });
}

function findLastById(entries: LogEntry[], transactionId: string): LogEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.transactionId === transactionId) {
      return entries[i];
    }
  }
  return undefined;
}
