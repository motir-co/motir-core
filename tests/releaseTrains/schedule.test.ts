// MOTIR-13852 — the schedule arithmetic, with no database.
import { describe, expect, it } from 'vitest';
import {
  ReleaseTrainCalendarVersionCollisionError,
  ReleaseTrainScheduleUnboundedError,
} from '@/lib/releaseTrains/errors';
import {
  assertDistinctCalendarVersions,
  assertNotGoneOut,
  dateOf,
  dayOf,
  isDay,
  stepFrom,
  upcomingReleases,
  versionFor,
  type ScheduleSpec,
} from '@/lib/releaseTrains/schedule';

const spec = (over: Partial<ScheduleSpec> = {}): ScheduleSpec => ({
  nextReleaseDate: '2026-11-03',
  cadence: 'monthly',
  cadenceWeeks: null,
  versionScheme: 'calendar',
  version: null,
  ...over,
});
const days = (s: ScheduleSpec, options?: Parameters<typeof upcomingReleases>[1]) =>
  upcomingReleases(s, options).map((r) => r.releaseDate);
/** What the collision check throws, or null. */
function collision(s: ScheduleSpec) {
  try {
    assertDistinctCalendarVersions(s);
    return null;
  } catch (err) {
    expect(err).toBeInstanceOf(ReleaseTrainCalendarVersionCollisionError);
    const { version, firstDate, secondDate } = err as ReleaseTrainCalendarVersionCollisionError;
    return { version, firstDate, secondDate };
  }
}

describe('a calendar day', () => {
  it.each(['2026-11-03', '2028-02-29', '0001-01-01', '9999-12-31'])('%s is one', (day) => {
    expect(isDay(day)).toBe(true);
    expect(dayOf(dateOf(day))).toBe(day);
  });

  it.each(['2027-02-29', '2026-13-01', '2026-00-10', '0000-01-01', '2026-1-1', '', 'soon'])(
    '%j is not one',
    (day) => expect(isDay(day)).toBe(false),
  );

  it.each([null, undefined, 20261103, new Date()])('a value that is not text is not one', (day) =>
    expect(isDay(day)).toBe(false),
  );
});

describe('the cadences', () => {
  it.each([
    ['weekly', null, ['2026-11-03', '2026-11-10', '2026-11-17']],
    ['every_n_weeks', 6, ['2026-11-03', '2026-12-15', '2027-01-26']],
    ['monthly', null, ['2026-11-03', '2026-12-03', '2027-01-03']],
    ['quarterly', null, ['2026-11-03', '2027-02-03', '2027-05-03']],
  ] as const)('%s', (cadence, cadenceWeeks, expected) => {
    expect(days(spec({ cadence, cadenceWeeks, versionScheme: 'semantic', version: '1' }))).toEqual(
      expected,
    );
  });

  it('clamps to a short month and comes back to the anchor’s day after it', () => {
    expect(days(spec({ nextReleaseDate: '2027-01-31' }))).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
    ]);
    expect(stepFrom('2028-01-31', spec(), 1)).toBe('2028-02-29');
    expect(stepFrom('2026-11-30', spec({ cadence: 'quarterly' }), 1)).toBe('2027-02-28');
  });

  it('keeps the day across a daylight-saving change', () => {
    // 28 March 2027 is when Europe moves its clocks; 7 November 2027 is New York's.
    expect(days(spec({ cadence: 'weekly', nextReleaseDate: '2027-03-21' }))).toEqual([
      '2027-03-21',
      '2027-03-28',
      '2027-04-04',
    ]);
    expect(stepFrom('2027-10-31', spec({ cadence: 'weekly' }), 1)).toBe('2027-11-07');
  });

  it('has no day past the year 9999', () => {
    expect(stepFrom('9999-12-01', spec(), 1)).toBeNull();
  });
});

describe('the versions', () => {
  it('reads the calendar version off the release date, and any other off the train', () => {
    expect(versionFor(spec(), '2027-01-03')).toBe('2027.01');
    expect(versionFor(spec(), '2027-01-29')).toBe('2027.01');
    expect(versionFor(spec({ versionScheme: 'semantic', version: '2.4.0' }), '2027-01-03')).toBe(
      '2.4.0',
    );
    expect(upcomingReleases(spec({ versionScheme: 'free_name', version: 'Aurora' }))).toEqual([
      { releaseDate: '2026-11-03', version: 'Aurora' },
      { releaseDate: '2026-12-03', version: 'Aurora' },
      { releaseDate: '2027-01-03', version: 'Aurora' },
    ]);
  });
});

