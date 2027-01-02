// A release's date is a CALENDAR DAY (Story MOTIR-7138 · MOTIR-13852): `YYYY-MM-DD` to
// everyone who reads it, and midnight UTC of that day on its way to and from the DATE
// column. Both directions stay in UTC, so the server's own timezone never moves the day.

const DAY = /^(\d{4})-\d{2}-\d{2}$/;

/** The day as the database takes it, or null when `value` is no real calendar day. */
export function dateOf(value: string): Date | null {
  const year = DAY.exec(value)?.[1];
  // There is no year 0 in the database's calendar, and JavaScript's has one.
  if (!year || year === '0000') return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  // JavaScript either rejects a day like 30 February or rolls it into March.
  return !Number.isNaN(date.getTime()) && dayOf(date) === value ? date : null;
}

export function dayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}
