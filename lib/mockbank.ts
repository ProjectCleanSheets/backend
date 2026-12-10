import type { EnableBankingBalance, EnableBankingTransaction } from './enablebanking';

// The test world's bank. It answers in Enable Banking's own shape, with the cases
// Danske really produces, so code built against it meets the same data in real use:
// booked only, a foreign purchase whose purchase date is only in the text, one
// reference shared by the lines of a split payment, a refund coming in, salary on
// a fixed day, a purchase booked in the first days of a month, and booked (ITBD) and
// available (ITAV) balances whose gap is purchases reserved but not booked yet. Dates
// are worked out from "now", so moving the test clock moves the whole account: the
// reserved purchases stay a day or two ahead, while the purchase booked on the 2nd is
// reserved on the 1st and booked from the 2nd.

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
const SALARY_DAY = 25;
/** The booked balance the day before the 30-day window starts, in øre. */
const OPENING_BALANCE_ORE = 1_250_000;
/** A reservation books within this many days, as Danske's do. */
const RESERVATION_DAYS = 3;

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
    // Bought already, so the bank has reserved the money, but they book later.
    { key: 'foetex', booked: daysBefore(now, -1), amount: '238.45', direction: 'DBIT', name: 'Føtex Aarhus' },
    { key: 'circle-k', booked: daysBefore(now, -2), amount: '512.00', direction: 'DBIT', name: 'Circle K Viby' },
  ];
}

function signedOre(f: Fixture): number {
  const ore = Math.round(Number(f.amount) * 100);
  return f.direction === 'CRDT' ? ore : -ore;
}

function amountString(ore: number): string {
  return (ore / 100).toFixed(2);
}

function toTransaction(f: Fixture, balanceAfterOre: number): EnableBankingTransaction {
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
    balance_after_transaction: { currency: 'DKK', amount: amountString(balanceAfterOre) },
  };
}

/** Booked in the 30-day window up to `now`, oldest first, each with the balance after it. */
function bookedWithBalance(now: Date): { fixture: Fixture; balanceAfterOre: number }[] {
  const from = now.getTime() - WINDOW_DAYS * DAY_MS;
  let balance = OPENING_BALANCE_ORE;
  return fixtures(now)
    .filter((f) => f.booked.getTime() <= now.getTime() && f.booked.getTime() >= from)
    .sort((a, b) => a.booked.getTime() - b.booked.getTime())
    .map((fixture) => {
      balance += signedOre(fixture);
      return { fixture, balanceAfterOre: balance };
    });
}

/** Every mock transaction booked in the 30 days up to `now`, newest first. */
export function mockTransactions(now: Date): EnableBankingTransaction[] {
  return bookedWithBalance(now)
    .map(({ fixture, balanceAfterOre }) => toTransaction(fixture, balanceAfterOre))
    .reverse();
}

/**
 * The account's balances at `now`, as Danske sends them: booked (ITBD) is the balance
 * after the newest booked transaction; available (ITAV) also takes off purchases made
 * but not booked yet (those booking within the next few days).
 */
export function mockBalances(now: Date): EnableBankingBalance[] {
  const booked = bookedWithBalance(now);
  const bookedOre = booked.length ? booked[booked.length - 1].balanceAfterOre : OPENING_BALANCE_ORE;
  const until = now.getTime() + RESERVATION_DAYS * DAY_MS;
  const reservedOre = fixtures(now)
    .filter((f) => f.direction === 'DBIT' && f.booked.getTime() > now.getTime() && f.booked.getTime() <= until)
    .reduce((sum, f) => sum + Math.round(Number(f.amount) * 100), 0);
  const referenceDate = isoDate(now);
  const balance = (type: string, name: string, ore: number): EnableBankingBalance => ({
    name,
    balance_type: type,
    balance_amount: { currency: 'DKK', amount: amountString(ore) },
    reference_date: referenceDate,
  });
  return [balance('ITAV', 'Available', bookedOre - reservedOre), balance('ITBD', 'Booked', bookedOre)];
}
