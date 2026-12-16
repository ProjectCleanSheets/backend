// Budget months as their first day (YYYY-MM-01), counted in Danish time: the bank and
// the person both live there, so a purchase at 00:30 on the 1st is the new month.

function danishParts(now: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Copenhagen', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

function firstDay(year: number, month: number): string {
  const y = year + Math.floor((month - 1) / 12);
  const m = ((month - 1) % 12 + 12) % 12 + 1;
  return `${y}-${String(m).padStart(2, '0')}-01`;
}

/** The month after a month's first day. */
export function nextMonth(month: string): string {
  return firstDay(Number(month.slice(0, 4)), Number(month.slice(5, 7)) + 1);
}

/**
 * The latest month that can be started now: the current one, and from the 25th (in
 * Denmark) the next one too, so the app can offer "Start <month>" before payday.
 */
export function latestStartable(now: Date): string {
  const { year, month, day } = danishParts(now);
  return firstDay(year, day >= 25 ? month + 1 : month);
}

/** The month `now` falls in, in Denmark. */
export function currentMonth(now: Date): string {
  const { year, month } = danishParts(now);
  return firstDay(year, month);
}
