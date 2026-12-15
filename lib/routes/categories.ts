import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { requireUser } from '../auth';
import { apiErrorFor, call, idSchema, nameSchema, parse } from '../budgetdb';
import { sendError, sendFailure } from '../errors';
import { getSupabase } from '../supabase';

// Sections and categories. Every user has the five sections; categories are created,
// renamed, moved, reordered and archived, never deleted.

const createSchema = z.object({ sectionId: idSchema, name: nameSchema });
const changeSchema = z
  .object({ id: idSchema, name: nameSchema.optional(), sectionId: idSchema.optional() })
  .refine((b) => b.name !== undefined || b.sectionId !== undefined, 'give a name or a sectionId');
const reorderSchema = z.object({ sectionId: idSchema, ids: z.array(idSchema).max(500) });
const archiveSchema = z.object({ id: idSchema });

async function list(userId: string) {
  const sections = await call<{ id: string; kind: string; position: number }[]>('ensure_sections', { p_user: userId });
  const { data, error } = await getSupabase()
    .from('categories')
    .select('id, section_id, name, position, archived_at')
    .eq('user_id', userId)
    .order('position');
  if (error) throw apiErrorFor(error);
  return {
    sections: sections
      .sort((a, b) => a.position - b.position)
      .map((s) => ({
        id: s.id,
        kind: s.kind,
        categories: (data ?? [])
          .filter((c) => c.section_id === s.id)
          .map((c) => ({ id: c.id, name: c.name, archived: c.archived_at !== null })),
      })),
  };
}

/**
 * GET — the five sections in order, each with its categories in order (archived ones
 * included and flagged).
 * POST {sectionId, name} — creates a category at the end of its section.
 * PATCH {id, name?, sectionId?} — renames it and/or moves it to another section.
 * PUT {sectionId, ids} — orders the section's live categories (all of them).
 * DELETE ?id= — archives it; past months keep it.
 * Each answers with the GET body.
 */
export async function categoriesRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const p_user = user.userId;
    switch (req.method) {
      case 'GET':
        break;
      case 'POST': {
        const body = parse(createSchema, req.body);
        await call('ensure_sections', { p_user });
        await call('create_category', { p_user, p_section: body.sectionId, p_name: body.name });
        break;
      }
      case 'PATCH': {
        const body = parse(changeSchema, req.body);
        if (body.name !== undefined) await call('rename_category', { p_user, p_category: body.id, p_name: body.name });
        if (body.sectionId !== undefined) {
          await call('move_category', { p_user, p_category: body.id, p_section: body.sectionId });
        }
        break;
      }
      case 'PUT': {
        const body = parse(reorderSchema, req.body);
        await call('reorder_categories', { p_user, p_section: body.sectionId, p_ids: body.ids });
        break;
      }
      case 'DELETE': {
        const query = parse(archiveSchema, req.query);
        await call('archive_category', { p_user, p_category: query.id });
        break;
      }
      default:
        return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    }
    res.status(200).json(await list(p_user));
  } catch (err) {
    sendFailure(res, err, 'categories', 'Could not load the categories');
  }
}
