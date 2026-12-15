import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { requireUser } from '../auth';
import { EnableBankingError, listBanks, type BankChoice } from '../enablebanking';
import { sendError, sendFailure } from '../errors';

/**
 * GET ?country=DK — the banks the user can connect there, for the onboarding picker.
 * A test profile gets a fixed list (it connects the mock bank, never a real one), so
 * the picker can be walked in the test world without reaching Enable Banking.
 */

const querySchema = z.object({
  country: z.string().regex(/^[A-Z]{2}$/, 'country must be a two-letter ISO code like "DK"'),
});

export const TEST_BANKS = ['Mock Bank', 'Mock Cooperative Bank', 'Mock Savings Bank'];

export function testBanks(country: string): BankChoice[] {
  return TEST_BANKS.map((name) => ({ name, country, logo: null }));
}

export async function banksRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    if (req.method !== 'GET') return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    const user = await requireUser(req, res);
    if (!user) return;
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      return sendError(res, 400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const { country } = parsed.data;
    if (user.provider === 'test') {
      res.status(200).json({ banks: testBanks(country) });
      return;
    }
    try {
      res.status(200).json({ banks: await listBanks(country) });
    } catch (err) {
      if (!(err instanceof EnableBankingError)) throw err;
      console.error('banks: listing failed:', err.message);
      sendError(res, 502, 'SUPABASE_ERROR', "Couldn't load the list of banks, please try again");
    }
  } catch (err) {
    sendFailure(res, err, 'auth/bank/banks', 'Could not load the list of banks');
  }
}
