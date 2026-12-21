// Acceptance E2E — the API keys page in organization settings, and the admin tenant
// page's suspend result (Story MOTIR-12472 · MOTIR-12944). The story's verification
// recipe, walked in a real browser against the SERVED cloud-on app, and recorded as
// the story's acceptance video:
//
//   1. an owner opens organization settings and chooses API keys in the billing
//      group, beside Billing & plans; a never-bought org reads $0.00 in US dollars,
//      with a notice that points at the buy form, and an empty key list;
//   2. $4 is refused with the $5.00 minimum named and nothing is sent;
//   3. $10 shows amount, fee and total before paying; Continue sends ONE checkout
//      request and the browser lands on the Checkout address the seam returned;
//   4. back from Checkout the purchase is pending and the balance has not moved;
//      once the purchase is paid (the webhook stand-in) the page lists it paid and
//      reads $10.00, while Billing & plans is exactly as it was;
//   5. a key named "laptop", nothing else filled in: the secret is shown once, and is
//      on no page afterwards;
//   6. a key "ci" with an expiry, a $2.00 quota and one allowlisted model: the
//      gateway receives those limits and the picker offered only the price list;
//   7. the usage view, over a date range, shows spend per key and per model;
//   8. revoking "laptop" asks first, then sends the revoke for that key id;
//   9. a mint refused at the key cap shows the gateway's reason and no secret.
//
// A second, unrecorded test runs the admin tenant page as a platform superadmin: a
// suspension revokes the org's keys and says how many; a suspension whose revoke
// fails still commits, says so and offers a retry that sends the revoke again; and
// reactivating the org restores no key.
//
// One recorded journey, one chapter per step, then a receipt test that reads the
// run's own sidecars back.
//
// ── THE SEAM ────────────────────────────────────────────────────────────────
// Everything outbound is answered by `lib/test-selfserve-api-mock.ts` (MOTIR-12945):
// motir-ai's self-serve balance, usage, prices, checkout-session and purchases
// routes, and the gateway's self-serve key API. This spec steers its fixture through
// `_helpers/selfserve-api-seam` and reads its journal for what motir-core ASKED. The
// only browser-side route fulfilment is the synthetic Checkout host the seam returns.
// What the gateway does with a revoked key's next call, and what Stripe's page shows,
// are those services' own suites.
//
// ── WHAT THIS RECEIPT DOES NOT SHOW ─────────────────────────────────────────
// The refusal, isolation, outage and off-cloud states are the sibling spec's
// (`acceptance-api-keys-states.spec.ts`); the multi-window quota arithmetic is the
// integration gate's; transient loading frames are the components' own tests.
//
// ── THE STRINGS ─────────────────────────────────────────────────────────────
// Every label and sentence matched is read from `messages/en.json`.
//
// This repository's acceptance lane publishes the receipt on a green run; no MCP
// publish is made. CI is this spec's first run: the lane's `next build` does not run
// in the cloud thread that wrote it.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './_helpers/acceptance-video';
import { resetDatabase, db, adminDb } from './_helpers/db-reset';
import {
  paidOrgState,
  resetBillingFixture,
  seedBillingOwner,
  setOrgBillingState,
  TIERS,
} from './_helpers/billing';
import { createTestPerson } from './_helpers/testPerson';
import {
  markSelfServePurchasePaid,
  patchSelfServeApiOrg,
  readSelfServeApiFixture,
  readSelfServeApiJournal,
  resetSelfServeApiJournal,
  writeSelfServeApiFixture,
} from './_helpers/selfserve-api-seam';
import { organizationsService } from '@/lib/services/organizationsService';
import {
  API_KEYS_PAGE_PATH,
  CHECKOUT_MARKER,
} from '@/app/(authed)/settings/organization/api-keys/_components/apiKeysRoute';
import {
  MIN_MEDIAN_CHAPTER_GAP_SECONDS,
  MIN_WATCHABLE_SECONDS,
  assessWatchability,
  isOwnedRecording,
} from '../../scripts/upload-acceptance-video.mjs';
import en from '@/messages/en.json';

test.describe.configure({ timeout: 600_000 });

const THIS_SPEC = 'tests/e2e/acceptance-api-keys.spec.ts';
const STORY = 'MOTIR-12472';

