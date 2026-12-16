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

  test('the current month can be started, and from the 25th in Denmark the next one too', () => {
    assert.equal(latestStartable(new Date('2027-01-10T12:00:00Z')), '2027-01-01');
    assert.equal(latestStartable(new Date('2027-01-24T22:59:00Z')), '2027-01-01', '23:59 on the 24th in Denmark');
    assert.equal(latestStartable(new Date('2027-01-24T23:00:00Z')), '2027-02-01', 'midnight on the 25th');
    assert.equal(latestStartable(new Date('2026-12-26T12:00:00Z')), '2027-01-01', 'across the year');
    assert.equal(latestStartable(new Date('2026-12-31T23:30:00Z')), '2027-01-01', 'already January in Denmark');
  });

  test('the next month rolls over the year', () => {
    assert.equal(nextMonth('2026-12-01'), '2027-01-01');
    assert.equal(nextMonth('2027-01-01'), '2027-02-01');
  });
});
