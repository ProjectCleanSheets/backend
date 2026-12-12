import type { EnableBankingBalance, EnableBankingTransaction } from './enablebanking';

// The test world's bank. It answers in Enable Banking's own shape, with the cases
// Danske really produces, so code built against it meets the same data in real use:
// booked only, a foreign purchase whose purchase date is only in the text, one
// reference shared by the lines of a split payment, two identical purchases on one
// day, a refund coming in, salary on a fixed day, purchases booked days after they
// were made (one across a month boundary), and booked (ITBD) and available (ITAV)
// balances whose gap is the money reserved for those purchases.
//
// The account is the same set of transactions every calendar month, on fixed days,
// from a fixed start. So a booked row never changes, its balance after included, and
// moving the test clock walks through the account: a reserved purchase books on its
// day, and salary raises the balance on the 25th.

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
/** The account opens on 1 January of this year with this booked balance, in øre. */
const START_YEAR = 2025;
const OPENING_BALANCE_ORE = 1_250_000;

interface MonthlyFixture {
  key: string;
  /** Day of the month it books on; 28 at most so every month has it. */
  day: number;
  /** Days before booking it was bought. The bank reserves the money from then. */
  boughtDaysEarlier?: number;
  amount: string;
  direction: 'DBIT' | 'CRDT';
  name: string;
  remittance?: (bought: Date) => string[];
  /** Shared by the lines of one split payment, as Danske does. */
  reference?: string;
}

interface Booking {
  key: string;
  booked: Date;
  bought: Date;
  amount: string;
  direction: 'DBIT' | 'CRDT';
  name: string;
  remittance: string[];
  reference?: string;
}

// In booking order within a day, which fixes each row's balance after it.
const MONTH: MonthlyFixture[] = [
  // Bought at the end of last month, booked on the 2nd.
  // A foreign card purchase at the month's end, booked on the 2nd: the late booking
  // whose real day is only in the text, and the case that tests which month a
  // filing belongs to.
  {
    key: 'late-booking',
    day: 2,
    boughtDaysEarlier: 2,
    amount: '65.00',
    direction: 'DBIT',
    name: 'Shell Flensburg',
    remittance: (bought) => [
      'Shell Flensburg',
      'Amount                   EUR 8.72',
      'Merchant country:        Germany',
      `Purchase Date            ${danishDate(bought)}`,
    ],
  },
  { key: 'spotify', day: 3, amount: '109.00', direction: 'DBIT', name: 'Spotify' },
  { key: 'dsb', day: 5, amount: '324.00', direction: 'DBIT', name: 'DSB' },
  { key: 'rent', day: 9, amount: '6500.00', direction: 'DBIT', name: 'Boligforeningen', reference: 'rent', remittance: () => ['Husleje'] },
  { key: 'rent-el', day: 9, amount: '450.00', direction: 'DBIT', name: 'Boligforeningen', reference: 'rent', remittance: () => ['El'] },
  { key: 'rent-tv', day: 9, amount: '299.00', direction: 'DBIT', name: 'Boligforeningen', reference: 'rent', remittance: () => ['TV'] },
  { key: 'refund', day: 10, amount: '249.00', direction: 'CRDT', name: 'Salling Group' },
  // Two identical purchases on one day. They carry different references until the
  // real Danske check says otherwise.
  { key: 'rema-1', day: 12, amount: '89.95', direction: 'DBIT', name: 'Rema 1000 Skejby' },
  { key: 'rema-2', day: 12, amount: '89.95', direction: 'DBIT', name: 'Rema 1000 Skejby' },
  {
    key: 'zalando',
    day: 13,
    boughtDaysEarlier: 1,
    amount: '412.80',
    direction: 'DBIT',
    name: 'Zalando SE',
    remittance: (bought) => [
      'Zalando SE',
      'Amount                   EUR 55.20',
      'Merchant country:        Germany',
      `Purchase Date            ${danishDate(bought)}`,
    ],
  },
  { key: 'netto', day: 16, boughtDaysEarlier: 2, amount: '142.50', direction: 'DBIT', name: 'Netto Aarhus C' },
  { key: 'foetex', day: 20, boughtDaysEarlier: 2, amount: '238.45', direction: 'DBIT', name: 'Føtex Aarhus' },
  { key: 'salary', day: 25, amount: '28500.00', direction: 'CRDT', name: 'Arbejdsgiver ApS' },
  { key: 'savings', day: 26, amount: '19500.00', direction: 'DBIT', name: 'Overførsel til opsparing' },
  { key: 'circle-k', day: 28, boughtDaysEarlier: 3, amount: '512.00', direction: 'DBIT', name: 'Circle K Viby' },
];

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function danishDate(date: Date): string {
  const [y, m, d] = isoDate(date).split('-');
  return `${d}.${m}.${y}`;
}

