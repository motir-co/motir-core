import type { Locator, Page } from '@playwright/test';
import { test, expect } from '@playwright/test';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import { seedBuildPage, type BuildPageSeed } from './_helpers/build-page-seed';
import { addViewer } from './_helpers/build-directly-seed';
import type { GenerationStage } from '@/lib/hosting/generationStageEvents';
import { BUILD_PAGE_PATH } from '@/lib/onboarding/buildPath';
import en from '@/messages/en.json';
import { seedRunCredit } from '../buildDirectly/buildProgressFixtures';

// The activity list, Stop build and the 80% check-in on a phone, and with less motion asked
// for (Story MOTIR-13273 · MOTIR-13755). It is a MAIN-lane spec because the acceptance lane
// records at one fixed frame and its guard fails a resize. It seeds its own state, so it
// needs none of that lane's seams, and it measures boxes: "visible" is also true of a
// control pushed half off the screen.

const PHONE = { width: 390, height: 844 };
const copy = en.apps;
const STAGES = ['reading_idea', 'designing_domain', 'writing_schema'] as const;

test.describe.configure({ timeout: 120_000 });

test.beforeEach(async () => {
  await resetDatabase();
});

test.afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const main = (page: Page) => page.getByRole('main');
const activity = (page: Page) => main(page).getByRole('list', { name: copy.activity.label });
const stopButton = (page: Page) =>
  main(page).getByRole('button', { name: copy.stop.label, exact: true });
const stopDialog = (page: Page) => page.getByRole('dialog', { name: copy.stop.confirmTitle });
const checkIn = (page: Page) =>
  main(page).getByRole('status').filter({ hasText: copy.checkIn.title });

/** Sign in at the desk size, make the build's project active, then narrow to a phone. */
async function openOnPhone(page: Page, seed: BuildPageSeed, email = seed.email) {
  await signIn(page, email, seed.password);
  const { id: userId } = await adminDb.user.findUniqueOrThrow({ where: { email } });
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId, workspaceId: seed.workspaceId } },
    data: { activeProjectId: seed.projectId },
  });
  await page.setViewportSize(PHONE);
  await page.goto(BUILD_PAGE_PATH);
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

async function expectActivityFits(page: Page, stages: readonly GenerationStage[]) {
  const lines = activity(page).getByRole('listitem');
  await expect(lines).toHaveCount(stages.length);
  for (const [i, stage] of [...stages].reverse().entries()) {
    await expectFitsAcross(lines.nth(i), `the ${stage} line`);
    await expectFitsAcross(
      lines.nth(i).getByText(copy.activity.stage[stage], { exact: true }),
      `the ${stage} sentence`,
    );
  }
}

/** Drawn whole: nothing in it is animating, and nothing is held back at part opacity. */
async function expectAtRest(target: Locator, what: string) {
  await expect(target).toBeVisible();
  await expect
    .poll(
      () =>
        target.evaluate(
          (element) =>
            element
              .getAnimations({ subtree: true })
              .filter((animation) => animation.playState === 'running').length,
        ),
      { message: `${what} is not animating` },
    )
    .toBe(0);
  await expect(target, `${what} is fully drawn`).toHaveCSS('opacity', '1');
}

test('the activity list and the confirmation fit a phone while a build runs', async ({ page }) => {
  const seed = await seedBuildPage('narrow-control', { stages: STAGES });
  await openOnPhone(page, seed);

  await expectActivityFits(page, STAGES);
  const now = activity(page).getByText(copy.activity.now, { exact: true });
  await expectFitsAcross(now, 'the newest line’s mark');
  await expectFitsAcross(stopButton(page), 'Stop build');
  await expectNoSidewaysScroll(page);

  await stopButton(page).click();
  const dialog = stopDialog(page);
  await expectAtRest(dialog, 'the confirmation');
  await expectFitsAcross(dialog, 'the confirmation');
  const box = await boxOf(dialog);
  expect(box.y, 'the confirmation starts on the screen').toBeGreaterThanOrEqual(0);
  expect(box.y + box.height, 'the confirmation ends on the screen').toBeLessThanOrEqual(
    PHONE.height,
  );
  await expectFitsAcross(dialog.getByText(copy.stop.confirmBody), 'what a stop does');
  for (const name of [copy.stop.cancel, copy.stop.confirmAction]) {
    await expectFitsAcross(dialog.getByRole('button', { name, exact: true }), name);
  }
  await expectNoSidewaysScroll(page);
});

