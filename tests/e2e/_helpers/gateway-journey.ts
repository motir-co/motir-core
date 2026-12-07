// The browser half of "Continue with Motir" (Story MOTIR-12632 · Subtask
// MOTIR-12646), shared by the main-lane spec (`gateway-sign-in.spec.ts`) and the
// recorded walk (`acceptance-gateway-sign-in.spec.ts`): pressing the stand-in's
// button, recording every address the main frame showed on the way, and the
// assertions on what came back.
//
// "What never appeared" is proven from the TRAIL, not from the last page: a
// tracker page that shows for a moment is a main-frame navigation (a document
// load or an in-app `pushState`), and both are recorded here.

import { expect, type BrowserContext, type Page } from '@playwright/test';
import type { GatewaySiteStandIn } from './gateway-site-stand-in';

export const CALLBACK_PATH = '/auth/motir/callback';

/** Every address the page's main frame showed, in order, from `start()`. */
export class Trail {
  private urls: string[] = [];
  private recording = false;

  constructor(page: Page) {
    page.on('framenavigated', (frame) => {
      if (this.recording && frame === page.mainFrame()) this.urls.push(frame.url());
    });
  }

  start(): void {
    this.urls = [];
    this.recording = true;
  }

  /** The paths shown on Motir's origin (`motirOrigin`), in order. */
  motirPaths(motirOrigin: string): string[] {
    const host = new URL(motirOrigin).host;
    return this.urls
      .map((u) => new URL(u))
      .filter((u) => u.host === host)
      .map((u) => u.pathname);
  }

  all(): string[] {
    return [...this.urls];
  }
}

/**
 * Press "Continue with Motir" on the stand-in's home page; return the state the
 * stand-in sent. The trail starts with the press.
 */
export async function pressContinue(
  page: Page,
  site: GatewaySiteStandIn,
  trail?: Trail,
): Promise<string> {
  if (!page.url().startsWith(site.origin)) await page.goto(`${site.origin}/`);
  const before = site.states.length;
  trail?.start();
  await page.getByRole('button', { name: 'Continue with Motir' }).click();
  await expect.poll(() => site.states.length).toBe(before + 1);
  return site.states[site.states.length - 1]!;
}

/** Wait for the stand-in's callback for `state`. */
export async function waitForCallback(page: Page, site: GatewaySiteStandIn, state: string) {
  await page.waitForURL(
    (url) =>
      url.origin === site.origin &&
      url.pathname === CALLBACK_PATH &&
      url.searchParams.get('state') === state,
    { timeout: 30_000 },
  );
  return new URL(page.url());
}

/**
 * The person is back on the callback with a code for `state`; the stand-in's
 * server exchanged it and the account read answered 200. Exactly ONE code came
 * back for the request, so no page was fetched ahead.
 */
export async function expectArrivedWithCode(page: Page, site: GatewaySiteStandIn, state: string) {
  const back = await waitForCallback(page, site, state);
  expect(back.searchParams.get('code'), back.toString()).toBeTruthy();
  expect(back.searchParams.get('error')).toBeNull();
  await expect(page.getByRole('main').getByTestId('gw-result')).toHaveText('code received');
  await expect(page.getByRole('main').getByTestId('gw-state')).toHaveText('state matched');
  await expect(page.getByRole('main').getByTestId('gw-exchange')).toHaveText('exchange 200');
  await expect(page.getByRole('main').getByTestId('gw-account-status')).toHaveText('account 200');
  expect(site.codesFor(state)).toBe(1);
}

/** The person is back on the callback with `error` for `state`, and no code. */
export async function expectArrivedWithError(
  page: Page,
  site: GatewaySiteStandIn,
  state: string,
  error: string,
) {
  const back = await waitForCallback(page, site, state);
  expect(back.searchParams.get('error')).toBe(error);
  expect(back.searchParams.get('code')).toBeNull();
  await expect(page.getByRole('main').getByTestId('gw-result')).toHaveText(`error: ${error}`);
  await expect(page.getByRole('main').getByTestId('gw-state')).toHaveText('state matched');
  expect(site.codesFor(state)).toBe(0);
}

