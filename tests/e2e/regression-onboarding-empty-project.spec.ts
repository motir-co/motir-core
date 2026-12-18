// Regression E2E — AN EMPTY PROJECT IS NOT THE ORGANISATION'S REPOSITORIES
// (bug MOTIR-12964).
//
// The organisation has code connected; THIS project has none and no work items.
// Plan with AI must say so (no repository named), the planner's answer is
// "set up a new project", and "Set up my project" must open the new-project
// entrance — never the import flow it used to be bounced into. The two start-fresh
// entrances also stay put when opened directly with the planner's verdict.
//
// Same seams as `regression-onboarding-routing.spec.ts`: the grant mirror is real,
// the routing verdict is declared on the jobs fixture at the open-core boundary.
import { test, expect, FIRST_PAINT_MS } from './_helpers/promoted-regression';
import type { Page } from '@playwright/test';
import { resetDatabase } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import {
  declareRoutingVerdict,
  seedConnectedOnlyRepository,
  seedRoutingJourney,
  ROUTING_JOURNEY_PASSWORD,
} from './_helpers/onboarding-routing-seed';

test.describe.configure({ timeout: 240_000 });

const EMAIL = 'routing-empty-org-code@e2e.motir.test';

async function openPlanWindow(page: Page): Promise<void> {
  const dispatched = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === '/api/ai/plan/route-onboarding' &&
      r.request().method() === 'POST',
  );
  await page.goto('/roadmap?plan=project&planFrom=project');
  await expect(page.getByRole('dialog')).toBeVisible({ timeout: FIRST_PAINT_MS });
  expect((await dispatched).status()).toBe(200);
}

test('an empty project in an organisation with connected code goes to the new-project flow', async ({
  page,
}) => {
  await resetDatabase();
  const seed = await seedRoutingJourney(EMAIL, { identifier: 'REMP' });
  // Connected in the organisation, linked to NO project.
  const orgRepo = await seedConnectedOnlyRepository(seed.workspaceId);
  declareRoutingVerdict({
    outcome: 'onboard_new_project',
    message: "There's nothing here yet for me to plan from.",
  });

  await signIn(page, EMAIL, ROUTING_JOURNEY_PASSWORD);
  await openPlanWindow(page);

  // Criterion 1: the reading screen names no repository.
  const reading = page.getByRole('dialog').getByTestId('planning-reading-state');
  await expect(reading).toContainText('no repository connected here yet');
  await expect(reading).not.toContainText(orgRepo);

  // Criterion 2: the button opens the new-project entrance, and stays there.
  await page.getByRole('button', { name: 'Set up my project' }).click();
  await page.waitForURL(/\/onboarding\?/);
  expect(new URL(page.url()).pathname).toBe('/onboarding');
  expect(page.url()).toContain('via=onboard_new_project');

  // Criterion 3: the discovery entrance stays put too, with and without the verdict.
  await page.goto('/onboarding/discovery?via=onboard_new_project');
  expect(new URL(page.url()).pathname).toBe('/onboarding/discovery');
  await page.goto('/onboarding/discovery');
  expect(new URL(page.url()).pathname).toBe('/onboarding/discovery');
  await page.goto('/onboarding');
  expect(new URL(page.url()).pathname).toBe('/onboarding');
});
