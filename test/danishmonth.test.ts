import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { currentMonth, latestStartable, nextMonth } from '../lib/danishmonth';

// Months are counted in Danish time: the bank and the person both live there.
describe('the current month in Denmark', () => {
  test('just after midnight on the 1st is already the new month', () => {
    assert.equal(currentMonth(new Date('2026-12-31T23:30:00Z')), '2027-01-01');
  });
  test('the last evening of a month is still that month', () => {
    assert.equal(currentMonth(new Date('2026-12-31T22:30:00Z')), '2026-12-01');
  });
  test('summer time moves the boundary by an hour', () => {
    assert.equal(currentMonth(new Date('2027-06-30T22:30:00Z')), '2027-07-01');
    assert.equal(currentMonth(new Date('2027-06-30T21:30:00Z')), '2027-06-01');
  });
  test('the next month and the startable one still agree with it', () => {
    assert.equal(nextMonth(currentMonth(new Date('2026-12-15T12:00:00Z'))), '2027-01-01');
    assert.equal(latestStartable(new Date('2026-12-15T12:00:00Z')), '2026-12-01');
  });
});
