import { test, expect } from './_helpers/acceptance-video';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { createTestPerson } from './_helpers/testPerson';
import { startGatewaySiteStandIn, type GatewaySiteStandIn } from './_helpers/gateway-site-stand-in';
import {
  Trail,
  expectArrivedWithCode,
  expectArrivedWithError,
  expectOnlyMotirPaths,
  holdsMotirSession,
  pressContinue,
  shownAccount,
  signInWithPassword,
  signUpWithPassword,
  suspendFromConsole,
} from './_helpers/gateway-journey';
import enMessages from '@/messages/en.json';

/**
 * STORY MOTIR-12632 — "Continue with Motir": Motir's sign-in opens to the
 * gateway's website as a first-party product, walked as the story's acceptance
 * receipt (Subtask MOTIR-12646).
 *
 * One person, from start to end, on a stand-in for the gateway's website (its
 * real one does not exist yet; `_helpers/gateway-site-stand-in.ts` is a real
 * server that exchanges each code on its own side):
 *
 *  1. Signed out, they press "Continue with Motir": Motir's sign-in names the
 *     gateway as the destination, with no tracker copy and no Plan with AI.
 *  2. They go back: the callback shows access_denied with the state it sent,
 *     and the browser holds no Motir session.
 *  3. They press again, go to sign-up and create an account by email: they
 *     land on the stand-in with their name, email and one org, as its owner —
 *     no onboarding, no project page, no email confirmation on the way.
 *  4. They press once more: straight back with a new code, no Motir page.
 *  5. Motir staff suspend them from the staff console, in a second window that
 *     is not recorded: the account read shows 403 account_suspended, and a
 *     sign-in with the right password returns account_suspended and no code.
 *
 * Every other way in (password, two-factor, passkey, Google, a reset, a phone)
 * is `gateway-sign-in.spec.ts`, in the main lane. Every wait is an address, a
 * response or something shown; the pauses are the chapters' and beats' own.
 */

const AUTH = enMessages.auth;
const PASSWORD = 'gateway-walk-password-123';
const EMAIL = 'gateway-walk@example.com';
const AUTHORIZE = '/api/auth/oauth2/authorize';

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
test.beforeEach(async () => {
  await resetDatabase();
});

test('a person goes from the gateway to Motir and back: the way back, a new account, the instant return, and a suspension', async ({
  page,
  browser,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-12632');
  test.setTimeout(240_000);
  const trail = new Trail(page);
  let state = '';

  await chapter(
    'Signed out, “Continue with Motir” opens Motir’s sign-in naming the gateway',
    async () => {
      await page.goto(`${site.origin}/`);
      await beat();
      state = await pressContinue(page, site, trail);
      await page.waitForURL((url) => url.pathname === '/sign-in');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(AUTH.gateway.signInHeadline);
      await expect(page.getByRole('main').getByText(AUTH.gateway.carriedLabel)).toBeVisible();
      await expect(
        page.getByRole('main').getByText('Motir Gateway', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText(AUTH.welcomeBack)).toHaveCount(0);
      await expect(page.getByRole('link', { name: AUTH.planWithAI })).toHaveCount(0);
      await beat();
    },
  );

  await chapter('The way back returns to the gateway with access_denied', async () => {
    await page.getByRole('link', { name: AUTH.gateway.wayBack }).click();
    await expectArrivedWithError(page, site, state, 'access_denied');
    expect(await holdsMotirSession(page.context(), motir)).toBe(false);
    await beat();
    // Opening a Motir page asks for sign-in: nobody was signed in on the way.
    const probe = await page.context().newPage();
    await probe.goto(`${motir}/workbench`);
    await probe.waitForURL((url) => url.pathname === '/sign-in');
    await probe.close();
  });

  await chapter('A new account by email lands on the gateway with its org, as owner', async () => {
    state = await pressContinue(page, site, trail);
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await page.getByRole('link', { name: 'Create an account' }).click();
    await page.waitForURL((url) => url.pathname === '/sign-up');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(AUTH.gateway.signUpHeadline);
    await beat();
    await signUpWithPassword(page, EMAIL, PASSWORD);
    await expectArrivedWithCode(page, site, state);
    const account = await shownAccount(page);
    expect(account.email).toBe(EMAIL);
    expect(account.name.length).toBeGreaterThan(0);
    expect(account.orgs).toHaveLength(1);
    expect(account.orgs[0]).toMatchObject({ role: 'owner', canManageBilling: true });
    // No onboarding, project, other tracker page or email confirmation showed.
    expectOnlyMotirPaths(trail, motir, [AUTHORIZE, '/sign-in', '/sign-up']);
    await beat();
  });

  await chapter('Pressed again, straight back with a new code and no Motir page', async () => {
    await page.goto(`${site.origin}/`);
    const again = await pressContinue(page, site, trail);
    expect(again).not.toBe(state);
    await expectArrivedWithCode(page, site, again);
    expectOnlyMotirPaths(trail, motir, []);
    await beat();
  });

  await chapter('Suspended by Motir staff, the gateway gets account_suspended', async () => {
    // Staff work in a second window, which is not recorded.
    const person = await adminDb.user.findFirstOrThrow({ where: { email: EMAIL } });
    const staffPerson = await createTestPerson({
      email: 'gateway-walk-staff@example.com',
      password: PASSWORD,
      name: 'Staff',
    });
    await adminDb.user.update({
      where: { id: staffPerson.id },
      data: { platformRole: 'operator' },
    });
    const staffContext = await browser.newContext({ baseURL: motir });
    const staff = await staffContext.newPage();
    await staff.goto('/sign-in');
    await signInWithPassword(staff, staffPerson.email, PASSWORD);
    await staff.waitForURL((url) => !url.pathname.startsWith('/sign-in'));
    await suspendFromConsole(staff, person.id, person.name);
    await staffContext.close();

    await page.getByRole('button', { name: 'Read account' }).click();
    await expect(page.getByRole('main').getByTestId('gw-account-status')).toHaveText('account 403');
    await expect(page.getByRole('main').getByTestId('gw-account-code')).toHaveText(
      'account_suspended',
    );
    await beat();

    state = await pressContinue(page, site, trail);
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await signInWithPassword(page, EMAIL, PASSWORD);
    await expectArrivedWithError(page, site, state, 'account_suspended');
    await beat();
  });
});
