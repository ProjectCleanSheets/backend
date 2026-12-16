import type { VercelRequest } from '@vercel/node';
import { testConsentExpiry } from './auth';
import { encryptToken } from './crypto';
import { ApiError } from './errors';
import { mintPendingGrant } from './pendinggrants';
import { DECLINING_TEST_BANK, testBanks } from './routes/banks';

// The bank consent for a test profile, shaped like the real one so the app walks the
// same steps: a URL to open, a redirect back to the app with a one-time handle, then
// finalize. The URL points at this local test server's own callback instead of a
// bank, and finalize stores a mock consent. Test profiles exist only in the test world.

const CALLBACK_PATH = '/auth/bank/callback';

/** The URL a test profile opens to "consent" at a mock bank. */
export async function startMockConsent(
  req: VercelRequest,
  userId: string,
  bank: string | undefined,
  country: string | undefined,
  now: Date,
): Promise<string> {
  // No bank named (today's Connect and Renew buttons send none) means the first mock bank.
  bank ??= testBanks('DK')[0].name;
  country ??= 'DK';
  if (!testBanks(country).some((b) => b.name === bank)) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Pick one of the mock banks from GET /api/auth/bank/banks');
  }
  // The address the app reached this server at: localhost on the simulator, the
  // Mac's LAN address from a phone. Test world only, and the URL goes back to the
  // caller, whose finalize is bound to them.
  const origin = `http://${req.headers.host ?? 'localhost:3000'}`;
  if (bank === DECLINING_TEST_BANK) return `${origin}${CALLBACK_PATH}?test=declined`;
  const minted = await mintPendingGrant('bank_pending_sessions', userId, {
    session_ciphertext: encryptToken('mock-bank'),
    valid_until: testConsentExpiry(now),
    bank_name: bank,
    bank_country: country,
  });
  if ('error' in minted) throw new ApiError(500, 'SUPABASE_ERROR', 'Could not start the mock bank consent');
  return `${origin}${CALLBACK_PATH}?test_handle=${encodeURIComponent(minted.handle)}`;
}

/** Where the mock bank's callback sends the app; null when the request isn't one. */
export function mockCallbackTarget(query: VercelRequest['query'], appCallback: string): string | null {
  if (query.test === 'declined') return `${appCallback}?status=denied`;
  if (typeof query.test_handle === 'string' && query.test_handle) {
    return `${appCallback}?status=success&handle=${encodeURIComponent(query.test_handle)}`;
  }
  return null;
}
