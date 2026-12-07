// E2E: Google OAuth golden path — intercepted at the HTTP boundary.
//
// @smoke — second of two specs in Story 1.1's E2E suite.
//
// What's mocked:
//   - The browser-side hop to https://accounts.google.com/o/oauth2/v2/auth
//     is intercepted by Playwright's page.route() and 302'd to
//     /api/auth/callback/google?code=...&state=... (state echoed back
//     verbatim because Better-Auth's callback verifies it).
//   - The server-side token exchange to https://oauth2.googleapis.com/token
//     is intercepted by an undici MockAgent installed in instrumentation.ts
//     (enabled by E2E_TEST_OAUTH=1, which the playwright config injects
//     into the dev server's env). The mock returns a synthetic id_token
//     whose JWT payload Better-Auth's google provider decodes (no
//     signature check on this code path) to extract sub/email/name.
//
// What's NOT mocked:
//   - Better-Auth's full callback handler, account-linking logic,
//     user/account/session writes — all run against the real Postgres.
//
// Two synthetic users used in three parts:
//   - GOOGLE_USER_EMAIL / GOOGLE_USER_SUB: a Google-first user. Parts 1
//     (sign-up via Google) and 2 (sign-in via Google returns same row).
//   - EMAIL_FIRST_EMAIL / EMAIL_FIRST_PASSWORD: a credentials-first user.
//     Part 3 exercises the auto-link direction — email/password signup
//     then later Google sign-in with the same email links into the
//     existing User, promotes emailVerified to true, and the User ends
//     up with both credential and google Account rows.
//
// Reverse direction (Google-first then email/password) is intentionally
// NOT exercised here — OAuth-only users have no credential Account row
// with a password hash, so credential sign-in returns INVALID_PASSWORD.
// Flagged in the PR body as a future Subtask.

import { writeFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { resetDatabase, db } from './_helpers/db-reset';
import { isLandedWorkbenchUrl } from './_helpers/workbench-landing';

// See the matching note in auth-credentials.spec.ts — the smoke
// dashboard's POST-form sign-out returns 415, so we drop the session
// cookie instead. Better-Auth's session lives in a cookie only.
async function signOut(page: Page): Promise<void> {
  await page.context().clearCookies();
}

// See auth-credentials.spec.ts for the rationale (Finding #17). The
// post-1.3.4 dashboard no longer renders the `<strong>{email}</strong>`
// session-debug dump; the top-nav Account menu popover is the durable
// equivalent for proving "I'm signed in as this email."
async function assertSignedInAs(page: Page, email: string): Promise<void> {
  const accountMenuTrigger = page.getByRole('button', { name: 'Account menu' });
  await expect(accountMenuTrigger).toBeVisible();
  await accountMenuTrigger.click();
  const accountPopover = page.locator('[data-state=open]').filter({ hasText: 'Sign out' });
  await expect(accountPopover).toContainText(email);
  await page.keyboard.press('Escape');
  await expect(accountPopover).not.toBeVisible();
}

const TEST_USER_PATH = process.env['E2E_TEST_OAUTH_USER_PATH'] ?? '/tmp/motir-test-oauth-user.json';

const GOOGLE_USER_EMAIL = 'google-e2e@example.com';
const GOOGLE_USER_SUB = 'google-sub-001';
const GOOGLE_USER_NAME = 'Google E2E User';

const EMAIL_FIRST_EMAIL = 'email-first-e2e@example.com';
const EMAIL_FIRST_PASSWORD = 'email-first-password-123';
const EMAIL_FIRST_SUB = 'google-sub-002';

// Writes the synthetic user profile that the dev server's mock token
// endpoint will return on the next exchange. Each step that triggers a
// Google sign-in must call this beforehand so the mock returns the right
// identity for that step.
async function setSyntheticGoogleUser(profile: {
  sub: string;
  email: string;
  name: string;
}): Promise<void> {
  await writeFile(TEST_USER_PATH, JSON.stringify({ ...profile, emailVerified: true }), 'utf8');
}

// What the consent screen answers: a code (the person approved), or the
// OAuth 2.0 `error=access_denied` redirect a person pressing Cancel produces
// (RFC 6749 §4.1.2.1). A test flips it before pressing the button.
let googleConsentAnswer: 'approve' | 'deny' = 'approve';

// Intercept the browser's hop to accounts.google.com and 302 it directly
// back to Better-Auth's callback. The `state` query param MUST be echoed
// back unchanged — Better-Auth verifies it to prevent CSRF.
async function installGoogleAuthorizeIntercept(page: Page, baseURL: string): Promise<void> {
  await page.route('**/accounts.google.com/**', async (route) => {
    const url = new URL(route.request().url());
    const state = url.searchParams.get('state') ?? '';
    // ⚠️ THE FALLBACK ORIGIN IS THE LANE'S, not a literal (MOTIR-4137). Better-Auth
    // always sends `redirect_uri`, so this arm is a guard rather than a path — but a
    // hard-coded `:3000` is right for exactly one lane, and a spec promoted into
    // another inherits a callback pointing at a port nothing listens on. That is the
    // failure that took `main` off deploy for 13 hours.
    const redirectUri =
      url.searchParams.get('redirect_uri') ??
      new URL('/api/auth/callback/google', baseURL).toString();
    const callback = new URL(redirectUri);
    if (googleConsentAnswer === 'deny') {
      callback.searchParams.set('error', 'access_denied');
    } else {
      callback.searchParams.set('code', `mock-auth-code-${Date.now()}`);
      callback.searchParams.set('scope', 'openid email profile');
    }
    callback.searchParams.set('state', state);
    await route.fulfill({
      status: 302,
      headers: { location: callback.toString() },
      body: '',
    });
  });
}

test.beforeEach(async ({ page, baseURL }) => {
  googleConsentAnswer = 'approve';
  await resetDatabase();
  await installGoogleAuthorizeIntercept(page, baseURL!);
});

test.afterAll(async () => {
  await db.$disconnect();
});

test('@smoke Google OAuth happy path + email-first auto-link', async ({ page }) => {
  // --- Part 1: brand-new Google sign-up via /sign-up.
  await setSyntheticGoogleUser({
    sub: GOOGLE_USER_SUB,
    email: GOOGLE_USER_EMAIL,
    name: GOOGLE_USER_NAME,
  });

  await page.goto('/sign-up');
  await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
  // ⚠️ THE GOOGLE BUTTON LANDS ON THE ENTRANCE FROM THIS PAGE (MOTIR-4871), and
  // it does so for the same reason the credential button does: `SignUpCard`
  // resolves ONE `callbackURL` with `isRegistration: true` and hands it to both.
  // The `/sign-in` copies of this button below still land on `/workbench`, which
  // is the assertion that keeps the arm registration-only rather than global.
  //
  // ⚠️ AND IT DOES NOT ASK WHETHER THE ACCOUNT IS NEW. OAuth signs a RETURNING
  // user in silently, so somebody who already has an account and clicks Google
  // on `/sign-up` also arrives at the entrance — the page's intent is taken as
  // the answer, because the button is resolved before the provider replies and
  // nothing on this side knows yet. It is a mild misroute into a surface that
  // works for them (one navigation from the landing), not a broken flow, and
  // narrowing it means resolving the destination AFTER the provider answers —
  // which is a change to the auth callback, not to this card.
  await page.waitForURL('**/onboarding', { timeout: 15_000 });
  await page.goto('/workbench');
  await page.waitForURL(isLandedWorkbenchUrl);
  await assertSignedInAs(page, GOOGLE_USER_EMAIL);

  // Exactly one user row + one google account row in the DB.
  const usersAfterFirst = await db.user.findMany({
    where: { email: GOOGLE_USER_EMAIL },
  });
  expect(usersAfterFirst).toHaveLength(1);
  const firstUserId = usersAfterFirst[0]!.id;
  const accountsAfterFirst = await db.account.findMany({
    where: { userId: firstUserId },
  });
  expect(accountsAfterFirst.map((a) => a.providerId).sort()).toEqual(['google']);

  // --- Part 2: sign out, sign back in via Google → same user row.
  await signOut(page);
  await page.goto('/sign-in');
  await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
  // The Google button carries the HOST PAGE's `callbackURL`, so it lands
  // wherever that page's default points. ⚠️ That used to read "both auth pages
  // point at `/workbench`, so the same button has one destination from either",
  // and MOTIR-4871 falsified the second half: `/sign-up` resolves the entrance
  // now, `/sign-in` still resolves the landing, so the same button has TWO
  // destinations and which one it takes is a property of the page it sits on.
  await page.waitForURL(isLandedWorkbenchUrl, { timeout: 15_000 });
  await assertSignedInAs(page, GOOGLE_USER_EMAIL);

  const usersAfterSecond = await db.user.findMany({
    where: { email: GOOGLE_USER_EMAIL },
  });
  expect(usersAfterSecond).toHaveLength(1);
  expect(usersAfterSecond[0]!.id).toBe(firstUserId);
  // Still just the one google account row — no duplicate.
  const accountsAfterSecond = await db.account.findMany({
    where: { userId: firstUserId },
  });
  expect(accountsAfterSecond).toHaveLength(1);

  // --- Part 3: email-first user signs in via Google with the same email
  //               → Better-Auth auto-links into the existing User row.
  //
  // This part exercises the supported auto-link direction declared by
  // Story 1.1's planner: trustedProviders: ['google'] +
  // requireLocalEmailVerified: false in lib/auth/index.ts. Better-Auth's
  // link-account.mjs guard:
  //
  //   - Provider is trusted (google in trustedProviders) → check passes.
  //   - requireLocalEmailVerified === false → no gate on the local
  //     user.emailVerified column.
  //   - userInfo.emailVerified true (our synthetic Google profile sets
  //     emailVerified: true; real Google always does for accounts.google.com
  //     identities) → linking proceeds.
  //
  // The link inserts a google Account row pointing at the existing
  // email-first userId AND promotes user.emailVerified to true (per
  // link-account.mjs line 48: if the incoming profile is verified and the
  // existing row isn't, set it). After this part, the email-first user
  // can sign in via either credentials or Google and lands on the same
  // identity.
  //
  // The REVERSE direction (Google-first user later using email/password)
  // remains unsupported — OAuth-only users have no credential Account row
  // with a password hash. Flagged in the PR body as a future Subtask.
  await signOut(page);

  // Create the credentials-first user by going through /sign-up.
  await page.goto('/sign-up');
  await page.getByPlaceholder('Email address').fill(EMAIL_FIRST_EMAIL);
  // exact:true — "Continue with Google" is also visible on this page.
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByPlaceholder('Create a password').fill(EMAIL_FIRST_PASSWORD);
  await page.getByRole('button', { name: /^(Create account|Creating account…)$/ }).click();
  // ⚠️ A registration lands on the onboarding ENTRANCE (MOTIR-4871); the
  // helper's contract — leave the caller in the app — is kept by settling
  // there and navigating on.
  await page.waitForURL('**/onboarding');
  await page.goto('/workbench');
  await page.waitForURL(isLandedWorkbenchUrl);

  // Snapshot the email-first user — there should be ONE row with a
  // credential account and emailVerified=false (verification UX is not
  // yet wired; the auto-link below will flip this to true).
  const emailFirstBefore = await db.user.findMany({
    where: { email: EMAIL_FIRST_EMAIL },
  });
  expect(emailFirstBefore).toHaveLength(1);
  const emailFirstUserId = emailFirstBefore[0]!.id;
  expect(emailFirstBefore[0]!.emailVerified).toBe(false);
  const credAccountBefore = await db.account.findMany({
    where: { userId: emailFirstUserId },
  });
  expect(credAccountBefore.map((a) => a.providerId).sort()).toEqual(['credential']);

  // Sign out, then sign in via Google with the SAME email. Expected:
  // Better-Auth links the new google Account row to the existing User,
  // promotes the User's emailVerified to true, lands on the Workbench.
  await signOut(page);
  await setSyntheticGoogleUser({
    sub: EMAIL_FIRST_SUB,
    email: EMAIL_FIRST_EMAIL,
    name: 'Email First E2E',
  });
  await page.goto('/sign-in');
  await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
  await page.waitForURL(isLandedWorkbenchUrl, { timeout: 15_000 });
  await assertSignedInAs(page, EMAIL_FIRST_EMAIL);

  // DB shape after auto-link:
  //   - Still exactly one User row for this email (no duplicate signup).
  //   - That User's id matches the one created during email/password sign-up.
  //   - emailVerified is now true (promoted by Better-Auth on the link).
  //   - Two Account rows on this userId: credential AND google.
  const emailFirstAfter = await db.user.findMany({
    where: { email: EMAIL_FIRST_EMAIL },
  });
  expect(emailFirstAfter).toHaveLength(1);
  expect(emailFirstAfter[0]!.id).toBe(emailFirstUserId);
  expect(emailFirstAfter[0]!.emailVerified).toBe(true);

  const accountsAfter = await db.account.findMany({
    where: { userId: emailFirstUserId },
  });
  expect(accountsAfter.map((a) => a.providerId).sort()).toEqual(['credential', 'google']);
});

// MOTIR-12629 — a failed Google sign-in comes back to the Motir page it started
// from, with that page's own message and its `next`, instead of Better-Auth's
// bare `/api/auth/error` page. The button names the page as `errorCallbackURL`;
// Better-Auth appends `?error=<code>`.
test('cancelling Google returns to /sign-in or /sign-up with its message and next', async ({
  page,
}) => {
  googleConsentAnswer = 'deny';

  await page.goto('/sign-in?next=%2Fsettings%2Faccount');
  await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
  await page.waitForURL(
    (url) => url.pathname === '/sign-in' && url.searchParams.get('error') === 'access_denied',
    { timeout: 15_000 },
  );
  expect(new URL(page.url()).searchParams.get('next')).toBe('/settings/account');
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: "Google sign-in didn't complete. Try again, or use email." }),
  ).toBeVisible();

  await page.goto('/sign-up?next=%2Fonboarding');
  await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
  await page.waitForURL(
    (url) => url.pathname === '/sign-up' && url.searchParams.get('error') === 'access_denied',
    { timeout: 15_000 },
  );
  expect(new URL(page.url()).searchParams.get('next')).toBe('/onboarding');
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: "Google sign-up didn't complete. Try again, or use email." }),
  ).toBeVisible();

  // Nothing was created by a consent that never finished.
  expect(await db.user.count()).toBe(0);
});

test('a suspended account that uses Google reads that it is suspended', async ({ page }) => {
  await setSyntheticGoogleUser({
    sub: GOOGLE_USER_SUB,
    email: GOOGLE_USER_EMAIL,
    name: GOOGLE_USER_NAME,
  });
  // The account exists (a first Google sign-up), then an operator suspends it.
  await page.goto('/sign-up');
  await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
  await page.waitForURL('**/onboarding', { timeout: 15_000 });
  await signOut(page);
  await db.user.update({
    where: { email: GOOGLE_USER_EMAIL },
    data: { suspendedAt: new Date(), suspendedReason: 'e2e' },
  });

  await page.goto('/sign-in');
  await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
  await page.waitForURL(
    (url) => url.pathname === '/sign-in' && url.searchParams.get('error') === 'ACCOUNT_SUSPENDED',
    { timeout: 15_000 },
  );
  await expect(
    page
      .getByRole('alert')
      .filter({
        hasText: 'This account has been suspended. Contact support if you think this is a mistake.',
      }),
  ).toBeVisible();
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: "Google sign-in didn't complete. Try again, or use email." }),
  ).toHaveCount(0);
});
