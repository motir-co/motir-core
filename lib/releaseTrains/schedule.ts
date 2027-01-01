import type { ReleaseTrainCadence, ReleaseVersionScheme } from '@/generated/prisma/enums';
import {
  ReleaseTrainCalendarVersionCollisionError,
  ReleaseTrainScheduleUnboundedError,
} from './errors';

// A release train's date arithmetic (Story MOTIR-7138 · MOTIR-13852), with no database
// in it, so a create, an edit, a top-up and the hourly job step dates the same way.
//
// A DAY IS A `YYYY-MM-DD` STRING: a calendar day in the train's own timezone, never an
// instant. It is stepped in UTC, where every day is 24 hours long, so a daylight-saving
// change inside the train's zone cannot move a release to another day. Days of that form
// also sort as text.

/** How many upcoming releases a train keeps on the calendar. */
export const UPCOMING_RELEASES = 3;
/** Steps walked from the anchor before the schedule is called unreachable. */
export const MAX_SCHEDULE_STEPS = 1_000;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface Cadence {
  cadence: ReleaseTrainCadence;
  /** N of `every_n_weeks`; null on every other cadence. */
  cadenceWeeks: number | null;
}

export interface ScheduleSpec extends Cadence {
  /** The train's next release date: the anchor every release is counted from. */
  nextReleaseDate: string;
  versionScheme: ReleaseVersionScheme;
  /** The version a semantic or free-name train carries; null on `calendar`. */
  version: string | null;
}

export interface DatedRelease {
  releaseDate: string;
  version: string;
}

/** The date a `@db.Date` column holds, as its calendar day. */
export function dayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** A calendar day as the value a `@db.Date` column takes. */
export function dateOf(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

/** Is this a real calendar day written `YYYY-MM-DD`? 2027-02-30 is not. */
export function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = dateOf(value);
  // Year 0 is a JavaScript year and not a PostgreSQL one.
  return !Number.isNaN(date.getTime()) && dayOf(date) === value && date.getUTCFullYear() > 0;
}

/** The calendar version of a day: its year and month, `YYYY.MM`. */
export function calendarVersion(day: string): string {
  return day.slice(0, 7).replace('-', '.');
}

/** The version a release on this day carries. */
export function versionFor(
  spec: Pick<ScheduleSpec, 'versionScheme' | 'version'>,
  day: string,
): string {
  return spec.versionScheme === 'calendar' ? calendarVersion(day) : (spec.version ?? '');
}

/**
 * The day `steps` cadences after the anchor, or null past the year 9999. Counted from the
 * anchor each time, so a month that is too short clamps its own release to its last day
 * and the following months keep the anchor's day: 31 January, 28 February, 31 March.
 */
export function stepFrom(anchor: string, { cadence, cadenceWeeks }: Cadence, steps: number) {
  const [year, month, dayOfMonth] = anchor.split('-').map(Number) as [number, number, number];
  let date: Date;
  if (cadence === 'monthly' || cadence === 'quarterly') {
    const months = month - 1 + steps * (cadence === 'monthly' ? 1 : 3);
    const lastDay = new Date(Date.UTC(year, months + 1, 0)).getUTCDate();
    date = new Date(Date.UTC(year, months, Math.min(dayOfMonth, lastDay)));
  } else {
    const weeks = cadence === 'weekly' ? 1 : (cadenceWeeks ?? 1);
    date = new Date(dateOf(anchor).getTime() + steps * weeks * 7 * DAY_MS);
  }
  return date.getUTCFullYear() <= 9999 ? dayOf(date) : null;
}

/** Could two releases of this cadence ever fall in one month? Five weeks outlast a month. */
function sharesMonths({ cadence, cadenceWeeks }: Cadence): boolean {
  return cadence === 'weekly' || (cadence === 'every_n_weeks' && (cadenceWeeks ?? 1) < 5);
}

/**
 * Refuse a calendar-scheme cadence that puts two releases in one month sooner or later,
 * naming the first two of its dates that do. It reads the cadence and never only the
 * three releases being scheduled, so a top-up months later meets nothing new.
 */
export function assertDistinctCalendarVersions(spec: ScheduleSpec): void {
  if (spec.versionScheme !== 'calendar' || !sharesMonths(spec)) return;
  let first = spec.nextReleaseDate;
  for (let step = 1; step <= MAX_SCHEDULE_STEPS; step += 1) {
    const second = stepFrom(spec.nextReleaseDate, spec, step);
    if (second === null) break;
    if (calendarVersion(first) === calendarVersion(second)) {
      throw new ReleaseTrainCalendarVersionCollisionError(calendarVersion(first), first, second);
    }
    first = second;
  }
}

/** Refuse an upcoming calendar version that a release that has gone out already carries. */
export function assertNotGoneOut(
  spec: ScheduleSpec,
  upcoming: readonly DatedRelease[],
  goneOut: readonly DatedRelease[],
): void {
  if (spec.versionScheme !== 'calendar') return;
  for (const { version, releaseDate } of upcoming) {
    const earlier = goneOut.find((release) => release.version === version);
    if (earlier) {
      throw new ReleaseTrainCalendarVersionCollisionError(
        version,
        earlier.releaseDate,
        releaseDate,
      );
    }
  }
}

/**
 * The next `count` releases the schedule gives: walked from the anchor by the cadence,
 * after the latest release that has gone out, past every day in `taken`.
 */
export function upcomingReleases(
  spec: ScheduleSpec,
  {
    goneOut = [],
    taken = [],
    count = UPCOMING_RELEASES,
  }: { goneOut?: readonly DatedRelease[]; taken?: readonly string[]; count?: number } = {},
): DatedRelease[] {
  const lastOut = goneOut.reduce((last, r) => (r.releaseDate > last ? r.releaseDate : last), '');
  const held = new Set(taken);
  const found: DatedRelease[] = [];
  for (let step = 0; found.length < count; step += 1) {
    const day = step < MAX_SCHEDULE_STEPS ? stepFrom(spec.nextReleaseDate, spec, step) : null;
    if (day === null) throw new ReleaseTrainScheduleUnboundedError(spec.nextReleaseDate);
    if (day > lastOut && !held.has(day)) {
      found.push({ releaseDate: day, version: versionFor(spec, day) });
    }
  }
  return found;
}
