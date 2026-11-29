import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { VercelResponse } from '@vercel/node';
import { ApiError, sendFailure } from '../lib/errors';
import { SheetsError } from '../lib/sheets';

function fakeRes() {
  const sent: { status?: number; body?: unknown } = {};
  const res = {
    status(code: number) { sent.status = code; return res; },
    json(body: unknown) { sent.body = body; return res; },
  } as unknown as VercelResponse;
  return { res, sent };
}

describe('sendFailure', () => {
  test('an ApiError answers with its own status, code and message', () => {
    const { res, sent } = fakeRes();
    sendFailure(res, new ApiError(409, 'INVALID_REQUEST', 'Transaction already saved'), 'x', 'fallback');
    assert.deepEqual(sent, { status: 409, body: { code: 'INVALID_REQUEST', message: 'Transaction already saved' } });
  });

  test('a SheetsError maps its code to a status', () => {
    const cases: [SheetsError['code'], number][] = [['GOOGLE_TOKEN_EXPIRED', 401], ['SHEET_NOT_FOUND', 404], ['SHEET_WRITE_FAILED', 500]];
    for (const [code, status] of cases) {
      const { res, sent } = fakeRes();
      sendFailure(res, new SheetsError(code, 'm'), 'x', 'fallback');
      assert.deepEqual(sent, { status, body: { code, message: 'm' } });
    }
  });

  test('anything else is a 500 with the fallback message, never the error text', () => {
    const { res, sent } = fakeRes();
    const log = console.error;
    console.error = () => {};
    try {
      sendFailure(res, new Error('secret detail'), 'sheet/save', 'Could not save to the sheet');
    } finally {
      console.error = log;
    }
    assert.deepEqual(sent, { status: 500, body: { code: 'SUPABASE_ERROR', message: 'Could not save to the sheet' } });
  });
});
