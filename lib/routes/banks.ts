import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { requireUser } from '../auth';
import { EnableBankingError, listBanks, type BankChoice } from '../enablebanking';
import { enableBankingFailure } from '../enablebankingerror';
import { sendError, sendFailure } from '../errors';

/**
 * GET ?country=DK — the banks the user can connect there, for the onboarding picker.
 * A test profile gets a fixed list (it connects the mock bank, never a real one), so
 * the picker can be walked in the test world without reaching Enable Banking.
 */

const COUNTRY_MESSAGE = 'country must be a two-letter ISO code like "DK"';
const querySchema = z.object({
  country: z
    .string({ error: COUNTRY_MESSAGE })
    .transform((value) => value.trim().toUpperCase())
    .pipe(z.string().regex(/^[A-Z]{2}$/, COUNTRY_MESSAGE)),
});

/** Picking the last one walks a declined consent. */
export const DECLINING_TEST_BANK = 'Mock Bank (declines)';
const TEST_BANKS = ['Mock Bank', 'Mock Cooperative Bank', 'Mock Savings Bank', DECLINING_TEST_BANK];

export function testBanks(country: string): BankChoice[] {
  return TEST_BANKS.map((name) => ({ name, country, logo: null, maxConsentDays: 90 }));
}

export function parseCountry(query: unknown): { country: string } | { error: string } {
  const parsed = querySchema.safeParse(query);
  return parsed.success ? parsed.data : { error: parsed.error.issues[0]?.message ?? COUNTRY_MESSAGE };
}

export async function banksRoute(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    if (req.method !== 'GET') return sendError(res, 405, 'INVALID_REQUEST', 'Unsupported method');
    const user = await requireUser(req, res);
    if (!user) return;
    const parsed = parseCountry(req.query);
    if ('error' in parsed) return sendError(res, 400, 'INVALID_REQUEST', parsed.error);
    const { country } = parsed;
    if (user.provider === 'test') {
      res.status(200).json({ banks: testBanks(country) });
      return;
    }
    try {
      res.status(200).json({ banks: await listBanks(country) });
    } catch (err) {
      if (!(err instanceof EnableBankingError)) throw err;
      console.error('banks: listing failed:', err.message);
      const failure = enableBankingFailure(err, 'listing banks');
      sendError(res, failure.status, failure.code, failure.message);
    }
  } catch (err) {
    sendFailure(res, err, 'auth/bank/banks', 'Could not load the list of banks');
  }
}