describe('two releases in one month', () => {
  it.each([
    ['weekly', null, '2027-01-20', '2027.01', '2027-01-20', '2027-01-27'],
    // The first pair is the next one along, not the anchor's own month.
    ['weekly', null, '2027-01-31', '2027.02', '2027-02-07', '2027-02-14'],
    ['every_n_weeks', 1, '2027-01-20', '2027.01', '2027-01-20', '2027-01-27'],
    ['every_n_weeks', 2, '2026-11-03', '2026.11', '2026-11-03', '2026-11-17'],
    ['every_n_weeks', 3, '2027-01-25', '2027.03', '2027-03-08', '2027-03-29'],
    // None of the first three share one: it is the cadence that is refused.
    ['every_n_weeks', 4, '2027-01-10', '2027.05', '2027-05-02', '2027-05-30'],
  ] as const)('%s %s from %s is refused', (cadence, cadenceWeeks, from, version, first, second) => {
    expect(collision(spec({ cadence, cadenceWeeks, nextReleaseDate: from }))).toEqual({
      version,
      firstDate: first,
      secondDate: second,
    });
  });

  it.each([
    ['every_n_weeks', 5],
    ['every_n_weeks', 52],
    ['monthly', null],
    ['quarterly', null],
  ] as const)('%s %s never meets it', (cadence, cadenceWeeks) => {
    const s = spec({ cadence, cadenceWeeks, nextReleaseDate: '2027-01-31' });
    expect(collision(s)).toBeNull();
    const versions = upcomingReleases(s, { count: 120 }).map((r) => r.version);
    expect(new Set(versions).size).toBe(120);
  });

  it('does not concern a version that is not read off the date', () => {
    expect(
      collision(spec({ cadence: 'weekly', versionScheme: 'semantic', version: '1' })),
    ).toBeNull();
  });

  it('is not met when the dates run out first', () => {
    expect(
      collision(spec({ cadence: 'every_n_weeks', cadenceWeeks: 4, nextReleaseDate: '9999-12-20' })),
    ).toBeNull();
  });

  it('counts a release that has gone out', () => {
    const out = [{ releaseDate: '2026-11-03', version: '2026.11' }];
    const s = spec({ nextReleaseDate: '2026-11-20' });
    expect(() => assertNotGoneOut(s, upcomingReleases(s, { goneOut: out }), out)).toThrowError(
      expect.objectContaining({
        version: '2026.11',
        firstDate: '2026-11-03',
        secondDate: '2026-11-20',
      }),
    );
    assertNotGoneOut(spec(), upcomingReleases(spec(), { goneOut: out }), out);
    const named = spec({ versionScheme: 'free_name', version: '2026.11' });
    assertNotGoneOut(named, upcomingReleases(named), out);
  });
});

describe('the next releases', () => {
  const out = [
    { releaseDate: '2026-11-03', version: '2026.11' },
    { releaseDate: '2026-10-03', version: '2026.10' },
  ];

  it('start after the latest one that has gone out', () => {
    expect(upcomingReleases(spec(), { goneOut: out })).toEqual([
      { releaseDate: '2026-12-03', version: '2026.12' },
      { releaseDate: '2027-01-03', version: '2027.01' },
      { releaseDate: '2027-02-03', version: '2027.02' },
    ]);
  });

  it('step over the days already taken, and add only as many as asked', () => {
    expect(days(spec(), { taken: ['2026-11-03', '2027-01-03'], count: 1 })).toEqual(['2026-12-03']);
    expect(days(spec(), { count: 0 })).toEqual([]);
  });

  it('are refused when the anchor is too far behind, and when the dates run out', () => {
    const late = [{ releaseDate: '2100-01-01', version: 'x' }];
    expect(() => days(spec({ cadence: 'weekly' }), { goneOut: late })).toThrowError(
      ReleaseTrainScheduleUnboundedError,
    );
    expect(() => days(spec({ nextReleaseDate: '9999-11-03' }))).toThrowError(
      expect.objectContaining({ nextReleaseDate: '9999-11-03' }),
    );
    expect(() => days(spec({ cadence: 'every_n_weeks', cadenceWeeks: 2_147_483_647 }))).toThrow(
      ReleaseTrainScheduleUnboundedError,
    );
  });
});
