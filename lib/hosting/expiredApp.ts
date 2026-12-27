// What Motir says about an app it took down at its expiry (Story MOTIR-8365, MOTIR-13402):
// how long the app was kept for, how that time is worded, and where its plan action leads.
// The expired page at the app's address and the app's own surface in project settings both
// read these, so the two cannot say different things about one app.

const HOUR_MS = 60 * 60 * 1000;

/** Where an expired app's **Choose a plan** leads: Motir's plan and billing settings. */
export const EXPIRED_APP_CHOOSE_PLAN_PATH = '/settings/organization/billing';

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
