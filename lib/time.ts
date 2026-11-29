// Timestamp formatting for every `format: date-time` field this backend serves:
// one rule in one place, because the contract depends on it.

/**
 * RFC 3339 at whole-second precision, the only `date-time` shape the iOS client
 * reads: its default decoder rejects fractional seconds, and one bad field fails
 * the whole response (the bank status is read at every launch). Milliseconds come
 * from Drive and from expiries minted here, so every timestamp leaving the backend
 * goes through this. Returns '' for a missing or unparseable value; each caller
 * decides what that means.
 */
export function toWholeSecondISO(value: string | Date | null | undefined): string {
  const ms = value instanceof Date ? value.getTime() : value ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(ms)) {
    return '';
  }
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.000Z$/, 'Z');
}
