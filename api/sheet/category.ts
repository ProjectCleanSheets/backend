import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { getVerifiedUser } from '../../lib/auth';
import { addCategory, removeCategory, renameCategory } from '../../lib/categoryedit';
import {
  ISO_DATE_PATTERN,
  MAX_CATEGORY_NAME_LENGTH,
  MAX_SECTION_NAME_LENGTH,
  MAX_TAB_NAME_LENGTH,
  MAX_TRANSACTION_AMOUNT,
  MAX_TRANSACTION_ID_LENGTH,
} from '../../lib/constants';
import { sendError } from '../../lib/errors';
import {
  addToActual,
  appendLogEntry,
  assertNotAlreadySaved,
  loadSheetConfig,
  resolveColumns,
  SaveFlowError,
  type SheetConfig,
} from '../../lib/saveflow';
import { getSheetsForUser, listTabInfo, type Sheets, SheetsError } from '../../lib/sheets';

const tab = z.string().trim().min(1).max(MAX_TAB_NAME_LENGTH).optional();
const section = z.string().trim().min(1).max(MAX_SECTION_NAME_LENGTH);
const name = z.string().trim().min(1).max(MAX_CATEGORY_NAME_LENGTH);

// The optional save half needs the full dedup key (id + amount + date + status —
// see lib/logtab.ts), so the four fields come together or not at all, and only
// on the current month: a save always lands there.
const createSchema = z
  .object({
    tab,
    section,
    name,
    budget: z.number().finite().gte(0).lte(MAX_TRANSACTION_AMOUNT).optional(),
    dryRun: z.boolean().optional(),
    transactionId: z.string().trim().min(1).max(MAX_TRANSACTION_ID_LENGTH).optional(),
    amount: z.number().finite().gte(-MAX_TRANSACTION_AMOUNT).lte(MAX_TRANSACTION_AMOUNT).optional(),
    date: z.string().regex(ISO_DATE_PATTERN, 'date must be YYYY-MM-DD').optional(),
    status: z.enum(['booked', 'pending']).optional(),
  })
  .refine(
    (body) => {
      const saveFields = [body.transactionId, body.amount, body.date, body.status];
      return saveFields.every((f) => f === undefined) || saveFields.every((f) => f !== undefined);
    },
    { message: 'transactionId, amount, date and status must be provided together' },
  )
  .refine((body) => body.transactionId === undefined || (body.tab === undefined && !body.dryRun), {
    message: 'A transaction can only be saved to the current month, without dryRun',
  });

const renameSchema = z.object({ tab, section, name, newName: name, dryRun: z.boolean().optional() });
const removeSchema = z.object({ tab, section, name, confirm: z.boolean().optional(), dryRun: z.boolean().optional() });

/**
 * Categories on a month tab (the current month's unless `tab` names another):
 * POST adds one as a real row inside its box (optionally filing a transaction
 * to it), PATCH renames one, DELETE removes one. Adding and removing keep every
 * formula intact or change nothing (lib/sheetedit.ts). `dryRun` returns what
 * would change.
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await getVerifiedUser(req);
    if (!user) {
      return sendError(res, 401, 'GOOGLE_TOKEN_EXPIRED', 'Missing or invalid access token');
    }
    const schema = { POST: createSchema, PATCH: renameSchema, DELETE: removeSchema }[req.method ?? ''];
    if (!schema) {
      return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    }
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(res, 400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid body');
    }

    const config = await loadSheetConfig(user.userId);
    const sheets = await getSheetsForUser(user.userId);
    if (req.method === 'PATCH') {
      res.status(200).json(await renameCategory(sheets, config, parsed.data as z.infer<typeof renameSchema>));
    } else if (req.method === 'DELETE') {
      res.status(200).json(await removeCategory(sheets, config, parsed.data as z.infer<typeof removeSchema>));
    } else {
      res.status(200).json(await create(sheets, config, parsed.data as z.infer<typeof createSchema>));
    }
  } catch (err) {
    if (err instanceof SaveFlowError) {
      return sendError(res, err.status, err.code, err.message);
    }
    if (err instanceof SheetsError) {
      const status =
        err.code === 'GOOGLE_TOKEN_EXPIRED' ? 401 : err.code === 'SHEET_NOT_FOUND' ? 404 : 500;
      return sendError(res, status, err.code, err.message);
    }
    // SheetsError is sanitized by design; anything else is internal — log the
    // message only, never sheet contents or tokens.
    console.error('sheet/category failed:', err instanceof Error ? err.message : 'unknown error');
    sendError(res, 500, 'SUPABASE_ERROR', 'Could not change the category');
  }
}

/**
 * Adds the category, then files the transaction if one came with it. Write
 * order: dedup gate → new row → `_log` row → Actual cell, so a duplicate save
 * leaves no orphan row and a crashed request can't double-count on retry.
 */
async function create(sheets: Sheets, config: SheetConfig, body: z.infer<typeof createSchema>) {
  const save =
    body.transactionId !== undefined
      ? {
          transactionId: body.transactionId,
          // Guaranteed by the schema refine; TS cannot see the coupling.
          amount: body.amount as number,
          date: body.date as string,
          status: body.status as 'booked' | 'pending',
        }
      : null;
  if (save) {
    const tabs = await listTabInfo(sheets, config.sheetId);
    await assertNotAlreadySaved(sheets, config.sheetId, tabs, { id: save.transactionId, amount: save.amount, date: save.date });
  }

  const added = await addCategory(sheets, config, {
    tab: body.tab,
    section: body.section,
    name: body.name,
    budget: body.budget ?? null,
    dryRun: body.dryRun,
  });
  if (!save) return body.dryRun ? added : { tab: added.tab, row: added.row };

  // The inserted row's Actual starts empty.
  const { actualCol } = resolveColumns(config.columnMapping, body.section);
  const target = { row: added.row, cell: `${actualCol}${added.row}`, currentActual: 0 };
  await appendLogEntry(sheets, config.sheetId, { ...save, section: body.section, category: body.name });
  const newActual = await addToActual(sheets, config.sheetId, added.tab, target, save.amount);
  return { tab: added.tab, row: added.row, cell: target.cell, newActual };
}
