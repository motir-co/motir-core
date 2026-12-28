// What Motir says about an app it took down at its expiry (Story MOTIR-8365, MOTIR-13402):
// how long the app was kept for and how that time is worded. Where its plan action leads is
// `CHOOSE_PLAN_HREF` (lib/settings/choosePlanHref.ts), the one destination for that action.
// The expired page at the app's address and the app's own surface in project settings both
// read these, so the two cannot say different things about one app.

const HOUR_MS = 60 * 60 * 1000;

/**
 * The whole hours an app was kept for: from the moment its build was claimed to the moment it
 * was due to be taken down. Never less than one, so a figure is always sayable.
 */
export function expiredAppKeptForHours(record: { claimedAt: Date; keptUntil: Date }): number {
  const keptMs = record.keptUntil.getTime() - record.claimedAt.getTime();
  return Math.max(1, Math.floor(keptMs / HOUR_MS));
}

/** The kept-for time as it is said: whole days as days, anything else in hours, never rounded up. */
export function expiredAppDuration(keptForHours: number): { unit: 'days' | 'hours'; n: number } {
  return keptForHours % 24 === 0
    ? { unit: 'days', n: keptForHours / 24 }
    : { unit: 'hours', n: keptForHours };
}

/**
 * The app is gone, or is being taken down: its key, its hosting and its database are released
 * with it, so nothing may be asked of it from the moment the release begins.
 */
export function isAppTakenDown(record: {
  releaseStartedAt: Date | null;
  expiredAt: Date | null;
}): boolean {
  return record.expiredAt !== null || record.releaseStartedAt !== null;
}
