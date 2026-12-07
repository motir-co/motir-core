// E2E: a person goes from Motir Gateway's website to Motir and back, in a real
// browser (Story MOTIR-12632 · Subtask MOTIR-12646). Every case except the
// recorded walk, which is `acceptance-gateway-sign-in.spec.ts`.
//
// The gateway's real website does not exist yet: a stand-in
// (`_helpers/gateway-site-stand-in.ts`) plays it, on 127.0.0.1 so its cookies
// are not Motir's. It exchanges each code on ITS server, as the gateway will, so
// a callback that shows "exchange 200" and the person's account proves the code
// worked. Nothing of Motir's sign-in, account read or callback is stubbed; only
// Google is stood in for, the way `auth-google.spec.ts` does it.
//
// "Nothing else appeared" is proven from the main frame's whole trail of
// addresses (`Trail`), and "no page was fetched ahead" from the stand-in's count
// of codes per request. Every wait is an address, a response or something shown
// on the page; there is no timer.

import { writeFile } from 'node:fs/promises';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { createTestPerson } from './_helpers/testPerson';
import { extractResetUrl, waitForEmail } from './_helpers/email-capture';
import { addVirtualAuthenticator, type VirtualAuthenticator } from './_helpers/webauthn';
import { secondsLeftInWindow, totpFromSetupKey } from './_helpers/totp';
import { startGatewaySiteStandIn, type GatewaySiteStandIn } from './_helpers/gateway-site-stand-in';
import {
  CALLBACK_PATH,
  Trail,
  expectArrivedWithCode,
  expectArrivedWithError,
  expectOnlyMotirPaths,
  pressContinue,
  shownAccount,
  signInWithPassword,
  signOutOfMotir,
  signUpWithPassword,
  suspendFromConsole,
  watchBrowserReceipts,
} from './_helpers/gateway-journey';
import { createTestWorkspace } from '../fixtures/workspaceFixtures';
import { ORGANIZATION_ROLE } from '@/lib/organizations/roles';
import enMessages from '@/messages/en.json';

const PASSWORD = 'gateway-e2e-password-123';
const AUTHORIZE = '/api/auth/oauth2/authorize';
/** The pages a password sign-in may show on Motir, and nothing else. */
const PASSWORD_PAGES = [AUTHORIZE, '/sign-in'];

let site: GatewaySiteStandIn;
let motir: string;

test.beforeAll(async ({}, info) => {
  motir = info.project.use.baseURL!;
  site = await startGatewaySiteStandIn(motir);
});
test.afterAll(async () => {
  await site.stop();
  await db.$disconnect();
  await adminDb.$disconnect();
});
test.beforeEach(async ({ context }) => {
  await resetDatabase();
  await context.clearCookies();
});

/** A person with a password and an org they own. */
async function personWithOrg(email: string, name = 'Ada Lovelace') {
  const person = await createTestPerson({ email, password: PASSWORD, name });
  const { workspace } = await createTestWorkspace({ ownerUserId: person.id, name: `${name} Org` });
  return { ...person, organizationId: workspace.organizationId };
}

/** Platform staff signed in to Motir in a SECOND browser context. */
async function staffWindow(browser: Browser) {
  const staff = await createTestPerson({
    email: 'gateway-staff@example.com',
    password: PASSWORD,
    name: 'Staff',
  });
  await adminDb.user.update({ where: { id: staff.id }, data: { platformRole: 'operator' } });
  const context = await browser.newContext({ baseURL: motir });
  const page = await context.newPage();
  await page.goto('/sign-in');
  await signInWithPassword(page, staff.email, PASSWORD);
  await page.waitForURL((url) => !url.pathname.startsWith('/sign-in'));
  return { page, close: () => context.close() };
}

async function signInThroughGateway(page: Page, email: string, trail?: Trail) {
  const state = await pressContinue(page, site, trail);
  await page.waitForURL((url) => url.pathname === '/sign-in');
  await signInWithPassword(page, email, PASSWORD);
  await expectArrivedWithCode(page, site, state);
  return state;
}