const CHAPTERS = [
  'Step 1 · API keys sits in the billing group beside Billing & plans; a never-bought org reads $0.00 with a notice and an empty key list',
  'Step 2 · $4 is refused with the $5.00 minimum named, and nothing is sent',
  'Step 3 · $10 shows amount, fee and total before paying; Continue sends one checkout request and lands on Checkout',
  'Step 4 · Back from Checkout the purchase is pending and the balance has not moved; once paid it lists paid and the balance reads $10.00',
  'Step 5 · A key named laptop: the secret is shown once with a copy button, and is on no page afterwards',
  'Step 6 · A key named ci with an expiry, a $2.00 quota and one allowlisted model: the gateway receives those limits',
  'Step 7 · The usage view over a date range shows spend per key and per model',
  'Step 8 · Revoking laptop asks first, then sends the revoke for that key and the key leaves the list',
  'Step 9 · A mint refused at the key cap shows the gateway’s reason and no secret',
] as const;

const PASSWORD = 'api-keys-e2e-pass-1';
const OWNER = 'apikeys-owner@example.com';
const STAFF = 'apikeys-staff@example.com';
const SECOND_OWNER = { email: 'apikeys-second@example.com', name: 'Sam Second' };

/** The synthetic hosted Checkout address the seam answers (`E2E_SELFSERVE_CHECKOUT_URL`
 *  in `lib/test-selfserve-api-mock.ts`, a server-only module a spec cannot import). */
const CHECKOUT_URL = 'https://checkout.stripe.com/c/pay/cs_test_e2e_selfserve';
const GATEWAY_KEYS = '/api/motir/selfserve-keys';
const DAY_MS = 86_400_000;
const MICRO = 1_000_000;

/** The self-serve price list the seam answers: one per-token model, one per-image. */
const PRICE_MODELS = [
  {
    model: 'qwen-turbo',
    unit: 'token',
    provider: 'qwen',
    usdPerMillionTokens: { input: 0.05, output: 0.2, cacheRead: 0, cacheWrite: 0 },
    windows: [],
  },
  { model: 'wan-image', unit: 'image', provider: 'z-ai', variant: null, usdPerUnit: 0.04 },
];

const TK = en.apiKeys;
const TS = en.settings.organization.nav;
const TO = en.platformAdmin.ops;

/** An ICU message with simple `{name}` arguments, filled in English. */
const fill = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{(\w+)\}/g, (_, k: string) => String(values[k] ?? ''));

const main = (page: Page): Locator => page.getByRole('main');
const utcDay = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);

const journal = () => readSelfServeApiJournal();
const asked = (method: string, pathPrefix: string) =>
  journal().filter((j) => j.method === method && j.path.startsWith(pathPrefix));

async function openKeysPage(page: Page): Promise<void> {
  const res = await page.goto(API_KEYS_PAGE_PATH);
  expect(res?.status()).toBe(200);
  await expect(main(page).getByRole('heading', { name: TK.title, exact: true })).toBeVisible();
}

const keyRow = (page: Page, name: string): Locator =>
  main(page).getByTestId('key-row').filter({ hasText: name });

test.beforeEach(async () => {
  await resetDatabase();
  resetBillingFixture();
  writeSelfServeApiFixture({ models: PRICE_MODELS, orgs: {} });
  resetSelfServeApiJournal();
});

test.afterAll(async () => {
  await db.$disconnect();
});

/** The recorded test's output directory, for the receipt test after it. */
let recordingDir: string | null = null;

// ═══ The recorded walk ═══════════════════════════════════════════════════════