/** The account the stand-in shows: the person and each org's role and billing. */
export async function shownAccount(page: Page) {
  const orgs = await page
    .getByRole('main')
    .getByTestId('gw-org')
    .evaluateAll((items) =>
      items.map((li) => ({
        name: li.getAttribute('data-org-name'),
        role: li.getAttribute('data-role'),
        canManageBilling: li.getAttribute('data-can-manage-billing') === 'true',
      })),
    );
  return {
    name: await page.getByRole('main').getByTestId('gw-person-name').innerText(),
    email: await page.getByRole('main').getByTestId('gw-person-email').innerText(),
    orgs,
  };
}

/**
 * Every Motir path on the trail is one of `allowed`. Fails naming the first
 * address that was not, so a tracker page shown for a moment is named.
 */
export function expectOnlyMotirPaths(trail: Trail, motirOrigin: string, allowed: string[]) {
  const shown = trail.motirPaths(motirOrigin);
  expect(
    shown.filter((p) => !allowed.includes(p)),
    `Motir pages shown: ${shown.join(' → ')}`,
  ).toEqual([]);
}

/** Sign out of Motir only: drop the cookies of Motir's host and keep the
 *  stand-in's (127.0.0.1) own. */
export async function signOutOfMotir(context: BrowserContext, motirOrigin: string) {
  const host = new URL(motirOrigin).hostname;
  const keep = (await context.cookies()).filter((c) => c.domain.replace(/^\./, '') !== host);
  await context.clearCookies();
  if (keep.length) await context.addCookies(keep);
}

/** Does the browser hold a Motir session? */
export async function holdsMotirSession(context: BrowserContext, motirOrigin: string) {
  const host = new URL(motirOrigin).hostname;
  return (await context.cookies()).some(
    (c) => c.domain.replace(/^\./, '') === host && c.name.includes('session_token'),
  );
}

/** Motir's password sign-in, from the email step of the page in front of them. */
export async function signInWithPassword(page: Page, email: string, password: string) {
  await page.getByRole('main').getByPlaceholder('Email address').fill(email);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('main').getByPlaceholder('Password').fill(password);
  await page.getByRole('button', { name: /^(Continue|Signing in…)$/ }).click();
}

/** Motir's sign-up by email, from the identity step of the page in front of them. */
export async function signUpWithPassword(page: Page, email: string, password: string) {
  await page.getByRole('main').getByPlaceholder('Email address').fill(email);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('main').getByPlaceholder('Create a password').fill(password);
  await page.getByRole('button', { name: /^(Create account|Creating account…)$/ }).click();
}

/**
 * Suspend `email` from the staff console, as `staffEmail` (already signed in
 * in `staff`, a second browser context), through the console's own control.
 */
export async function suspendFromConsole(staff: Page, userId: string, name: string) {
  await staff.goto(`/admin/users/${userId}`);
  await staff.getByRole('button', { name: 'Suspend account' }).click();
  const dialog = staff.getByRole('alertdialog', { name: `Suspend ${name}?` });
  await dialog.getByLabel(/^Reason/).fill('Gateway sign-in test: suspended by staff');
  await dialog.getByRole('button', { name: 'Suspend the account' }).click();
  await expect(staff.getByText('Account suspended', { exact: true })).toBeVisible();
}

/**
 * Everything the browser receives from now on — every address it asks for and
 * every text body it is sent, from either site — kept so a test can prove the
 * client secret and the tokens never reached it.
 */
export function watchBrowserReceipts(page: Page) {
  const seen: string[] = [];
  page.on('request', (r) => seen.push(r.url()));
  page.on('response', async (r) => {
    seen.push(r.url(), ...Object.values(r.headers()));
    const type = r.headers()['content-type'] ?? '';
    if (/text|json|javascript|x-component/.test(type)) {
      seen.push(await r.text().catch(() => ''));
    }
  });
  return {
    /** The values from `secrets` found in anything the browser received. */
    leaked(secrets: string[]): string[] {
      return secrets.filter((s) => seen.some((text) => text.includes(s)));
    },
  };
}
