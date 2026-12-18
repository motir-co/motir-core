// Acceptance-lane E2E — the API keys page's refusals, isolation, outage and
// pending-purchase states (Story MOTIR-12472 · MOTIR-12946). The sibling of
// `acceptance-api-keys.spec.ts`, which records the happy-path journey: this file
// walks what that journey does not, in the same cloud-on lane because only its
// webServer carries the self-serve seam's env.
//
// ⚠️ IT DECLARES THE STORY AND RECORDS NOTHING. `tests/e2e-acceptance-lane-membership.test.ts`
// fails any `acceptance*.spec.ts` with no `acceptanceStory()` call, so the first test
// makes it — as a declaration only: no `chapter`, no `beat`, no receipt assertion.
// The human-paced recording and its receipt audit belong to the sibling.
//
// Every state is steered only through the seam's fixture (`_helpers/selfserve-api-seam`)
// and what motir-core did or did not send is read back from the seam's journal. No
// product module is mocked: the Next server, the page, its server actions, the shared
// service and both clients are the real ones. Copy is read from `messages/en.json`.
//
// This repository's acceptance lane publishes the receipt on a green run; no MCP
// publish is made. CI is this spec's first run: the lane's `next build` does not run
// in the cloud thread that wrote it.

import type { Locator, Page } from '@playwright/test';
import { test, expect } from './_helpers/acceptance-video';
import { resetDatabase, db, adminDb } from './_helpers/db-reset';
import { addOrgMember, resetBillingFixture, seedBillingOwner } from './_helpers/billing';
import { SHELL_PASSWORD, signIn } from './_helpers/shell-session';
import {
  markSelfServePurchasePaid,
  patchSelfServeApiOrg,
  readSelfServeApiJournal,
  resetSelfServeApiJournal,
  writeSelfServeApiFixture,
} from './_helpers/selfserve-api-seam';
import { organizationsService } from '@/lib/services/organizationsService';
import {
  API_KEYS_PAGE_PATH,
  CHECKOUT_MARKER,
} from '@/app/(authed)/settings/organization/api-keys/_components/apiKeysRoute';
import en from '@/messages/en.json';

test.describe.configure({ timeout: 180_000 });

const TK = en.apiKeys;
const CHECKOUT_URL = 'https://checkout.stripe.com/c/pay/cs_test_e2e_selfserve';
const GATEWAY_KEYS = '/api/motir/selfserve-keys';
const DAY_MS = 86_400_000;
const MICRO = 1_000_000;

const fill = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{(\w+)\}/g, (_, k: string) => String(values[k] ?? ''));
const main = (page: Page): Locator => page.getByRole('main');
const utcDay = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);

const journal = () => readSelfServeApiJournal();
const asked = (method: string, pathPrefix: string) =>
  journal().filter((j) => j.method === method && j.path.startsWith(pathPrefix));

const liveKey = (keyId: number, name: string) => ({
  keyId,
  name,
  prefix: `sk-e2e${keyId}`,
  status: 'active' as const,
  createdAt: Math.floor(Date.now() / 1000) - 5 * 86_400,
  lastUsedAt: null,
  expiresAt: 0,
  quotaUsd: null,
  models: null,
});

async function openKeysPage(page: Page): Promise<void> {
  const res = await page.goto(API_KEYS_PAGE_PATH);
  expect(res?.status()).toBe(200);
  await expect(main(page).getByRole('heading', { name: TK.title, exact: true })).toBeVisible();
}

test.beforeEach(async () => {
  await resetDatabase();
  resetBillingFixture();
  writeSelfServeApiFixture({ models: [], orgs: {} });
  resetSelfServeApiJournal();
});

test.afterAll(async () => {
  await db.$disconnect();
});

