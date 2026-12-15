import type { EnableBankingBalance, EnableBankingTransaction } from './enablebanking';

// The bank's transactions and balances in the shape `ingest_bank` stores. Pure: no
// API or database calls.

/** One transaction as `ingest_bank` takes it. Amounts are signed: money out is negative. */
export interface BankRow {
  account_id: string;
  entry_reference: string | null;
  booking_date: string;
  purchase_date: string | null;
  amount: number;
  currency: string;
  merchant: string | null;
  remittance: string | null;
  balance_after: number | null;
  raw: EnableBankingTransaction;
}

/** An account's latest balances as `ingest_bank` takes them. */
export interface BalanceRow {
  account_id: string;
  booked: number;
  available: number;
  currency: string;
}

// Danske puts a card purchase's date only in the text, e.g. "Purchase Date 31.12.2026";
// transaction_date is always empty. A colon or a one-digit day or month still reads.
const PURCHASE_DATE = /Purchase Date\W*(\d{1,2})\.(\d{1,2})\.(\d{4})/i;

/** The purchase date from the remittance lines, as YYYY-MM-DD, or null when there is none. */
export function purchaseDate(lines: readonly (string | null)[] | null | undefined): string | null {
  for (const line of lines ?? []) {
    const match = line?.match(PURCHASE_DATE);
    if (!match) continue;
    const [, day, month, year] = match;
    const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    const parsed = new Date(`${iso}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(iso)) return iso;
  }
  return null;
}

/** A decimal string from the bank as a number with two decimals, or null when it isn't one. */
function money(value: string | null | undefined): number | null {
  if (value == null || !/^-?\d+(\.\d+)?$/.test(value.trim())) return null;
  return Math.round(Number(value) * 100) / 100;
}

/**
 * A booked bank transaction as a row to store, or null for one that isn't booked,
 * can't be read, or moves no money (a zero row could never be filed). The merchant is
 * the counterparty: the creditor on money out, the debtor on money in.
 */
export function toBankRow(tx: EnableBankingTransaction, accountId: string): BankRow | null {
  if (tx.status !== 'BOOK' || !tx.booking_date) return null;
  const size = money(tx.transaction_amount?.amount);
  const currency = tx.transaction_amount?.currency;
  if (size == null || size === 0 || !currency) return null;
  const moneyIn = tx.credit_debit_indicator === 'CRDT';
  const lines = (tx.remittance_information ?? [])
    .filter((line): line is string => typeof line === 'string' && line.trim() !== '')
    .map((line) => line.trim().replace(/\s+/g, ' '));
  const counterparty = (moneyIn ? tx.debtor?.name : tx.creditor?.name)?.trim();
  return {
    account_id: accountId,
    entry_reference: tx.entry_reference || tx.transaction_id || null,
    booking_date: tx.booking_date,
    purchase_date: purchaseDate(lines),
    amount: moneyIn ? Math.abs(size) : -Math.abs(size),
    currency,
    merchant: counterparty || lines[0] || null,
    remittance: lines.length ? lines.join(' / ') : null,
    balance_after: money(tx.balance_after_transaction?.amount),
    raw: tx,
  };
}

/** Booked (ITBD) and available (ITAV) balance of an account, or null when either is missing. */
export function toBalanceRow(balances: readonly EnableBankingBalance[], accountId: string): BalanceRow | null {
  const find = (type: string) => balances.find((b) => b.balance_type === type)?.balance_amount;
  const booked = find('ITBD');
  const available = find('ITAV');
  const bookedAmount = money(booked?.amount);
  const availableAmount = money(available?.amount);
  if (bookedAmount == null || availableAmount == null || !booked?.currency || available?.currency !== booked.currency) {
    return null;
  }
  return { account_id: accountId, booked: bookedAmount, available: availableAmount, currency: booked.currency };
}