test('a paused build’s check-in fits a phone, with and without its answers', async ({ page }) => {
  const seed = await seedBuildPage('narrow-paused', { stages: STAGES, job: { status: 'paused' } });
  const viewer = await addViewer(seed, seed.projectId, 'narrow-paused');
  await openOnPhone(page, seed);

  await expectFitsAcross(checkIn(page), 'the check-in');
  const { title, pausedStatus, body, keepBuilding, finishUp } = copy.checkIn;
  for (const sentence of [title, pausedStatus, body]) {
    await expectFitsAcross(checkIn(page).getByText(sentence, { exact: true }), sentence);
  }
  for (const name of [keepBuilding, finishUp]) {
    await expectFitsAcross(checkIn(page).getByRole('button', { name, exact: true }), name);
  }
  await expectActivityFits(page, STAGES);
  await expectNoSidewaysScroll(page);

  // The person who may only read is told the same and offered neither answer.
  await page.context().clearCookies();
  await openOnPhone(page, seed, viewer);
  await expectFitsAcross(checkIn(page), 'the check-in of a reader');
  await expect(checkIn(page).getByRole('button')).toHaveCount(0);
  await expectActivityFits(page, STAGES);
  await expectNoSidewaysScroll(page);
});

test('a stopped build’s state fits a phone', async ({ page }) => {
  const seed = await seedBuildPage('narrow-stopped', {
    stages: STAGES,
    job: { status: 'stopped' },
  });
  await seedRunCredit({ ...seed, ownerId: seed.userId }, seed.jobId, 1_080);
  await openOnPhone(page, seed);

  const { stoppedHeading } = copy.stop;
  const notice = main(page).getByRole('status').filter({ hasText: stoppedHeading });
  await expectFitsAcross(notice, 'the stopped state');
  await expectFitsAcross(
    notice.getByRole('heading', { level: 1, name: stoppedHeading }),
    'its heading',
  );
  // What was finished, what it cost and who stopped it.
  const facts = notice.getByRole('paragraph');
  await expect(facts).toHaveCount(3);
  for (const i of [0, 1, 2]) await expectFitsAcross(facts.nth(i), `fact ${i + 1}`);
  for (const name of [copy.stopped.tryAgain, copy.stopped.makePlan]) {
    await expectFitsAcross(main(page).getByRole('button', { name }), name);
  }
  await expectActivityFits(page, STAGES);
  await expectNoSidewaysScroll(page);
});

test('with less motion asked for, the three parts are drawn at rest', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const running = await seedBuildPage('still-running', { stages: STAGES });
  await openOnPhone(page, running);
  await expectAtRest(activity(page), 'the activity list');

  // A request that is out says so in a word, where a spinner would turn.
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route(
    (url) => url.pathname.endsWith(`/${running.jobId}/stop`),
    async (route) => {
      await held;
      await route.fulfill({ json: { accepted: true } });
    },
  );
  await stopButton(page).click();
  await expectAtRest(stopDialog(page), 'the confirmation');
  await stopDialog(page)
    .getByRole('button', { name: copy.stop.confirmAction, exact: true })
    .click();
  await expect(
    stopDialog(page).getByRole('button', { name: en.common.loading, exact: true }),
  ).toBeDisabled();
  await expectAtRest(stopDialog(page), 'the confirmation while the request is out');
  answer();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await adminDb.generationJob.update({
    where: { id: running.jobId },
    data: { status: 'paused', pausedAt: new Date() },
  });
  await expectAtRest(checkIn(page), 'the check-in');
  await expectAtRest(activity(page), 'the activity list of a paused build');
});