test.describe('Continue with Motir from the gateway', () => {
  test('sign in by password: the callback, a working code, and nothing else on the way', async ({
    page,
  }) => {
    const ada = await personWithOrg('gw-password@example.com');
    const trail = new Trail(page);
    const receipts = watchBrowserReceipts(page);
    await signInThroughGateway(page, ada.email, trail);
    const account = await shownAccount(page);
    expect(account.email).toBe(ada.email);
    expect(account.name).toBe('Ada Lovelace');
    expect(account.orgs).toEqual([
      { name: 'Ada Lovelace Org', role: 'owner', canManageBilling: true },
    ]);
    expectOnlyMotirPaths(trail, motir, PASSWORD_PAGES);

    // The secret and the tokens stayed on the stand-in's server, through a
    // renewal and a revoke too.
    await page.getByRole('button', { name: 'Renew tokens' }).click();
    await expect(page.getByRole('main').getByTestId('gw-renew')).toHaveText('renew 200');
    await page.getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByRole('main').getByTestId('gw-revoke')).toHaveText('revoke 200');
    expect(site.secrets().length).toBeGreaterThanOrEqual(5);
    expect(receipts.leaked(site.secrets())).toEqual([]);
  });

  test('already signed in to Motir: straight back with a code, no Motir page', async ({ page }) => {
    const ada = await personWithOrg('gw-instant@example.com');
    await signInThroughGateway(page, ada.email);
    const trail = new Trail(page);
    const state = await pressContinue(page, site, trail);
    await expectArrivedWithCode(page, site, state);
    expectOnlyMotirPaths(trail, motir, []);
  });

  test('a changed redirect address shows Motir’s refused page and is never asked for', async ({
    page,
  }) => {
    const ada = await personWithOrg('gw-redirect@example.com');
    await signInThroughGateway(page, ada.email);
    const asked: string[] = [];
    page.on('request', (r) => asked.push(r.url()));

    for (const changed of [
      'https://elsewhere.example/auth/motir/callback',
      `${site.origin}/somewhere/else`,
    ]) {
      // The gateway's own request, with only the redirect address changed by
      // hand — another host, or another path on the stand-in's origin.
      const last = `changed-${asked.length}-${changed.length}`;
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: 'motir-gateway',
        redirect_uri: changed,
        state: last,
        scope: 'offline_access',
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
        resource: `${motir}/api/gateway`,
      });
      const sentBefore = site.requests.length;
      asked.length = 0;
      await page.goto(`${motir}${AUTHORIZE}?${query.toString()}`);
      await expect(
        page.getByRole('heading', { name: 'This connection request can’t be used' }),
      ).toBeVisible();
      expect(new URL(page.url()).host).toBe(new URL(motir).host);
      expect(asked.filter((u) => u.startsWith(changed))).toEqual([]);
      expect(site.requests.slice(sentBefore)).toEqual([]);
    }
  });

  test('revoke: the account no longer reads, and Motir still knows the person', async ({
    page,
  }) => {
    const ada = await personWithOrg('gw-revoke@example.com');
    await signInThroughGateway(page, ada.email);
    await page.getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByRole('main').getByTestId('gw-revoke')).toHaveText('revoke 200');
    await page.getByRole('button', { name: 'Read account' }).click();
    await expect(page.getByRole('main').getByTestId('gw-account-status')).toHaveText('account 401');
    await page.goto(`${motir}/settings/account`);
    await expect(page).toHaveURL(/\/settings\/account/);
    // …as that person: the browser's own Motir session names them.
    const session = await page.request.get(`${motir}/api/auth/get-session`);
    expect(((await session.json()) as { user?: { email?: string } }).user?.email).toBe(ada.email);
  });

  test('two orgs, a renewal, then a suspension by staff', async ({ page, browser }) => {
    const grace = await createTestPerson({
      email: 'gw-two-orgs@example.com',
      password: PASSWORD,
      name: 'Grace Hopper',
    });
    const first = await createTestWorkspace({ name: 'Admin Org' });
    const second = await createTestWorkspace({ name: 'Member Org' });
    await adminDb.organizationMembership.create({
      data: {
        organizationId: first.workspace.organizationId,
        userId: grace.id,
        role: ORGANIZATION_ROLE.admin,
      },
    });
    await adminDb.organizationMembership.create({
      data: {
        organizationId: second.workspace.organizationId,
        userId: grace.id,
        role: ORGANIZATION_ROLE.member,
      },
    });

    await signInThroughGateway(page, grace.email);
    const orgs = (await shownAccount(page)).orgs;
    expect(orgs).toHaveLength(2);
    const byName = Object.fromEntries(orgs.map((o) => [o.name, o]));
    expect(byName['Admin Org']).toMatchObject({ role: 'admin', canManageBilling: true });
    expect(byName['Member Org']).toMatchObject({ role: 'member', canManageBilling: false });

    await page.getByRole('button', { name: 'Renew tokens' }).click();
    await expect(page.getByRole('main').getByTestId('gw-renew')).toHaveText('renew 200');
    await expect(page.getByRole('main').getByTestId('gw-account-status')).toHaveText('account 200');

    const staff = await staffWindow(browser);
    await suspendFromConsole(staff.page, grace.id, grace.name);
    await staff.close();

    await page.getByRole('button', { name: 'Read account' }).click();
    await expect(page.getByRole('main').getByTestId('gw-account-status')).toHaveText('account 403');
    await expect(page.getByRole('main').getByTestId('gw-account-code')).toHaveText(
      'account_suspended',
    );
    await page.getByRole('button', { name: 'Renew tokens' }).click();
    await expect(page.getByRole('main').getByTestId('gw-renew')).toContainText('renew 400');
    await expect(page.getByRole('main').getByTestId('gw-renew')).toContainText('invalid_grant');

    const state = await pressContinue(page, site);
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await signInWithPassword(page, grace.email, PASSWORD);
    await expectArrivedWithError(page, site, state, 'account_suspended');
  });

  test('sign in by password and an authenticator code; the way back is on the code step too', async ({
    page,
  }) => {
    const ada = await personWithOrg('gw-totp@example.com');
    await signInToMotir(page, ada.email);
    const setupKey = await enrolAuthenticator(page);
    await signOutOfMotir(page.context(), motir);

    const trail = new Trail(page);
    const state = await pressContinue(page, site, trail);
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await signInWithPassword(page, ada.email, PASSWORD);
    await expect(page.getByRole('heading', { name: 'Two-step verification' })).toBeVisible();
    await expectWayBack(page, state);
    if (secondsLeftInWindow() < 3) {
      // A code with under three seconds left can expire between typing and
      // verifying: wait for the next window, measured by the code changing.
      const now = totpFromSetupKey(setupKey);
      await expect.poll(() => totpFromSetupKey(setupKey), { timeout: 5_000 }).not.toBe(now);
    }
    await page.getByRole('textbox', { name: 'Six-digit code' }).fill(totpFromSetupKey(setupKey));
    await page.getByRole('button', { name: 'Verify' }).click();
    await expectArrivedWithCode(page, site, state);
    expect((await shownAccount(page)).email).toBe(ada.email);
    expectOnlyMotirPaths(trail, motir, PASSWORD_PAGES);
  });

  test.describe('with a passkey', () => {
    let authenticator: VirtualAuthenticator;
    test.beforeEach(async ({ context, page }) => {
      authenticator = await addVirtualAuthenticator(context, page);
    });
    test.afterEach(async () => {
      await authenticator.remove();
    });

    test('sign in by passkey with the email left empty: no password or code step', async ({
      page,
    }) => {
      const ada = await personWithOrg('gw-passkey@example.com');
      await signInToMotir(page, ada.email);
      await enrolPasskey(page, '/settings/account/security');
      await signOutOfMotir(page.context(), motir);

      const trail = new Trail(page);
      const state = await pressContinue(page, site, trail);
      await page.waitForURL((url) => url.pathname === '/sign-in');
      await expect(page.getByRole('main').getByPlaceholder('Email address')).toHaveValue('');
      await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
      await expectArrivedWithCode(page, site, state);
      expect((await shownAccount(page)).email).toBe(ada.email);
      expectOnlyMotirPaths(trail, motir, PASSWORD_PAGES);
      expect(trail.all().some((u) => u.includes('two-factor'))).toBe(false);
    });

    test('a member held by their org’s two-factor rule sets it up on Motir’s screen, then lands on the callback', async ({
      page,
    }) => {
      const owner = await personWithOrg('gw-2fa-owner@example.com', 'Org Owner');
      const member = await createTestPerson({
        email: 'gw-2fa-member@example.com',
        password: PASSWORD,
        name: 'Held Member',
      });
      await adminDb.organizationMembership.create({
        data: {
          organizationId: owner.organizationId,
          userId: member.id,
          role: ORGANIZATION_ROLE.member,
        },
      });
      // The rule is a PRECONDITION here, so it is seeded, as
      // `two-factor-enforcement.spec.ts` seeds it where clicking is not the claim.
      await adminDb.organization.update({
        where: { id: owner.organizationId },
        data: { requiresTwoFactor: true },
      });

      const state = await pressContinue(page, site);
      await page.waitForURL((url) => url.pathname === '/sign-in');
      await signInWithPassword(page, member.email, PASSWORD);
      await page.waitForURL('**/two-factor-required**');
      await expect(page.getByRole('main').getByText('Required by Org Owner Org')).toBeVisible();
      await enrolPasskey(page);
      await expect(page.getByRole('heading', { name: "You're all set" })).toBeVisible();
      await page.getByRole('link', { name: /^Continue/ }).click();
      await expectArrivedWithCode(page, site, state);
      expect((await shownAccount(page)).email).toBe(member.email);
    });
  });

  test.describe('with Google stood in for', () => {
    let googleAnswer: 'approve' | 'deny';
    test.beforeEach(async ({ page }) => {
      googleAnswer = 'approve';
      // As `auth-google.spec.ts` does: the hop to Google is answered with a
      // redirect straight back to Better-Auth's callback, echoing the state; a
      // Cancel is the same answer with `error=access_denied`.
      await page.route('**/accounts.google.com/**', async (route) => {
        const url = new URL(route.request().url());
        const callback = new URL(
          url.searchParams.get('redirect_uri') ?? `${motir}/api/auth/callback/google`,
        );
        if (googleAnswer === 'deny') callback.searchParams.set('error', 'access_denied');
        else {
          callback.searchParams.set('code', `mock-auth-code-${Date.now()}`);
          callback.searchParams.set('scope', 'openid email profile');
        }
        callback.searchParams.set('state', url.searchParams.get('state') ?? '');
        await route.fulfill({ status: 302, headers: { location: callback.toString() }, body: '' });
      });
    });

    test('sign in by Google with an existing Google account: no second account', async ({
      page,
    }) => {
      await googleIs({ sub: 'gw-google-1', email: 'gw-google@example.com', name: 'Google Ada' });
      // The Google account exists first: signed up to Motir directly.
      await page.goto('/sign-up');
      await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
      await page.waitForURL((url) => !url.pathname.startsWith('/sign-up'));
      await signOutOfMotir(page.context(), motir);
      const people = await adminDb.user.count();

      const trail = new Trail(page);
      const state = await pressContinue(page, site, trail);
      await page.waitForURL((url) => url.pathname === '/sign-in');
      await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
      await expectArrivedWithCode(page, site, state);
      expect((await shownAccount(page)).email).toBe('gw-google@example.com');
      expect(await adminDb.user.count()).toBe(people);
      expectOnlyMotirPaths(trail, motir, PASSWORD_PAGES);
    });

    test('sign up by Google, new person: one org as its owner, no onboarding', async ({ page }) => {
      await googleIs({ sub: 'gw-google-2', email: 'gw-google-new@example.com', name: 'New Ada' });
      const trail = new Trail(page);
      const state = await pressContinue(page, site, trail);
      await page.waitForURL((url) => url.pathname === '/sign-in');
      await page.getByRole('link', { name: 'Create an account' }).click();
      await page.waitForURL((url) => url.pathname === '/sign-up');
      await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
      await expectArrivedWithCode(page, site, state);
      const account = await shownAccount(page);
      expect(account.email).toBe('gw-google-new@example.com');
      expect(account.orgs).toHaveLength(1);
      expect(account.orgs[0]).toMatchObject({ role: 'owner', canManageBilling: true });
      expectOnlyMotirPaths(trail, motir, [...PASSWORD_PAGES, '/sign-up']);
    });

    test('a Google sign-in cancelled at Google, then tried again, keeps the request', async ({
      page,
    }) => {
      await googleIs({ sub: 'gw-google-3', email: 'gw-google-retry@example.com', name: 'Retry' });
      const state = await pressContinue(page, site);
      await page.waitForURL((url) => url.pathname === '/sign-in');
      googleAnswer = 'deny';
      await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
      await page.waitForURL(
        (url) => url.pathname === '/sign-in' && url.searchParams.get('error') !== null,
      );
      await expect(
        page
          .getByText('Google sign-in didn’t complete. Try again, or use email.')
          .or(
            page
              .getByRole('main')
              .getByText("Google sign-in didn't complete. Try again, or use email."),
          ),
      ).toBeVisible();
      await expectWayBack(page, state);
      googleAnswer = 'approve';
      await page.getByRole('button', { name: /^(Continue with Google|Connecting…)$/ }).click();
      await expectArrivedWithCode(page, site, state);
    });
  });

  test('sign-in to sign-up and back, then a password sign-in keeps the request', async ({
    page,
  }) => {
    const ada = await personWithOrg('gw-switch@example.com');
    const state = await pressContinue(page, site);
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await page.getByRole('link', { name: 'Create an account' }).click();
    await page.waitForURL((url) => url.pathname === '/sign-up');
    await page.getByRole('link', { name: 'Sign in', exact: true }).click();
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await signInWithPassword(page, ada.email, PASSWORD);
    await expectArrivedWithCode(page, site, state);
  });

  test('a password reset finished in the same browser keeps the request', async ({ page }) => {
    const ada = await personWithOrg('gw-reset@example.com');
    const state = await pressContinue(page, site);
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await page.getByRole('main').getByPlaceholder('Email address').fill(ada.email);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('link', { name: 'Forgot password?' }).click();
    await page.waitForURL(/\/reset-password/);
    await page.getByRole('main').getByPlaceholder('Email address').fill(ada.email);
    await page.getByRole('button', { name: /^(Send reset link|Sending…)$/ }).click();
    await expect(page.getByRole('heading', { name: /Check your inbox/i })).toBeVisible();
    const resetUrl = extractResetUrl(await waitForEmail(ada.email));
    await page.goto(resetUrl);
    await page.waitForURL(/\/reset-password\/new/);
    const fresh = 'gateway-e2e-new-password-456';
    await page.getByRole('main').getByPlaceholder('New password').fill(fresh);
    await page.getByRole('button', { name: /^(Set new password|Updating…)$/ }).click();
    await expect(page.getByRole('heading', { name: /Password updated/i })).toBeVisible();
    await page.getByRole('link', { name: /Continue to sign in/i }).click();
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await signInWithPassword(page, ada.email, fresh);
    await expectArrivedWithCode(page, site, state);
  });

  test('at 390 by 844, both pages show the destination and the way back on every step', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const state = await pressContinue(page, site);
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await expectPhoneStep(page, state);
    await page.getByRole('main').getByPlaceholder('Email address').fill('gw-phone@example.com');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('main').getByPlaceholder('Password')).toBeVisible();
    await expectPhoneStep(page, state);
    await expect(page.getByRole('link', { name: 'Create an account' })).toBeInViewport();

    await page.getByRole('link', { name: 'Create an account' }).click();
    await page.waitForURL((url) => url.pathname === '/sign-up');
    await expectPhoneStep(page, state);
    await page.getByRole('main').getByPlaceholder('Email address').fill('gw-phone@example.com');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('main').getByPlaceholder('Create a password')).toBeVisible();
    await expectPhoneStep(page, state);
    await page.getByRole('link', { name: 'Sign in', exact: true }).click();
    await page.waitForURL((url) => url.pathname === '/sign-in');
  });

  test('a person who went back, then signs up to Motir directly, gets Motir’s usual page and onboarding', async ({
    page,
  }) => {
    const state = await pressContinue(page, site);
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await page.getByRole('link', { name: 'Back to Motir Gateway' }).click();
    await expectArrivedWithError(page, site, state, 'access_denied');

    await page.goto(`${motir}/sign-up`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      enMessages.auth.welcomeToMotir,
    );
    await expect(page.getByText('Continuing to')).toHaveCount(0);
    await signUpWithPassword(page, 'gw-direct@example.com', PASSWORD);
    await page.waitForURL((url) => url.pathname.startsWith('/onboarding'), { timeout: 30_000 });
    expect(site.codesFor(state)).toBe(0);
  });
});

