import type { EnableBankingTransaction } from './enablebanking';

// The test world's bank. It answers in Enable Banking's own shape, with the cases
// Danske really produces, so code built against it meets the same data in real use:
// booked only, a foreign purchase whose purchase date is only in the text, one
// reference shared by the lines of a split payment, a refund coming in, salary on
// a fixed day, and a purchase booked in the first days of a month. Dates are worked
// out from "now", so moving the test clock moves the whole account.

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
const SALARY_DAY = 25;

interface Fixture {
  key: string;
  booked: Date;
  amount: string;
  direction: 'DBIT' | 'CRDT';
  name: string;
  remittance?: string[];
  /** Shared by the lines of one split payment, as Danske does. */
  reference?: string;
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function danishDate(date: Date): string {
  const [y, m, d] = isoDate(date).split('-');
  return `${d}.${m}.${y}`;
}

function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

/** The most recent salary day on or before `now`. */
function lastSalaryDay(now: Date): Date {
  const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), SALARY_DAY));
  if (thisMonth.getTime() <= now.getTime()) return thisMonth;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, SALARY_DAY));
}

function fixtures(now: Date): Fixture[] {
  const foreignPurchase = daysBefore(now, 3);
  const secondOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 2));
  const rentDay = daysBefore(now, 6);
  return [
    { key: 'netto', booked: daysBefore(now, 1), amount: '142.50', direction: 'DBIT', name: 'Netto Aarhus C' },
    {
      key: 'zalando',
      booked: daysBefore(now, 2),
      amount: '412.80',
      direction: 'DBIT',
      name: 'Zalando SE',
      remittance: [
        'Zalando SE',
        'Amount                   EUR 55.20',
        'Merchant country:        Germany',
        `Purchase Date            ${danishDate(foreignPurchase)}`,
      ],
    },
    // Two identical purchases on one day. They carry different references until
    // the real Danske check (backlog B-01) says otherwise.
    { key: 'rema-1', booked: daysBefore(now, 3), amount: '89.95', direction: 'DBIT', name: 'Rema 1000 Skejby' },
    { key: 'rema-2', booked: daysBefore(now, 3), amount: '89.95', direction: 'DBIT', name: 'Rema 1000 Skejby' },
    { key: 'refund', booked: daysBefore(now, 5), amount: '249.00', direction: 'CRDT', name: 'Salling Group' },
    { key: 'rent', booked: rentDay, amount: '6500.00', direction: 'DBIT', name: 'Boligforeningen', reference: 'rent', remittance: ['Husleje'] },
    { key: 'rent-el', booked: rentDay, amount: '450.00', direction: 'DBIT', name: 'Boligforeningen', reference: 'rent', remittance: ['El'] },
    { key: 'rent-tv', booked: rentDay, amount: '299.00', direction: 'DBIT', name: 'Boligforeningen', reference: 'rent', remittance: ['TV'] },
    { key: 'salary', booked: lastSalaryDay(now), amount: '28500.00', direction: 'CRDT', name: 'Arbejdsgiver ApS' },
    // Bought at the end of last month, booked on the 2nd.
    { key: 'late-booking', booked: secondOfMonth, amount: '65.00', direction: 'DBIT', name: 'Q8 Aarhus N' },
    { key: 'spotify', booked: daysBefore(now, 12), amount: '109.00', direction: 'DBIT', name: 'Spotify' },
    { key: 'dsb', booked: daysBefore(now, 20), amount: '324.00', direction: 'DBIT', name: 'DSB' },
  ];
}

function toTransaction(f: Fixture): EnableBankingTransaction {
  const booked = isoDate(f.booked);
  const counterparty = { name: f.name };
  return {
    entry_reference: `mock-${f.reference ?? f.key}-${booked}`,
    transaction_id: null,
    transaction_amount: { currency: 'DKK', amount: f.amount },
    creditor: f.direction === 'DBIT' ? counterparty : null,
    debtor: f.direction === 'CRDT' ? counterparty : null,
    credit_debit_indicator: f.direction,
    status: 'BOOK',
    booking_date: booked,
    value_date: booked,
    transaction_date: null,
    remittance_information: f.remittance ?? [f.name],
  };
}

/** Every mock transaction booked in the 30 days up to `now`, newest first. */
export function mockTransactions(now: Date): EnableBankingTransaction[] {
  const from = now.getTime() - WINDOW_DAYS * DAY_MS;
  return fixtures(now)
    .filter((f) => f.booked.getTime() <= now.getTime() && f.booked.getTime() >= from)
    .sort((a, b) => b.booked.getTime() - a.booked.getTime())
    .map(toTransaction);
}