function signedOre(b: Booking): number {
  const ore = Math.round(Number(b.amount) * 100);
  return b.direction === 'CRDT' ? ore : -ore;
}

function amountString(ore: number): string {
  return (ore / 100).toFixed(2);
}

/** Every booking from the account's start through the month after `now`, oldest first. */
function bookings(now: Date): Booking[] {
  const result: Booking[] = [];
  const lastMonth = now.getUTCFullYear() * 12 + now.getUTCMonth() + 1;
  for (let m = START_YEAR * 12; m <= lastMonth; m++) {
    const year = Math.floor(m / 12);
    const month = m % 12;
    for (const f of MONTH) {
      const booked = new Date(Date.UTC(year, month, f.day));
      const bought = new Date(booked.getTime() - (f.boughtDaysEarlier ?? 0) * DAY_MS);
      result.push({
        key: f.key,
        booked,
        bought,
        amount: f.amount,
        direction: f.direction,
        name: f.name,
        remittance: f.remittance?.(bought) ?? [f.name],
        reference: f.reference,
      });
    }
  }
  return result;
}

/** Booked by `now`, oldest first, each with the balance after it. */
function bookedWithBalance(now: Date): { booking: Booking; balanceAfterOre: number }[] {
  let balance = OPENING_BALANCE_ORE;
  return bookings(now)
    .filter((b) => b.booked.getTime() <= now.getTime())
    .map((booking) => {
      balance += signedOre(booking);
      return { booking, balanceAfterOre: balance };
    });
}

function toTransaction(b: Booking, balanceAfterOre: number): EnableBankingTransaction {
  const booked = isoDate(b.booked);
  const counterparty = { name: b.name };
  return {
    entry_reference: `mock-${b.reference ?? b.key}-${booked}`,
    transaction_id: null,
    transaction_amount: { currency: 'DKK', amount: b.amount },
    creditor: b.direction === 'DBIT' ? counterparty : null,
    debtor: b.direction === 'CRDT' ? counterparty : null,
    credit_debit_indicator: b.direction,
    status: 'BOOK',
    booking_date: booked,
    value_date: booked,
    transaction_date: null,
    remittance_information: b.remittance,
    balance_after_transaction: { currency: 'DKK', amount: amountString(balanceAfterOre) },
  };
}

/** Every mock transaction booked in the 30 days up to `now`, newest first. */
export function mockTransactions(now: Date): EnableBankingTransaction[] {
  const from = now.getTime() - WINDOW_DAYS * DAY_MS;
  return bookedWithBalance(now)
    .filter(({ booking }) => booking.booked.getTime() >= from)
    .map(({ booking, balanceAfterOre }) => toTransaction(booking, balanceAfterOre))
    .reverse();
}

/**
 * The account's balances at `now`, as Danske sends them: booked (ITBD) is the balance
 * after the newest booked transaction; available (ITAV) also takes off purchases made
 * but not booked yet. Only money going out is reserved; money coming in is simply
 * booked when it arrives.
 */
export function mockBalances(now: Date): EnableBankingBalance[] {
  const booked = bookedWithBalance(now);
  const bookedOre = booked.length ? booked[booked.length - 1].balanceAfterOre : OPENING_BALANCE_ORE;
  const reservedOre = bookings(now)
    .filter((b) => b.direction === 'DBIT' && b.bought.getTime() <= now.getTime() && b.booked.getTime() > now.getTime())
    .reduce((sum, b) => sum - signedOre(b), 0);
  const referenceDate = isoDate(now);
  const balance = (type: string, name: string, ore: number): EnableBankingBalance => ({
    name,
    balance_type: type,
    balance_amount: { currency: 'DKK', amount: amountString(ore) },
    reference_date: referenceDate,
  });
  return [balance('ITAV', 'Available', bookedOre - reservedOre), balance('ITBD', 'Booked', bookedOre)];
}
