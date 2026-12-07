/**
 * The ONE spelling of the suspended-account refusal, shared by the server that
 * raises it and every sign-in surface that reads it (MOTIR-1167, MOTIR-12630).
 *
 * `assertAccountNotSuspended` (`lib/auth/accountSuspension.ts`) throws it from
 * `session.create`, the seam every way in funnels through: the password step,
 * a passkey, each of the three two-factor codes, Google, the device grant. The
 * refusal therefore reaches the CLIENT through as many endpoints as there are
 * ways in, and each surface used to decide on its own whether to look for it —
 * only the password step did, so a suspended person with a valid passkey read
 * "no passkey matched", and one suspended before the code read "that code didn't
 * match". This module is what lets them all ask the same question.
 *
 * It is a separate file from `accountSuspension.ts` on purpose: that one reads
 * the user row through a repository and must never be bundled into a client
 * component. This one holds a string and a predicate and is safe on both sides.
 *
 * Distinguishing this refusal enumerates nothing: the guard runs only after the
 * credential (password, passkey assertion or second-factor code) has verified,
 * so the code reaches nobody who has not just proved they own the account.
 */
export const ACCOUNT_SUSPENDED_CODE = 'ACCOUNT_SUSPENDED';

/**
 * Whether a Better-Auth client error is the suspended-account refusal.
 *
 * Takes `unknown` because every client call types its error differently, and
 * some (a transport failure) carry no `code` at all — those are not this.
 */
export function isAccountSuspendedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  return (error as { code: unknown }).code === ACCOUNT_SUSPENDED_CODE;
}
