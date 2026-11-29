import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { SheetsError, toSheetsError } from '../lib/sheets';

const fallback = new SheetsError('SHEET_NOT_FOUND', 'Could not read the spreadsheet');
const google = (status: number, error?: string) => ({ message: 'x', response: { status, data: { error } } });

describe('toSheetsError', () => {
  test("Google's rate limit is a retry, not a missing sheet", () => {
    const err = toSheetsError(google(429), fallback);
    assert.equal(err.code, 'SHEET_WRITE_FAILED');
    assert.match(err.message, /try again in a minute/);
  });

  test('access problems keep their meaning', () => {
    assert.equal(toSheetsError(google(404), fallback).code, 'SHEET_NOT_FOUND');
    assert.equal(toSheetsError(google(403), fallback).code, 'SHEET_NOT_FOUND');
    assert.equal(toSheetsError(google(400, 'invalid_grant'), fallback).code, 'GOOGLE_TOKEN_EXPIRED');
    assert.equal(toSheetsError(google(401), fallback).code, 'GOOGLE_TOKEN_EXPIRED');
  });

  test('anything else is the caller\'s fallback', () => {
    assert.equal(toSheetsError(google(503), fallback), fallback);
    assert.equal(toSheetsError(new Error('socket hang up'), fallback), fallback);
  });
});
