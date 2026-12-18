// THE USAGE VIEW'S WINDOW (MOTIR-12942). The picker takes two whole UTC days, both
// included; motir-ai reads a half-open `[from, to)` of UTC instants and caps one
// day-bucket read at 366 days (`SELF_SERVE_USAGE_MAX_WINDOW_DAYS` in the shared
// service's own helper, whose cap this mirrors rather than restates). Pure, with
// `now` passed in, so the browser (to refuse early) and the server action (to refuse
// again — the browser's values are never trusted) run the SAME check.

import { SELF_SERVE_USAGE_MAX_WINDOW_DAYS } from '@/lib/selfServeApi/usageWindow';

/** A range of whole UTC days, both included, as `YYYY-MM-DD`. */
export interface UsageRange {
  start: string;
  end: string;
}

/** The most days one range may cover — the day-bucket cap, so one range is one read. */
export const SELF_SERVE_USAGE_MAX_RANGE_DAYS = SELF_SERVE_USAGE_MAX_WINDOW_DAYS.day;

export type UsageRangeRefusal = 'invalid' | 'startAfterEnd' | 'endInFuture' | 'tooLong';

export type UsageWindow =
  | { ok: true; from: Date; to: Date }
  | { ok: false; reason: UsageRangeRefusal };

const DAY_MS = 86_400_000;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 00:00Z of a `YYYY-MM-DD` day, or `null` for anything that is not a real calendar day. */
function utcDay(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = DATE_ONLY.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = Date.UTC(y, mo - 1, d);
  const date = new Date(t);
  // `Date.UTC` rolls 2026-02-31 over to March: a rolled date is not the one typed.
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d
    ? t
    : null;
}

function iso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The last 30 days ending today (UTC), today included — the key list's own window. */
export function defaultUsageRange(now: Date): UsageRange {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return { start: iso(today - 29 * DAY_MS), end: iso(today) };
}

/**
 * The half-open UTC window a range stands for — `from` is 00:00Z of the start day and
 * `to` is 00:00Z of the day AFTER the end day, so both days are included and a
 * one-day range is never zero-width — or the reason it is refused.
 */
export function selfServeUsageWindow(range: UsageRange, now: Date): UsageWindow {
  const start = utcDay(range?.start);
  const end = utcDay(range?.end);
  if (start === null || end === null) return { ok: false, reason: 'invalid' };
  if (start > end) return { ok: false, reason: 'startAfterEnd' };
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (end > today) return { ok: false, reason: 'endInFuture' };
  const days = (end - start) / DAY_MS + 1;
  if (days > SELF_SERVE_USAGE_MAX_RANGE_DAYS) return { ok: false, reason: 'tooLong' };
  return { ok: true, from: new Date(start), to: new Date(end + DAY_MS) };
}