/** Sign in to Motir directly (not from the gateway), landing in the app. */
async function signInToMotir(page: Page, email: string) {
  await page.goto(`${motir}/sign-in`);
  await signInWithPassword(page, email, PASSWORD);
  await page.waitForURL((url) => !url.pathname.startsWith('/sign-in'));
}

/** The way back, on the page in front of the person, goes to the callback with
 *  access_denied and the request's state. */
async function expectWayBack(page: Page, state: string) {
  const link = page.getByRole('link', { name: 'Back to Motir Gateway' });
  await expect(link).toBeVisible();
  const href = new URL((await link.getAttribute('href'))!);
  expect(`${href.origin}${href.pathname}`).toBe(`${site.origin}${CALLBACK_PATH}`);
  expect(href.searchParams.get('error')).toBe('access_denied');
  expect(href.searchParams.get('state')).toBe(state);
}

/** On a phone: the way back and the destination can be seen, and the page does
 *  not scroll sideways. */
async function expectPhoneStep(page: Page, state: string) {
  await expectWayBack(page, state);
  await expect(page.getByRole('link', { name: 'Back to Motir Gateway' })).toBeInViewport();
  await expect(page.getByRole('main').getByText('Continuing to')).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

/** Enrol an authenticator app from the Security pane; return its setup key. */
async function enrolAuthenticator(page: Page): Promise<string> {
  await page.goto(`${motir}/settings/account/security`);
  await page
    .getByRole('button', { name: /Set up authenticator app/ })
    .first()
    .click();
  await expect(page.getByRole('heading', { name: /Confirm it's you/ })).toBeVisible();
  const enabled = page.waitForResponse(
    (r) => r.url().includes('/api/auth/two-factor/enable') && r.request().method() === 'POST',
  );
  await page.getByRole('dialog').getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  expect((await enabled).status()).toBe(200);
  const setupKey = (await page.locator('code').first().innerText()).trim();
  const verified = page.waitForResponse(
    (r) => r.url().includes('/api/auth/two-factor/verify-totp') && r.request().method() === 'POST',
  );
  if (secondsLeftInWindow() < 3) {
    const now = totpFromSetupKey(setupKey);
    await expect.poll(() => totpFromSetupKey(setupKey), { timeout: 5_000 }).not.toBe(now);
  }
  await page.getByRole('textbox', { name: 'Six-digit code' }).fill(totpFromSetupKey(setupKey));
  await page.getByRole('button', { name: 'Turn on' }).click();
  expect((await verified).status()).toBe(200);
  await page.getByRole('checkbox', { name: /saved these codes/ }).click();
  await page.getByRole('button', { name: 'Done' }).click();
  return setupKey;
}

/** Register a passkey on the page in front of the person (or at `path`),
 *  waiting on the verify response that commits it. */
async function enrolPasskey(page: Page, path?: string) {
  const verified = page.waitForResponse(
    (r) =>
      r.url().includes('/api/auth/passkey/verify-registration') && r.request().method() === 'POST',
  );
  if (path) await page.goto(`${motir}${path}`);
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  expect((await verified).status()).toBe(200);
}

/** The identity the dev server's stood-in Google token endpoint answers next. */
async function googleIs(profile: { sub: string; email: string; name: string }) {
  await writeFile(
    process.env['E2E_TEST_OAUTH_USER_PATH'] ?? '/tmp/motir-test-oauth-user.json',
    JSON.stringify({ ...profile, emailVerified: true }),
    'utf8',
  );
}