test('An org owner buys API balance, mints keys, reads usage and revokes a key from the API keys page: the recipe, steps 1 to 9', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}, testInfo) => {
  acceptanceStory('MOTIR-12472');
  recordingDir = testInfo.outputDir;

  const seed = await seedBillingOwner(page, OWNER);
  const orgId = seed.organizationId;
  // Billing & plans' own figures, held steady so the purchase can be shown not to touch them.
  setOrgBillingState(orgId, paidOrgState({ tier: TIERS.standard, balance: 777 }));
  patchSelfServeApiOrg(orgId, { apiBalanceMicroUsd: 0, purchases: [], keys: [], usageEvents: [] });
  // The checkout hand-off is the one route this spec fulfils itself: nothing leaves localhost.
  await page.route(`${CHECKOUT_URL}**`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<h1>Stripe Checkout (stand-in)</h1>' }),
  );

  const billingText = async () => {
    await page.goto('/settings/organization/billing');
    await expect(main(page)).toContainText(TIERS.standard.name);
    return main(page).innerText();
  };

  let billingBefore = '';
  let successUrl = '';
  let laptopSecret = '';
  let laptopId = 0;
  let ciId = 0;
  let purchaseId = '';

  await chapter(CHAPTERS[0], async () => {
    billingBefore = await billingText();
    expect(billingBefore).toContain((777).toLocaleString('en-US'));
    await page.goto('/settings/organization');
    const billingLink = page.getByRole('link', { name: TS.billing, exact: true });
    const keysLink = page.getByRole('link', { name: TS.apiKeys, exact: true });
    await expect(billingLink).toBeVisible();
    await expect(keysLink).toBeVisible();
    // Directly after Billing & plans, in the same group.
    const [b, k] = await Promise.all([billingLink.boundingBox(), keysLink.boundingBox()]);
    expect(k!.y).toBeGreaterThan(b!.y);
    await beat();
    await keysLink.click();
    await page.waitForURL((url) => url.pathname === API_KEYS_PAGE_PATH);
    await expect(main(page).getByRole('heading', { name: TK.title, exact: true })).toBeVisible();

    const balance = main(page).getByTestId('api-balance');
    await expect(balance.getByTestId('api-balance-figure')).toHaveText('$0.00');
    await expect(balance).toContainText(TK.balance.caption);
    const zero = balance.getByTestId('api-balance-zero');
    await expect(zero).toContainText(TK.balance.zeroNoticeLead);
    await expect(zero.getByRole('link', { name: TK.balance.zeroNoticeLink })).toHaveAttribute(
      'href',
      '#buy',
    );
    await expect(main(page).getByText(TK.keys.list.emptyTitle)).toBeVisible();
    await expect(main(page).getByTestId('key-row')).toHaveCount(0);
    await beat();
  });

  await chapter(CHAPTERS[1], async () => {
    const buy = main(page).getByTestId('buy-api-balance');
    const amount = buy.getByLabel(TK.buy.amountLabel);
    await amount.fill('4');
    await expect(buy).toContainText(fill(TK.buy.errBelowMinimum, { minimum: '$5.00' }));
    await amount.press('Enter');
    await beat();
    expect(asked('POST', '/v1/api-balance/checkout-session')).toHaveLength(0);
    expect(new URL(page.url()).pathname).toBe(API_KEYS_PAGE_PATH);
  });

  await chapter(CHAPTERS[2], async () => {
    const buy = main(page).getByTestId('buy-api-balance');
    await buy.getByLabel(TK.buy.amountLabel).fill('10');
    const preview = buy.getByTestId('buy-preview');
    await expect(preview).toContainText(TK.buy.previewReceive);
    await expect(preview).toContainText('$10.00');
    await expect(preview).toContainText('$0.80');
    await expect(preview).toContainText('$10.80');
    expect(asked('POST', '/v1/api-balance/checkout-session')).toHaveLength(0);
    await beat();
    await buy.getByRole('button', { name: TK.buy.continue }).click();
    await page.waitForURL(`${CHECKOUT_URL}**`);
    const requests = asked('POST', '/v1/api-balance/checkout-session');
    expect(requests).toHaveLength(1);
    const body = requests[0]!.body as Record<string, unknown>;
    expect(body['amountCents']).toBe(1000);
    expect(body['coreOrganizationId']).toBe(orgId);
    successUrl = String(body['successUrl']);
    expect(successUrl.endsWith(`${API_KEYS_PAGE_PATH}?${CHECKOUT_MARKER}=success`)).toBe(true);
    expect(
      String(body['cancelUrl']).endsWith(`${API_KEYS_PAGE_PATH}?${CHECKOUT_MARKER}=cancel`),
    ).toBe(true);
    await beat();
  });

  await chapter(CHAPTERS[3], async () => {
    await page.goto(successUrl);
    const rows = main(page).getByTestId('purchase-row');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(TK.purchases.status.open);
    await expect(rows.first()).toContainText('$10.00');
    await expect(rows.first()).toContainText('$0.80');
    await expect(rows.first()).toContainText('$10.80');
    // Returning alone raises nothing.
    await expect(main(page).getByTestId('api-balance-figure')).toHaveText('$0.00');
    await beat();

    purchaseId = readSelfServeApiFixture().orgs[orgId]!.purchases![0]!.id;
    markSelfServePurchasePaid(orgId, purchaseId); // the webhook's stand-in
    await openKeysPage(page);
    await expect(main(page).getByTestId('purchase-row').first()).toContainText(
      TK.purchases.status.paid,
    );
    await expect(main(page).getByTestId('api-balance-figure')).toHaveText('$10.00');
    await beat();

    // Billing & plans is exactly what it was: same plan, same Motir AI credits.
    const billingAfter = await billingText();
    expect(billingAfter).toContain(TIERS.standard.name);
    expect(billingAfter).toContain((777).toLocaleString('en-US'));
    await openKeysPage(page);
  });

  await chapter(CHAPTERS[4], async () => {
    resetSelfServeApiJournal();
    const mint = main(page).getByTestId('mint-key');
    await mint.getByLabel(TK.keys.mint.nameLabel, { exact: true }).fill('laptop');
    await mint.getByRole('button', { name: TK.keys.mint.create }).click();
    const reveal = page.getByRole('dialog').getByTestId('secret-reveal');
    await expect(reveal).toBeVisible();
    await expect(reveal).toContainText(TK.keys.reveal.warning);
    await expect(reveal.getByRole('button', { name: TK.keys.reveal.copy })).toBeVisible();
    laptopSecret = (await reveal.getByTestId('secret-value').innerText()).trim();
    expect(laptopSecret).toMatch(/^sk-[a-z0-9]{20,}$/);
    await beat();
    const [req] = asked('POST', GATEWAY_KEYS);
    expect(req!.body).toMatchObject({
      coreOrganizationId: orgId,
      name: 'laptop',
      expiresAt: 0,
      quotaUsd: null,
      models: null,
    });
    expect(Object.keys(req!.body as object)).not.toContain('projectId');
    await page.getByRole('dialog').getByRole('button', { name: TK.keys.reveal.done }).click();
    await expect(reveal).toHaveCount(0);

    await page.reload();
    const row = keyRow(page, 'laptop');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(TK.keys.list.status.active);
    await expect(row).toContainText(TK.keys.list.noExpiry);
    await expect(row).toContainText(TK.keys.list.allModels);
    const stored = readSelfServeApiFixture().orgs[orgId]!.keys!.find((k) => k.name === 'laptop')!;
    laptopId = stored.keyId;
    await expect(row).toContainText(stored.prefix);
    // The secret is on no page once the reveal is closed.
    expect(await page.locator('body').innerText()).not.toContain(laptopSecret);
    expect(await page.content()).not.toContain(laptopSecret);
    await beat();
  });

  await chapter(CHAPTERS[5], async () => {
    resetSelfServeApiJournal();
    const mint = main(page).getByTestId('mint-key');
    const expiresOn = utcDay(30);
    await mint.getByLabel(TK.keys.mint.nameLabel, { exact: true }).fill('ci');
    await mint.getByLabel(TK.keys.mint.expiresLabel).fill(expiresOn);
    await mint.getByLabel(TK.keys.mint.quotaLabel).fill('2');
    // The picker groups the price list's models by provider: every provider starts
    // selected and collapsed, so only the two provider boxes are in the page.
    const picker = mint.getByRole('group', { name: TK.keys.mint.modelsLegend });
    const alibaba = picker.getByRole('checkbox', { name: /^Alibaba Cloud,/ });
    const zai = picker.getByRole('checkbox', { name: /^Z\.ai,/ });
    await expect(picker.getByRole('checkbox')).toHaveCount(2);
    await expect(alibaba).toHaveAttribute('aria-checked', 'true');
    await expect(zai).toHaveAttribute('aria-checked', 'true');
    // Opening a provider shows its model and changes nothing that is selected.
    await picker
      .getByRole('button', { name: fill(TK.keys.mint.groupLabel, { provider: 'Alibaba Cloud' }) })
      .click();
    await expect(picker.getByRole('checkbox', { name: /^qwen-turbo,/ })).toBeVisible();
    await expect(alibaba).toHaveAttribute('aria-checked', 'true');
    // Clearing a provider clears all of its models: the key is limited to the other.
    await zai.click();
    await expect(zai).toHaveAttribute('aria-checked', 'false');
    await beat();
    await mint.getByRole('button', { name: TK.keys.mint.create }).click();
    await expect(page.getByRole('dialog').getByTestId('secret-reveal')).toBeVisible();
    await page.getByRole('button', { name: TK.keys.reveal.done }).click();

    const [req] = asked('POST', GATEWAY_KEYS);
    const body = req!.body as Record<string, unknown>;
    expect(body).toMatchObject({ name: 'ci', quotaUsd: 2, models: ['qwen-turbo'] });
    // The expiry is a unix-seconds instant inside the chosen UTC day.
    const expiresAt = body['expiresAt'] as number;
    expect(Math.floor(expiresAt / 86_400)).toBe(
      Math.floor(Date.parse(`${expiresOn}T00:00:00Z`) / DAY_MS),
    );

    await page.reload();
    const row = keyRow(page, 'ci');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('$2.00');
    await expect(row).toContainText(fill('1 model', {}));
    await expect(row).not.toContainText(TK.keys.list.noExpiry);
    ciId = readSelfServeApiFixture().orgs[orgId]!.keys!.find((k) => k.name === 'ci')!.keyId;
    await beat();
  });

  await chapter(CHAPTERS[6], async () => {
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY_MS).toISOString();
    const org = readSelfServeApiFixture().orgs[orgId]!;
    patchSelfServeApiOrg(orgId, {
      keys: org.keys!.map((k) =>
        k.keyId === laptopId ? { ...k, lastUsedAt: Math.floor(Date.now() / 1000) - 3_600 } : k,
      ),
      usageEvents: [
        {
          at: at(2),
          selfServeKeyId: String(laptopId),
          model: 'qwen-turbo',
          costMicroUsd: 1.5 * MICRO,
          tokens: 300,
          calls: 3,
        },
        {
          at: at(3),
          selfServeKeyId: String(ciId),
          model: 'wan-image',
          costMicroUsd: 2.25 * MICRO,
          tokens: 0,
          calls: 2,
        },
        // Outside the range the walk applies, so it must not be counted.
        {
          at: at(60),
          selfServeKeyId: String(laptopId),
          model: 'qwen-turbo',
          costMicroUsd: 9 * MICRO,
          tokens: 900,
          calls: 9,
        },
      ],
    });
    await page.reload();

    // The key row carries last used, and spend over the last 30 days.
    await expect(
      main(page).getByRole('columnheader', { name: TK.keys.list.colSpend30 }),
    ).toBeVisible();
    await expect(
      main(page).getByRole('columnheader', { name: TK.keys.list.colLastUsed }),
    ).toBeVisible();
    await expect(keyRow(page, 'laptop')).toContainText('$1.50');
    await expect(keyRow(page, 'laptop')).not.toContainText(TK.keys.list.never);
    await beat();

    const usage = main(page).getByTestId('api-usage');
    await usage.getByLabel(TK.usage.range.startLabel).fill(utcDay(-10));
    await usage.getByLabel(TK.usage.range.endLabel).fill(utcDay(0));
    await usage.getByRole('button', { name: TK.usage.range.apply, exact: true }).click();
    const perKey = usage.getByTestId('usage-key-row');
    await expect(perKey).toHaveCount(2);
    await expect(perKey.filter({ hasText: 'laptop' })).toContainText('$1.50');
    await expect(perKey.filter({ hasText: 'ci' })).toContainText('$2.25');
    const perModel = usage.getByTestId('usage-model-row');
    await expect(perModel).toHaveCount(2);
    await expect(perModel.filter({ hasText: 'qwen-turbo' })).toContainText('$1.50');
    await expect(perModel.filter({ hasText: 'wan-image' })).toContainText('$2.25');
    await expect(usage.getByTestId('usage-total-spend')).toHaveText('$3.75');
    await beat();
  });

  await chapter(CHAPTERS[7], async () => {
    resetSelfServeApiJournal();
    await keyRow(page, 'laptop')
      .getByRole('button', { name: fill(TK.keys.revoke.rowAria, { name: 'laptop' }) })
      .click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText(TK.keys.revoke.body);
    await beat();
    // Nothing has been sent: the confirmation comes first.
    expect(asked('DELETE', GATEWAY_KEYS)).toHaveLength(0);
    await dialog.getByRole('button', { name: TK.keys.revoke.confirm }).click();
    await expect.poll(() => asked('DELETE', `${GATEWAY_KEYS}/${laptopId}`).length).toBe(1);
    // The revoked key leaves the list (MOTIR-13083); the other key stays and is still active.
    await expect(keyRow(page, 'laptop')).toHaveCount(0);
    await expect(keyRow(page, 'ci')).toContainText(TK.keys.list.status.active);
    expect(asked('DELETE', `${GATEWAY_KEYS}/${ciId}`)).toHaveLength(0);
    await beat();
  });

  await chapter(CHAPTERS[8], async () => {
    resetSelfServeApiJournal();
    patchSelfServeApiOrg(orgId, { keyCap: 1 }); // ci is the one live key
    const before = await main(page).getByTestId('key-row').count();
    const mint = main(page).getByTestId('mint-key');
    await mint.getByLabel(TK.keys.mint.nameLabel, { exact: true }).fill('overflow');
    await mint.getByRole('button', { name: TK.keys.mint.create }).click();
    const refusal = main(page).getByTestId('mint-refusal');
    await expect(refusal).toContainText(TK.keys.mint.capReached);
    await expect(main(page).getByTestId('mint-refusal-reason')).toContainText(
      'selfserve_key_cap_reached',
    );
    await expect(page.getByRole('dialog').getByTestId('secret-reveal')).toHaveCount(0);
    await beat();
    await page.reload();
    await expect(main(page).getByTestId('key-row')).toHaveCount(before);
    await expect(keyRow(page, 'overflow')).toHaveCount(0);
  });
});

