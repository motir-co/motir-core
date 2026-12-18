import { expect, test } from '@playwright/test';
import { resetDatabase, db } from './_helpers/db-reset';
import { seedBillingOwner } from './_helpers/billing';

// Story MOTIR-12472 · MOTIR-12946 — the SELF-HOST gate for the API keys page, the
// inverse of the cloud-on journeys and the twin of `billing-selfhost.spec.ts`. This
// spec runs in the MAIN (off-cloud) lane (no MOTIR_CLOUD), so it asserts the page does
// not exist: its route answers 404 and the organization settings page offers no link
// to it. A cloud-on server cannot answer 404, which is why this is not in the
// acceptance lane with the rest of the page's states.

test.describe.configure({ timeout: 90_000 });

test.beforeEach(async () => {
  await resetDatabase();
});

test.afterAll(async () => {
  await db.$disconnect();
});

test('self-host: the API keys route 404s and the organization settings nav has no link to it', async ({
  page,
}) => {
  const seed = await seedBillingOwner(page, 'e2e-api-keys-selfhost@example.com');

  // The commercial surface does not exist off-cloud → notFound() (404).
  const resp = await page.goto('/settings/organization/api-keys');
  expect(resp?.status()).toBe(404);

  // The organization settings page renders no nav row (or any link) to it.
  await page.goto('/settings/organization');
  await expect(page.getByRole('main')).toBeVisible();
  await expect(page.locator('a[href="/settings/organization/api-keys"]')).toHaveCount(0);

  expect(seed.organizationId).toBeTruthy();
});