test('$4 is refused with the $5.00 minimum named: no checkout request is sent and the browser stays on the page', async ({
  page,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-12472');
  const seed = await seedBillingOwner(page, 'apikeys-states-minimum@example.com');
  patchSelfServeApiOrg(seed.organizationId, { apiBalanceMicroUsd: 0 });
  await openKeysPage(page);
  resetSelfServeApiJournal();

  const buy = main(page).getByTestId('buy-api-balance');
  const amount = buy.getByLabel(TK.buy.amountLabel);
  await amount.fill('4');
  await expect(buy).toContainText(fill(TK.buy.errBelowMinimum, { minimum: '$5.00' }));
  await expect(buy.getByRole('button', { name: TK.buy.continue })).toBeDisabled();
  await amount.press('Enter');
  expect(new URL(page.url()).pathname).toBe(API_KEYS_PAGE_PATH);
  expect(page.url()).not.toContain(CHECKOUT_URL);
  expect(asked('POST', '/v1/api-balance/checkout-session')).toHaveLength(0);
});

test('a mint at the key cap shows the gateway’s reason and no secret, and leaves the list as it was', async ({
  page,
}) => {
  const seed = await seedBillingOwner(page, 'apikeys-states-cap@example.com');
  patchSelfServeApiOrg(seed.organizationId, {
    apiBalanceMicroUsd: 5 * MICRO,
    keys: [liveKey(1, 'only-key')],
    keyCap: 1,
  });
  await openKeysPage(page);
  const rows = main(page).getByTestId('key-row');
  await expect(rows).toHaveCount(1);
  resetSelfServeApiJournal();

  const mint = main(page).getByTestId('mint-key');
  await mint.getByLabel(TK.keys.mint.nameLabel, { exact: true }).fill('one-too-many');
  await mint.getByRole('button', { name: TK.keys.mint.create }).click();
  await expect(main(page).getByTestId('mint-refusal')).toContainText(TK.keys.mint.capReached);
  await expect(main(page).getByTestId('mint-refusal-reason')).toContainText(
    'selfserve_key_cap_reached',
  );
  await expect(page.getByTestId('secret-reveal')).toHaveCount(0);
  expect(await page.locator('body').innerText()).not.toMatch(/sk-[a-z0-9]{30,}/);
  expect(asked('POST', GATEWAY_KEYS)).toHaveLength(1);

  await page.reload();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('only-key');
});

test('a plain member is turned away: no nav row, the forbidden state, no controls and no request for the org', async ({
  page,
  browser,
}) => {
  const seed = await seedBillingOwner(page, 'apikeys-states-owner@example.com');
  patchSelfServeApiOrg(seed.organizationId, {
    apiBalanceMicroUsd: 5 * MICRO,
    keys: [liveKey(1, 'owner-key')],
  });
  const memberEmail = 'apikeys-states-member@example.com';
  await addOrgMember(seed, memberEmail);

  // The member signs in inside their own browser context, so the owner's stays intact.
  const context = await browser.newContext();
  const memberPage = await context.newPage();
  try {
    await signIn(memberPage, memberEmail, SHELL_PASSWORD);
    resetSelfServeApiJournal();

    await memberPage.goto('/settings/organization');
    await expect(main(memberPage)).toBeVisible();
    await expect(memberPage.locator('a[href="/settings/organization/api-keys"]')).toHaveCount(0);

    const res = await memberPage.goto(API_KEYS_PAGE_PATH);
    expect(res?.status()).toBe(200);
    await expect(memberPage.getByText(TK.forbidden.title)).toBeVisible();
    await expect(memberPage.getByTestId('api-balance')).toHaveCount(0);
    await expect(memberPage.getByTestId('buy-api-balance')).toHaveCount(0);
    await expect(memberPage.getByTestId('mint-key')).toHaveCount(0);
    expect(journal()).toEqual([]);
  } finally {
    await context.close();
  }
});

test('a visitor with no session is sent to sign in and sees nothing of the page', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const visitor = await context.newPage();
  try {
    await visitor.goto(API_KEYS_PAGE_PATH);
    await visitor.waitForURL((url) => url.pathname.startsWith('/sign-in'));
    await expect(visitor.getByTestId('api-balance')).toHaveCount(0);
    await expect(visitor.getByTestId('buy-api-balance')).toHaveCount(0);
    await expect(visitor.getByTestId('key-list')).toHaveCount(0);
    expect(journal()).toEqual([]);
  } finally {
    await context.close();
  }
});