// ═══ The admin tenant page: suspend result and retry (not recorded) ══════════

test('A platform superadmin suspends an org: its keys are revoked and counted, a failed revoke is reported and retried, and reactivating restores no key', async ({
  page,
}) => {
  // Two tenants, each holding one live key in the gateway's fixture.
  const first = await seedBillingOwner(page, OWNER);
  const secondPerson = await createTestPerson({ ...SECOND_OWNER, password: PASSWORD });
  const { organization: second } = await organizationsService.createOrganization({
    name: 'Second Co',
    actorUserId: secondPerson.id,
  });
  const liveKey = (keyId: number) => ({
    keyId,
    name: `k${keyId}`,
    prefix: `sk-e2e${keyId}`,
    status: 'active' as const,
    createdAt: Math.floor(Date.now() / 1000),
    lastUsedAt: null,
    expiresAt: 0,
    quotaUsd: null,
    models: null,
  });
  patchSelfServeApiOrg(first.organizationId, { keys: [liveKey(1)] });
  patchSelfServeApiOrg(second.id, { keys: [liveKey(2)], orgRevokeFails: true });

  // The operator: a different person, lifted to superadmin.
  await seedBillingOwner(page, STAFF);
  await adminDb.user.update({ where: { email: STAFF }, data: { platformRole: 'superadmin' } });

  const openTenant = async (orgId: string) => {
    const res = await page.goto(`/admin/tenants/${orgId}?tab=operations`);
    expect(res?.status()).toBe(200);
  };
  const suspend = async (orgId: string) => {
    const org = await adminDb.organization.findUniqueOrThrow({ where: { id: orgId } });
    await openTenant(orgId);
    await main(page).getByRole('button', { name: TO.suspend.button, exact: true }).click();
    await page.getByRole('alertdialog').getByTestId('ops-typed-slug').fill(org.slug);
    await page
      .getByRole('alertdialog')
      .getByTestId('ops-reason')
      .fill('Non-payment, ticket ACC-12944');
    await page.getByRole('alertdialog').getByTestId('ops-confirm').click();
    return org;
  };
  const revokeLine = () => main(page).getByTestId('ops-key-revoke');
  const orgWideRevokes = (orgId: string) =>
    journal().filter(
      (j) =>
        j.method === 'DELETE' &&
        j.path.startsWith(GATEWAY_KEYS) &&
        new URL(`http://x${j.path}`).searchParams.get('coreOrganizationId') === orgId,
    );

  // 1. A suspension revokes every key of the org, once, and says how many.
  resetSelfServeApiJournal();
  await suspend(first.organizationId);
  await expect(revokeLine()).toContainText(fill('1 self-serve API key was revoked.', {}));
  expect(orgWideRevokes(first.organizationId)).toHaveLength(1);
  expect(
    readSelfServeApiFixture().orgs[first.organizationId]!.keys!.every(
      (k) => k.status === 'revoked',
    ),
  ).toBe(true);

  // 2. Reactivation restores no key and asks for none.
  resetSelfServeApiJournal();
  await main(page).getByRole('button', { name: TO.reactivate.button, exact: true }).click();
  await page.getByRole('alertdialog').getByTestId('ops-reason').fill('Paid, ticket ACC-12944');
  await page.getByRole('alertdialog').getByTestId('ops-confirm').click();
  await expect(
    main(page).getByRole('button', { name: TO.suspend.button, exact: true }),
  ).toBeVisible();
  expect(
    readSelfServeApiFixture().orgs[first.organizationId]!.keys!.every(
      (k) => k.status === 'revoked',
    ),
  ).toBe(true);
  expect(journal().filter((j) => j.method === 'POST' && j.path.startsWith(GATEWAY_KEYS))).toEqual(
    [],
  );

  // 3. A suspension whose revoke fails still commits, says so, and offers a retry.
  resetSelfServeApiJournal();
  await suspend(second.id);
  await expect(revokeLine()).toContainText(TO.keyRevoke.failed);
  await expect(
    main(page).getByRole('button', { name: TO.reactivate.button, exact: true }),
  ).toBeVisible();
  const committed = await adminDb.organization.findUniqueOrThrow({ where: { id: second.id } });
  expect(committed.suspendedAt).not.toBeNull();
  expect(orgWideRevokes(second.id)).toHaveLength(1);

  // 4. After the fixture is cleared, the retry sends the org-wide revoke again.
  patchSelfServeApiOrg(second.id, { orgRevokeFails: false });
  await revokeLine().getByRole('button', { name: TO.keyRevoke.retry }).click();
  await expect(revokeLine()).toContainText(fill('Retried: 1 self-serve API key was revoked.', {}));
  expect(orgWideRevokes(second.id)).toHaveLength(2);
  expect(
    readSelfServeApiFixture().orgs[second.id]!.keys!.every((k) => k.status === 'revoked'),
  ).toBe(true);
});

