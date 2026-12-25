import type { Locator, Page } from '@playwright/test';
import { test, expect } from '@playwright/test';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import {
  AppDocument,
  APP_DOCUMENT_HEADING,
  seedBuildPage,
  type BuildPageSeed,
} from './_helpers/build-page-seed';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import { BUILD_PAGE_PATH } from '@/lib/onboarding/buildPath';
import en from '@/messages/en.json';

// The build page and the built app's page on a phone (Story MOTIR-8364 · MOTIR-13281). It is
// a MAIN-lane spec because the acceptance lane records at one fixed frame and its guard
// fails a resize. It seeds its own state, so it needs none of that lane's seams, and it
// measures boxes: "visible" is also true of a control pushed half off the screen.

const PHONE = { width: 390, height: 844 };
const copy = en.apps;

test.describe.configure({ timeout: 120_000 });

test.beforeEach(async () => {
  await resetDatabase();
});

test.afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** Sign in at the desk size, make the build's project active, then narrow to a phone. */
async function openOnPhone(page: Page, seed: BuildPageSeed, path: string) {
  await signIn(page, seed.email, seed.password);
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId: seed.userId, workspaceId: seed.workspaceId } },
    data: { activeProjectId: seed.projectId },
  });
  await page.setViewportSize(PHONE);
  await page.goto(path);
}

async function boxOf(target: Locator) {
  await expect(target).toBeVisible();
  const box = await target.boundingBox();
  expect(box).not.toBeNull();
  return box!;
}

/** The whole box lies between the page's left and right edges. */
async function expectFitsAcross(target: Locator, what: string) {
  const box = await boxOf(target);
  expect(box.width, `${what} has a width`).toBeGreaterThan(0);
  expect(box.x, `${what} starts on the page`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `${what} ends on the page`).toBeLessThanOrEqual(PHONE.width);
}

async function expectNoSidewaysScroll(page: Page) {
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(scroll, 'the page does not scroll sideways').toBeLessThanOrEqual(client);
}

const stages = (page: Page) =>
  page.getByRole('main').getByRole('list', { name: copy.progress.stagesLabel });

async function expectStageRowsFit(page: Page) {
  const rows = stages(page).getByRole('listitem');
  await expect(rows).toHaveCount(GENERATION_STAGES.length + 1);
  for (const [i, stage] of GENERATION_STAGES.entries()) {
    const sentence = rows.nth(i).getByText(copy.progress.stage[stage], { exact: true });
    await expectFitsAcross(rows.nth(i), `the ${stage} row`);
    await expectFitsAcross(sentence, `the ${stage} sentence`);
  }
  await expectFitsAcross(rows.last().getByText(copy.deploy.stage), 'the deploy row');
}

test('the progress view fits a phone while a build runs', async ({ page }) => {
  const seed = await seedBuildPage('narrow-progress', {
    stages: ['reading_idea', 'designing_domain'],
  });
  await openOnPhone(page, seed, BUILD_PAGE_PATH);
  const main = page.getByRole('main');

  await expectStageRowsFit(page);
  await expectFitsAcross(
    main.getByRole('heading', { level: 1, name: copy.progress.stage.designing_domain }),
    'the headline',
  );
  await expectFitsAcross(main.getByRole('timer'), 'the elapsed time');
  await expectNoSidewaysScroll(page);
});

test('a failed build and its two ways on fit a phone', async ({ page }) => {
  const seed = await seedBuildPage('narrow-failed', {
    stages: ['reading_idea', 'designing_domain'],
    job: { status: 'failed', reason: 'The code writer gave up.' },
  });
  await openOnPhone(page, seed, BUILD_PAGE_PATH);
  const main = page.getByRole('main');

  await expectFitsAcross(
    main.getByRole('heading', { level: 1, name: copy.stopped.generationFailed }),
    'the failed heading',
  );
  for (const name of [copy.stopped.tryAgain, copy.stopped.makePlan]) {
    await expectFitsAcross(main.getByRole('button', { name }), name);
  }
  await expectStageRowsFit(page);
  await expectNoSidewaysScroll(page);
});

test("the built app's page fills the width of a phone", async ({ page, context }) => {
  const seed = await seedBuildPage('narrow-app', {
    stages: GENERATION_STAGES,
    job: { status: 'succeeded' },
  });
  await AppDocument.at(context, seed.address);
  await openOnPhone(page, seed, builtAppPageHref(seed.buildId));
  const main = page.getByRole('main');
  const region = main.getByRole('region', { name: copy.appPage.frameRegionName });
  const frame = region.getByTitle(seed.address);
  await expect(
    frame.contentFrame().getByRole('heading', { name: APP_DOCUMENT_HEADING }),
  ).toBeVisible();

  // The region takes all of the page but its gutters, which are equal and narrow, and the
  // app takes all of the region but its hairline border.
  const mainBox = await boxOf(main);
  const card = await boxOf(region);
  const app = await boxOf(frame);
  const left = card.x - mainBox.x;
  const right = mainBox.x + mainBox.width - (card.x + card.width);
  expect(mainBox.width).toBe(PHONE.width);
  expect(Math.abs(left - right), 'the two gutters are equal').toBeLessThanOrEqual(1);
  expect(left, 'the gutter is narrow').toBeLessThanOrEqual(24);
  expect(card.width - app.width, 'the app fills its frame').toBeLessThanOrEqual(2);
  expect(app.height, 'the app has room to be used').toBeGreaterThan(PHONE.height / 2);

  await expectFitsAcross(region.getByText(seed.address, { exact: true }), 'the address');
  await expectFitsAcross(region.getByRole('button', { name: copy.appPage.reload }), 'Reload');
  await expectFitsAcross(
    region.getByRole('link', { name: copy.appPage.openInNewTab }),
    'Open in a new tab',
  );
  await expectNoSidewaysScroll(page);
});
