// E2E — the onboarding ENTRANCE fork (Subtask 7.22.4 / MOTIR-1462).
//
// `/onboarding` is now the idea-first entrance fork (designed by MOTIR-1461); the
// discovery chat moved to `/onboarding/discovery`. This spec proves the fork's two
// exits route correctly, end to end against the real stack:
//   • Start planning → forwards to the discovery chat (/onboarding/discovery),
//     which renders its composer (the idea is carried via the same preserved-idea
//     cookie the chat already seeds from).
//   • Import an existing project → the migrate wizard (/onboarding/migrate,
//     MOTIR-934), whose optional Import step reaches the importer (MOTIR-942)
//     at /onboarding/import.
//
// motir-ai has no presence in CI, so the discovery hub's single browser-reachable
// read (`/api/ai/pre-plan`) is stubbed for the render, exactly as the other
// onboarding specs do.

import { expect, test } from '@playwright/test';
import { resetDatabase } from './_helpers/db-reset';
import { signUp, createFirstProject } from './_helpers/shell-session';

// Browser sign-up + project + cold-compiled /onboarding + /onboarding/discovery
// comfortably exceed the 30s default.
test.describe.configure({ timeout: 120_000 });

test.beforeEach(async () => {
  await resetDatabase();
});

test('Start planning routes the entrance into the discovery chat', async ({ page }) => {
  await signUp(page, `entrance-start-${Date.now()}@example.com`);
  await createFirstProject(page, 'Invoicer');

  // The hub reads /api/ai/pre-plan on mount (motir-ai is absent in CI) — stub the
  // empty resume so it renders its chat composer instead of an error.
  await page.route('**/api/ai/pre-plan', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ session: null, docs: [], catalog: null }),
    }),
  );

  await page.goto('/onboarding');
  await expect(page.getByRole('heading', { name: 'Vibe the project' })).toBeVisible();

  await page
    .getByRole('textbox', { name: 'What are you building?' })
    .fill('A booking app for a hair salon where clients pick a stylist and time.');
  await page.getByRole('button', { name: /^start$/i }).click();

  // A typed idea now stops at the choice step (MOTIR-8360); Make a plan forwards
  // to the discovery chat surface, which renders its composer.
  await page.waitForURL((url) => url.pathname === '/onboarding');
  await page.getByRole('button', { name: 'Make a plan' }).click();
  await page.waitForURL('**/onboarding/discovery');
  await expect(page.getByRole('textbox', { name: 'Reply, or ask a question…' })).toBeVisible();
});

test('the existing-project door routes to the migrate wizard', async ({ page }) => {
  await signUp(page, `entrance-migrate-${Date.now()}@example.com`);
  await createFirstProject(page, 'Invoicer');

  await page.goto('/onboarding');
  // The import door is the idea card's last row (MOTIR-8935): "Already have a
  // project?" and the "Import project" button.
  await expect(page.getByRole('main').getByText('Already have a project?')).toBeVisible();
  await page.getByRole('link', { name: /^import project$/i }).click();

  // The entrance's existing-project door routes to the migrate wizard
  // (MOTIR-934); its optional Import step reaches the importer (MOTIR-942) at
  // /onboarding/import. No run exists yet → the wizard's Start panel.
  await page.waitForURL('**/onboarding/migrate');
  await expect(page.getByRole('heading', { name: 'Migrate an existing codebase' })).toBeVisible();
});

test('the "See how Motir works" link opens the explainer in a new tab', async ({ page }) => {
  await signUp(page, `entrance-howitworks-${Date.now()}@example.com`);
  await createFirstProject(page, 'Invoicer');

  await page.goto('/onboarding');
  // The entrance holds an idea the person may be half-way through typing, so the
  // explainer opens in a NEW TAB (design Revision 1, MOTIR-8253): wait on the
  // popup event — the authoritative signal — not on the opener's URL.
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('link', { name: /see how motir works/i }).click();
  const popup = await popupPromise;

  await popup.waitForURL('**/onboarding/how-it-works');
  await expect(
    popup.getByRole('heading', { level: 1, name: 'AI does the work. You make the calls.' }),
  ).toBeVisible();
  await expect(popup.getByRole('link', { name: 'Back to start' })).toBeVisible();
  // The opener stays on the entrance.
  expect(new URL(page.url()).pathname).toBe('/onboarding');
});