test('an owner of two organizations sees only the active one’s balance, purchases and keys, and every request names it', async ({
  page,
}) => {
  const seed = await seedBillingOwner(page, 'apikeys-states-two-orgs@example.com');
  const first = await adminDb.organization.findUniqueOrThrow({
    where: { id: seed.organizationId },
  });
  // A second org is a paid-tracker entitlement; mark the first one scaled-active so the
  // server-side create below is allowed, as the other multi-org specs do.
  await adminDb.organization.update({
    where: { id: seed.organizationId },
    data: {
      scaledTrackerSubscription: { status: 'active', priceId: 'price_e2e', quantity: 1 } as never,
    },
  });
  const { organization: second } = await organizationsService.createOrganization({
    name: 'Second Co',
    actorUserId: seed.ownerId,
  });
  const purchase = (id: string, cents: number) => ({
    id,
    amountCents: cents,
    feeCents: 80,
    totalCents: cents + 80,
    status: 'paid' as const,
    createdAt: new Date(Date.now() - DAY_MS).toISOString(),
    paidAt: new Date(Date.now() - DAY_MS).toISOString(),
  });
  patchSelfServeApiOrg(seed.organizationId, {
    apiBalanceMicroUsd: 5 * MICRO,
    purchases: [purchase('pur_first', 700)],
    keys: [liveKey(1, 'alpha-key')],
  });
  patchSelfServeApiOrg(second.id, {
    apiBalanceMicroUsd: 8 * MICRO,
    purchases: [purchase('pur_second', 800)],
    keys: [liveKey(2, 'beta-key')],
  });

  await openKeysPage(page);
  await expect(main(page).getByTestId('api-balance-figure')).toHaveText('$5.00');
  await expect(main(page).getByTestId('purchase-row')).toHaveCount(1);
  await expect(main(page).getByTestId('purchase-row')).toContainText('$7.00');
  await expect(main(page).getByTestId('key-row')).toContainText('alpha-key');

  // Switch the active organization through the org menu, as a person does.
  await page.getByRole('button', { name: 'Organization menu' }).click();
  await page.getByRole('button', { name: 'Second Co', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Organization menu' })).toContainText('Second Co');
  resetSelfServeApiJournal();
  await openKeysPage(page);

  await expect(main(page).getByTestId('api-balance-figure')).toHaveText('$8.00');
  await expect(main(page).getByTestId('purchase-row')).toHaveCount(1);
  await expect(main(page).getByTestId('purchase-row')).toContainText('$8.00');
  await expect(main(page).getByTestId('key-row')).toHaveCount(1);
  await expect(main(page).getByTestId('key-row')).toContainText('beta-key');
  const text = await main(page).innerText();
  expect(text).not.toContain('alpha-key');
  expect(text).not.toContain('$7.00');

  // Every request after the switch that names an organization names the second one.
  const named = journal()
    .map((j) => {
      const fromQuery = new URL(`http://x${j.path}`).searchParams.get('coreOrganizationId');
      const fromBody = (j.body as { coreOrganizationId?: string } | null)?.coreOrganizationId;
      return fromQuery ?? fromBody ?? null;
    })
    .filter((id): id is string => id !== null);
  expect(named.length).toBeGreaterThan(0);
  expect(named.every((id) => id === second.id)).toBe(true);
  expect(named).not.toContain(first.id);
});

test('an unreadable balance is an error state with its retry, never $0.00, and the rest of the page still renders', async ({
  page,
}) => {
  const seed = await seedBillingOwner(page, 'apikeys-states-balance@example.com');
  patchSelfServeApiOrg(seed.organizationId, {
    apiBalanceMicroUsd: 5 * MICRO,
    balanceUnavailable: true,
    keys: [liveKey(1, 'still-listed')],
  });
  await openKeysPage(page);
  const unavailable = main(page).getByTestId('api-balance-unavailable');
  await expect(unavailable).toContainText(TK.balance.unavailableTitle);
  await expect(unavailable.getByRole('button')).toBeVisible();
  await expect(main(page).getByTestId('api-balance-figure')).toHaveCount(0);
  await expect(main(page).getByTestId('api-balance')).not.toContainText('$0.00');
  await expect(main(page).getByTestId('buy-api-balance')).toBeVisible();
  await expect(main(page).getByTestId('key-row')).toContainText('still-listed');
  expect(asked('GET', '/v1/selfserve/balance').length).toBeGreaterThan(0);
});

test('when only the usage read fails the keys still list and their spend reads as unavailable, not $0.00', async ({
  page,
}) => {
  const seed = await seedBillingOwner(page, 'apikeys-states-spend@example.com');
  patchSelfServeApiOrg(seed.organizationId, {
    apiBalanceMicroUsd: 5 * MICRO,
    usageUnavailable: true,
    keys: [liveKey(1, 'still-here')],
  });
  await openKeysPage(page);
  const row = main(page).getByTestId('key-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('still-here');
  await expect(main(page).getByTestId('spend-unavailable')).toContainText(
    TK.keys.list.spendUnavailable,
  );
  await expect(row).toContainText(TK.keys.list.unavailable);
  await expect(row).not.toContainText('$0.00');
});

test('an unreadable key list is its own error state, never the empty state that invites creating a key', async ({
  page,
}) => {
  const seed = await seedBillingOwner(page, 'apikeys-states-keys@example.com');
  patchSelfServeApiOrg(seed.organizationId, {
    apiBalanceMicroUsd: 5 * MICRO,
    keysUnavailable: true,
    keys: [liveKey(1, 'hidden-by-outage')],
  });
  await openKeysPage(page);
  const section = main(page).getByTestId('keys-section');
  await expect(section.getByTestId('keys-error')).toContainText(TK.keys.list.errorTitle);
  await expect(section.getByText(TK.keys.list.emptyTitle)).toHaveCount(0);
  await expect(section.getByTestId('key-list')).toHaveCount(0);
  await expect(section).not.toContainText('$0.00');
});

test('returning from Checkout with the purchase still open shows it pending and credits nothing; paid, it lists with its date and the balance moves', async ({
  page,
}) => {
  const seed = await seedBillingOwner(page, 'apikeys-states-pending@example.com');
  patchSelfServeApiOrg(seed.organizationId, {
    apiBalanceMicroUsd: 3 * MICRO,
    purchases: [
      {
        id: 'pur_open',
        amountCents: 1000,
        feeCents: 80,
        totalCents: 1080,
        status: 'open',
        createdAt: new Date().toISOString(),
        paidAt: null,
      },
    ],
  });

  const res = await page.goto(`${API_KEYS_PAGE_PATH}?${CHECKOUT_MARKER}=success`);
  expect(res?.status()).toBe(200);
  const row = main(page).getByTestId('purchase-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(TK.purchases.status.open);
  await expect(row).toContainText('$10.00');
  await expect(row).toContainText('$0.80');
  await expect(row).toContainText('$10.80');
  await expect(main(page).getByText(TK.purchases.pendingNote)).toBeVisible();
  // Returning from Checkout credits nothing.
  await expect(main(page).getByTestId('api-balance-figure')).toHaveText('$3.00');

  markSelfServePurchasePaid(seed.organizationId, 'pur_open');
  await openKeysPage(page);
  await expect(row).toContainText(TK.purchases.status.paid);
  await expect(row).not.toContainText('—'); // the paid date is filled in
  await expect(main(page).getByTestId('api-balance-figure')).toHaveText('$13.00');
});

test('a suspended organization is turned away: no buy form, no mint control, no $0.00 balance, and no checkout or mint request', async ({
  page,
}) => {
  const seed = await seedBillingOwner(page, 'apikeys-states-suspended@example.com');
  patchSelfServeApiOrg(seed.organizationId, { apiBalanceMicroUsd: 5 * MICRO });
  const org = await adminDb.organization.findUniqueOrThrow({ where: { id: seed.organizationId } });
  await adminDb.organization.update({
    where: { id: seed.organizationId },
    data: { suspendedAt: new Date(), suspendedReason: 'non-payment' },
  });

  await page.goto(API_KEYS_PAGE_PATH);
  // The authed shell turns a suspended org away with its own notice; the page's own
  // suspended notice is the same refusal from one layer down. Either is the answer.
  const shellNotice = page
    .getByText(fill(en.platformAdmin.member.suspended.title, { org: org.name }))
    .first();
  const pageNotice = page.getByText(TK.suspended.title).first();
  await expect(shellNotice.or(pageNotice).first()).toBeVisible();
  await expect(page.getByTestId('buy-api-balance')).toHaveCount(0);
  await expect(page.getByTestId('mint-key')).toHaveCount(0);
  await expect(page.getByTestId('api-balance-figure')).toHaveCount(0);
  expect(asked('POST', '/v1/api-balance/checkout-session')).toHaveLength(0);
  expect(asked('POST', GATEWAY_KEYS)).toHaveLength(0);
});

test('the usage view: empty is its own state, bad ranges are refused beside the fields without a read, and an unreadable usage is a failure state', async ({
  page,
}) => {
  const seed = await seedBillingOwner(page, 'apikeys-states-usage@example.com');
  const orgId = seed.organizationId;

  // Empty: no events in the default window.
  patchSelfServeApiOrg(orgId, { apiBalanceMicroUsd: 5 * MICRO, keys: [liveKey(1, 'quiet')] });
  await openKeysPage(page);
  const usage = main(page).getByTestId('api-usage');
  await expect(usage.getByTestId('usage-empty')).toContainText(TK.usage.emptyTitle);
  await expect(usage.getByTestId('usage-error')).toHaveCount(0);
  await expect(usage.getByTestId('usage-unavailable')).toHaveCount(0);
  await expect(usage).not.toContainText('$0.00');

  // Figures on screen, then three bad ranges: each is refused, the figures stay, and
  // no usage read leaves motir-core for any of them.
  patchSelfServeApiOrg(orgId, {
    usageEvents: [
      {
        at: new Date(Date.now() - 2 * DAY_MS).toISOString(),
        selfServeKeyId: '1',
        model: 'qwen-turbo',
        costMicroUsd: 1.5 * MICRO,
        tokens: 100,
        calls: 2,
      },
    ],
  });
  await page.reload();
  await expect(usage.getByTestId('usage-figures')).toBeVisible();
  resetSelfServeApiJournal();

  const apply = async (start: string, end: string, message: string) => {
    await usage.getByLabel(TK.usage.range.startLabel).fill(start);
    await usage.getByLabel(TK.usage.range.endLabel).fill(end);
    await usage.getByRole('button', { name: TK.usage.range.apply, exact: true }).click();
    await expect(usage.getByText(message)).toBeVisible();
    await expect(usage.getByTestId('usage-figures')).toBeVisible();
  };
  await apply(utcDay(-400), utcDay(0), TK.usage.range.tooLong);
  await apply(utcDay(-1), utcDay(-5), TK.usage.range.startAfterEnd);
  await apply(utcDay(-1), utcDay(5), TK.usage.range.endInFuture);
  expect(asked('GET', '/v1/selfserve/usage')).toHaveLength(0);

  // Unreadable: a failure state, never the empty state and never $0.00.
  patchSelfServeApiOrg(orgId, { usageUnavailable: true });
  await page.reload();
  const failure = usage.getByTestId('usage-unavailable').or(usage.getByTestId('usage-error'));
  await expect(failure.first()).toBeVisible();
  await expect(usage.getByTestId('usage-empty')).toHaveCount(0);
  await expect(usage).not.toContainText('$0.00');
});