// ═══ The receipt ═════════════════════════════════════════════════════════════

test('the recording declares its story, is paced, and is owned by this spec', async () => {
  test.skip(recordingDir === null, 'the recorded test did not run in this worker');
  const dir = recordingDir!;
  const read = (name: string): unknown => JSON.parse(readFileSync(path.join(dir, name), 'utf8'));

  const chapters = read('chapters.json') as { label: string; tSeconds: number }[];
  expect(chapters.map((ch) => ch.label)).toEqual([...CHAPTERS]);
  const offsets = chapters.map((ch) => ch.tSeconds);
  for (let i = 1; i < offsets.length; i++) {
    expect(offsets[i]!, `chapter ${i + 1} starts after chapter ${i}`).toBeGreaterThan(
      offsets[i - 1]!,
    );
  }

  expect(read('acceptance-story.json')).toEqual({ storyKey: STORY });

  const meta = read('recording-meta.json') as { totalSeconds: number; specFile: string };
  const verdict = assessWatchability({ chapters, meta });
  expect(verdict.watchable, verdict.reason ?? '').toBe(true);
  expect(meta.totalSeconds).toBeGreaterThanOrEqual(MIN_WATCHABLE_SECONDS);
  expect(verdict.medianGapSeconds ?? 0).toBeGreaterThanOrEqual(MIN_MEDIAN_CHAPTER_GAP_SECONDS);

  // Owned the way the uploader resolves it: the changed-spec set names this file.
  expect(meta.specFile).toBe(THIS_SPEC);
  expect(isOwnedRecording(meta, new Set([THIS_SPEC]))).toBe(true);

  // The file as executed: the acceptance harness's test, no module mocked, and the
  // synthetic Checkout host the only route this spec fulfils itself.
  const source = readFileSync(path.join(__dirname, path.basename(THIS_SPEC)), 'utf8');
  expect(source).toContain("from './_helpers/acceptance-video'");
  expect(source).not.toMatch(/import \{[^}]*\b(test|expect)\b[^}]*\} from '@playwright\/test'/);
  expect(source.split('acceptanceStory(').length - 1, 'acceptanceStory is called once').toBe(2); // the call and this audit's own name
  const lines = source.split('\n').filter((l) => !l.includes('SELF-AUDIT'));
  const stubs = ['vi.mock', 'context.route(']; // SELF-AUDIT
  for (const stub of stubs) {
    expect(
      lines.filter((l) => l.includes(stub)),
      `no ${stub}`,
    ).toEqual([]); // SELF-AUDIT
  }
  const routes = lines.filter((l) => l.includes('page.route(')); // SELF-AUDIT
  expect(routes, 'only the Checkout host is fulfilled by the spec').toHaveLength(1);
  expect(source).toContain('page.route(`${CHECKOUT_URL}**`'); // SELF-AUDIT
});
