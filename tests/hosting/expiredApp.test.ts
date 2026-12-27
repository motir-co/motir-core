// MOTIR-13404 — what Motir says about an app it took down at its expiry, as the expired page at
// the app's address and the app's own surface both read it: the hours it was kept for, how that
// time is worded, and where the plan action leads.
import { describe, expect, it } from 'vitest';
import {
  EXPIRED_APP_CHOOSE_PLAN_PATH,
  expiredAppDuration,
  expiredAppKeptForHours,
} from '@/lib/hosting/expiredApp';

const CLAIMED = new Date('2026-11-24T09:15:00.000Z');
const HOUR = 3_600_000;
const kept = (ms: number) =>
  expiredAppKeptForHours({ claimedAt: CLAIMED, keptUntil: new Date(CLAIMED.getTime() + ms) });

describe('the hours an app was kept for', () => {
  it.each([
    [30 * 24 * HOUR, 720],
    [36 * HOUR + 59 * 60_000, 36],
    [HOUR, 1],
    [10 * 60_000, 1],
    [0, 1],
    [-5 * HOUR, 1],
  ])('%i ms reads %i whole hours, never under one', (ms, hours) => {
    expect(kept(ms)).toBe(hours);
  });
});

describe('how the kept-for time is said', () => {
  it.each([
    [720, { unit: 'days', n: 30 }],
    [24, { unit: 'days', n: 1 }],
    [36, { unit: 'hours', n: 36 }],
    [1, { unit: 'hours', n: 1 }],
    [25, { unit: 'hours', n: 25 }],
  ] as const)('%i hours reads %j, never rounded up to a day', (hours, said) => {
    expect(expiredAppDuration(hours)).toEqual(said);
  });
});

it('sends Choose a plan to the plan and billing settings', () => {
  expect(EXPIRED_APP_CHOOSE_PLAN_PATH).toBe('/settings/organization/billing');
});
