/**
 * Where a failed or cancelled social sign-in sends the person, and what the page
 * they land on says about it (MOTIR-12629).
 *
 * Better-Auth's OAuth callback answers every failure — the person pressing
 * Cancel on Google's consent screen (`error=access_denied`), an invalid code, a
 * refused session — with a redirect to the sign-in request's `errorCallbackURL`,
 * appending `?error=<code>&error_description=<text>`. With no
 * `errorCallbackURL` it falls back to `onAPIError.errorURL`, and with neither to
 * its own `<baseURL>/error` page, which has no way back into Motir. So the button
 * names the page the person started from, with the query it carried — `next`,
 * `draft`, the OAuth hand-off — so the retry lands where the first attempt would
 * have.
 *
 * Pure and client-safe: it imports nothing from the server.
 */

import { ACCOUNT_SUSPENDED_CODE } from '@/lib/auth/accountSuspendedCode';

/** The two pages a social sign-in starts from, and so returns to on failure. */
export const SIGN_IN_PATH = '/sign-in';
export const SIGN_UP_PATH = '/sign-up';

/** The query parameters Better-Auth's callback appends on its error redirect. */
const OAUTH_ERROR_PARAMS = ['error', 'error_description'] as const;

/**
 * The code `assertAccountNotSuspended` refuses a session with. Better-Auth's
 * callback forwards an `APIError`'s `body.code` verbatim as `?error=`, so a
 * suspended person arrives with exactly this value. It IS the shared constant
 * (`lib/auth/accountSuspendedCode.ts`, MOTIR-12630), never a second spelling of
 * it, so the redirect and the in-page refusals cannot drift apart.
 */
export const ACCOUNT_SUSPENDED_ERROR_CODE = ACCOUNT_SUSPENDED_CODE;

/**
 * The root-relative URL Better-Auth should send a failed social sign-in back to:
 * `pathname` with the page's own query, minus any `error` / `error_description`
 * an earlier failure left there — Better-Auth appends its own, and a second
 * `error` would leave the page reading the stale first one.
 */
export function oauthErrorCallbackURL(
  pathname: string,
  searchParams: Pick<URLSearchParams, 'toString'>,
): string {
  const query = new URLSearchParams(searchParams.toString());
  for (const param of OAUTH_ERROR_PARAMS) query.delete(param);
  const search = query.toString();
  return search ? `${pathname}?${search}` : pathname;
}

/**
 * The `auth` message key a sign-in or sign-up page shows for the `?error=` it was
 * sent back with: the account-suspended message for a suspended account, the
 * page's own "did not finish" message for every other failure, and nothing when
 * there was no failure.
 */
export function oauthErrorMessageKey<K extends string>(
  error: string | null,
  incompleteKey: K,
): K | 'accountSuspended' | null {
  if (!error) return null;
  return error === ACCOUNT_SUSPENDED_ERROR_CODE ? 'accountSuspended' : incompleteKey;
}
