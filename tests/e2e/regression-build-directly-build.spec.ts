// Regression E2E — an app built directly: its progress while it is made, and the running app
// alone once it is (Story MOTIR-8364 · Subtask MOTIR-13281).
//
// THE RECORDED WALK (the one chaptered test that declares the story): Build it directly lands
// on the build page; the starting line, then the stages one by one with the elapsed time
// ticking and no reload; a mid-run reload showing the same progress; the finished build's
// Open app; the app in its frame, Reload and Open in a new tab; the opening state; and the
// app that cannot be reached, with Try again bringing it back.
//
// THE OTHER TESTS walk the unhappy states: a failed build, no credit reported, a launch
// refused, a launch that failed, a stalled build, a blocked progress poll, the not-found
// addresses, a multi-tenant idea, and both pages in zh.
//
// HOW IT IS STEERED. Every build is a real launch from the onboarding entrance over the
// lane's seams. The spec plays the container: it posts reports with the job's own report
// token and marks the container exited, and the job worker settles the job. No job status is
// written here. The app's document is request interception (`AppDocument`); what is proved is
// Motir's frame, never a deployed app.
//
// THE RECEIPT IS CI's, and the spec never resizes the page. Every expected string is read
// from the catalogues. Every wait is a committed read, a request armed before the action
// that makes it, or a rendered role.
import type { Page } from '@playwright/test';
import { test, expect } from './_helpers/promoted-regression';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signIn, signUpToOnboarding } from './_helpers/shell-session';
import { setReaderLanguage } from './_helpers/reader-language';
import { assertNoRawKeys } from './_helpers/i18n-walk';
import { expectNotFound, switchProject } from './_helpers/project-access-flows';
import {
  freeOrgState,
  paidOrgState,
  resetBillingFixture,
  setOrgBillingState,
} from './_helpers/billing';
import { resetGithubFixture } from './_helpers/repository-set-seed';
import {
  clearAppKeyMintRefusal,
  refuseAppKeyMint,
  resetAppKeysJournal,
} from './_helpers/app-keys-seam';
import {
  fakeContainerForJob,
  markContainerExited,
  postJobReport,
  postSucceededResult,
} from './_helpers/generation-job-boundary';
import {
  AppDocument,
  APP_DOCUMENT_HEADING,
  giveAppAddress,
  seedBuildPage,
} from './_helpers/build-page-seed';
import { deployReaches, giveManifest } from './_helpers/direct-deploy';
import { resetPreviewHosting } from './_helpers/preview-hosting';
import { MOTIR_SYSTEM_USER_EMAIL, MOTIR_SYSTEM_USER_NAME } from '@/lib/ai/systemPrincipal';
import { CONTAINER_REPORTED_STAGES } from '@/lib/generationJob/vocabulary';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { GENERATION_STAGES, type GenerationStage } from '@/lib/hosting/generationStageEvents';
import { BUILD_PAGE_PATH } from '@/lib/onboarding/buildPath';
import { PENDING_IDEA_COOKIE } from '@/lib/onboarding/pendingIdea';
import { ORGANIZATION_ROLE } from '@/lib/organizations/roles';
import { BUILD_STALLED_AFTER_MS } from '@/lib/services/buildProgressService';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';

const OWN_USE = 'a booking page for my dog-walking business';
const MULTI =
  'a booking platform many dog-walking businesses use to take bookings from their own customers';
const FAILURE = 'The screens did not pass their own checks.';
/** Words neither page may show: where the code lives, and what a direct build is not. */
const FORBIDDEN = /repositor|prototype|仓库|代码库|原型/i;

type Copy = typeof en;

const main = (page: Page) => page.getByRole('main');
/** A catalogue sentence with its one argument filled in. */
const filled = (sentence: string, name: string, value: string) =>
  sentence.replace(`{${name}}`, value);

test.describe.configure({ timeout: 480_000 });

test.beforeEach(async () => {
  await resetDatabase();
  // The Motir system account signs the write a success makes; the reset emptied the table
  // the migration provisioned it in.
  await adminDb.user.upsert({
    where: { email: MOTIR_SYSTEM_USER_EMAIL },
    update: {},
    create: { email: MOTIR_SYSTEM_USER_EMAIL, name: MOTIR_SYSTEM_USER_NAME, emailVerified: true },
  });
  resetBillingFixture();
  resetGithubFixture();
  resetAppKeysJournal();
  clearAppKeyMintRefusal();
  resetPreviewHosting('serverless');
});

test.afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── The person and the launch ───────────────────────────────────────────────

interface Account {
  email: string;
  workspaceId: string;
  organizationId: string;
}

/** A fresh account on the onboarding entrance, with credit unless `credit` says otherwise. */
async function signUpAs(page: Page, email: string, credit = paidOrgState({ balance: 100_000 })) {
  await signUpToOnboarding(page, email);
  const user = await adminDb.user.findFirstOrThrow({ where: { email } });
  const [membership, organization] = await Promise.all([
    adminDb.workspaceMembership.findFirstOrThrow({ where: { userId: user.id } }),
    adminDb.organizationMembership.findFirstOrThrow({
      where: { userId: user.id, role: ORGANIZATION_ROLE.owner },
    }),
  ]);
  setOrgBillingState(organization.organizationId, credit);
  const account: Account = {
    email,
    workspaceId: membership.workspaceId,
    organizationId: organization.organizationId,
  };
  return account;
}

/** Carry `idea` into onboarding, as the public site does. */
async function carryIdea(page: Page, idea: string) {
  await page.context().addCookies([
    {
      name: PENDING_IDEA_COOKIE,
      value: encodeURIComponent(idea),
      url: new URL('/', page.url()).href,
    },
  ]);
  await page.goto('/onboarding');
}

/** Build it directly: the lead button for an own-use idea, the quiet link beside a plan. */
async function pickBuild(page: Page, idea: string) {
  await carryIdea(page, idea);
  const role = idea === MULTI ? 'link' : 'button';
  await main(page).getByRole(role, { name: en.onboarding.choice.build }).click();
}

const landedOnBuildPage = (page: Page) =>
  page.waitForURL((url) => url.pathname === BUILD_PAGE_PATH, { timeout: 150_000 });

interface Build {
  recordId: string;
  jobId: string;
  projectId: string;
  repositoryId: string;
}

/** The workspace's newest launched build, once its job has read the idea. */
async function newestBuild(workspaceId: string, count = 1): Promise<Build> {
  const launched = { workspaceId, outcome: 'launched' as const };
  await expect
    .poll(() => adminDb.buildRecord.count({ where: launched }), { timeout: 60_000 })
    .toBe(count);
  const record = await adminDb.buildRecord.findFirstOrThrow({
    where: launched,
    orderBy: { createdAt: 'desc' },
  });
  const jobId = record.generationJobId!;
  await expect
    .poll(() => adminDb.generationStageEvent.count({ where: { generationJobId: jobId } }), {
      timeout: 60_000,
    })
    .toBe(1);
  return {
    recordId: record.id,
    jobId,
    projectId: record.projectId!,
    repositoryId: record.repositoryId!,
  };
}

async function launch(page: Page, account: Account, idea = OWN_USE): Promise<Build> {
  await pickBuild(page, idea);
  await landedOnBuildPage(page);
  return newestBuild(account.workspaceId);
}

// ── The container's side ────────────────────────────────────────────────────

async function reportStage(page: Page, jobId: string, stage: GenerationStage) {
  await expect.poll(() => fakeContainerForJob(jobId) !== undefined, { timeout: 60_000 }).toBe(true);
  expect(await postJobReport(page.request, jobId, { kind: 'stage', stage })).toBe(200);
}

/** The container is gone; the worker's next pass settles the job. */
async function exitAndSettle(jobId: string, status: string) {
  markContainerExited(jobId);
  await expect
    .poll(
      async () => (await adminDb.generationJob.findUniqueOrThrow({ where: { id: jobId } })).status,
      { timeout: 120_000 },
    )
    .toBe(status);
}

/** The build succeeds, and the app goes online by itself. */
async function succeed(page: Page, { jobId, repositoryId }: Build, useCase = 'internal_tool') {
  await giveManifest(repositoryId);
  await expect.poll(() => fakeContainerForJob(jobId) !== undefined, { timeout: 60_000 }).toBe(true);
  expect(
    await postSucceededResult(page.request, jobId, { useCase, hasMultipleDestinations: false }),
  ).toBe(200);
  await exitAndSettle(jobId, 'succeeded');
  await deployReaches(repositoryId, 'online');
}

async function endShort(
  page: Page,
  jobId: string,
  outcome: 'failed' | 'no_credit',
  reason: string,
) {
  expect(await postJobReport(page.request, jobId, { kind: 'result', outcome, reason })).toBe(200);
  await exitAndSettle(jobId, outcome === 'failed' ? 'failed' : 'stopped_for_no_credit');
}

// ── What the build page shows ───────────────────────────────────────────────

type Mark = 'done' | 'inProgress' | 'waiting' | 'failed' | 'stopped';

/** Every stage row, in order, with `at` marked `mark`, those before it done, the rest waiting. */
async function expectStages(page: Page, copy: Copy, at: GenerationStage, mark: Mark) {
  const { stagesLabel, stage: sentence, marker } = copy.apps.progress;
  const rows = main(page).getByRole('list', { name: stagesLabel }).getByRole('listitem');
  // The deploy is the row after them: it waits until the build has succeeded.
  await expect(rows).toHaveCount(GENERATION_STAGES.length + 1);
  await expect(rows.last()).toContainText(copy.apps.deploy.stage);
  const deployed = at === 'finishing' && mark === 'done' ? 'done' : 'waiting';
  await expect(rows.last().getByRole('img', { name: marker[deployed] })).toBeVisible();
  const reached = GENERATION_STAGES.indexOf(at);
  for (const [i, stage] of GENERATION_STAGES.entries()) {
    const expected = i < reached ? 'done' : i === reached ? mark : 'waiting';
    await expect(rows.nth(i)).toContainText(sentence[stage]);
    await expect(rows.nth(i).getByRole('img', { name: marker[expected] })).toBeVisible();
  }
}

/** The build is at `stage`: the headline says it and its row is the current one. */
async function expectRunningAt(page: Page, copy: Copy, stage: GenerationStage) {
  const sentence = copy.apps.progress.stage[stage];
  await expect(main(page).getByRole('heading', { level: 1, name: sentence })).toBeVisible();
  await expectStages(page, copy, stage, 'inProgress');
}

/** Nothing but the progress page's own words, its clock and `extra`. */
async function expectOnlyProgressWords(page: Page, copy: Copy, extra: string[] = []) {
  const { progress, activity, stopped, deploy, appPage } = copy.apps;
  const known = new Set([
    ...[deploy.trail, deploy.stage, deploy.ready, deploy.heading.online],
    ...Object.values(deploy.preview),
    ...[OWN_USE, MULTI].map((idea) => filled(deploy.idea, 'idea', idea)),
    ...[appPage.addressLabel, appPage.reload, appPage.openInNewTab],
    ...Object.values(progress).flatMap((v) => (typeof v === 'string' ? [v] : Object.values(v))),
    copy.apps.stop.label,
    ...[activity.label, activity.now, ...Object.values(activity.stage)],
    ...Object.values(stopped),
    ...extra,
  ]);
  const lines = (await main(page).innerText())
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !/^\d+(:\d{2})+$/.test(line));
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.filter((line) => !known.has(line))).toEqual([]);
  expect(lines.join('\n')).not.toMatch(FORBIDDEN);
}

/** The stopped notice names the state, and both ways on are offered under it. */
async function expectWaysOn(page: Page, copy: Copy, heading: string) {
  await expect(main(page).getByRole('heading', { level: 1, name: heading })).toBeVisible();
  for (const name of [copy.apps.stopped.tryAgain, copy.apps.stopped.makePlan]) {
    await expect(main(page).getByRole('button', { name })).toBeEnabled();
  }
  await expect(main(page).getByText(copy.apps.deploy.heading.online)).toHaveCount(0);
  await expect(main(page).getByRole('link', { name: copy.apps.progress.openApp })).toHaveCount(0);
}

// ── What the built app's page shows ─────────────────────────────────────────

const frameRegion = (page: Page, copy: Copy) =>
  main(page).getByRole('region', { name: copy.apps.appPage.frameRegionName });

/** The running app is on screen inside the frame at `address`. */
async function expectAppShown(page: Page, copy: Copy, address: string) {
  const frame = frameRegion(page, copy).getByTitle(address);
  await expect(frame).toHaveAttribute('src', `https://${address}`);
  await expect(
    frame.contentFrame().getByRole('heading', { name: APP_DOCUMENT_HEADING }),
  ).toBeVisible();
}

/**
 * The running app is the page's ONLY content. Every word Motir puts on the page is the
 * frame's own bar, so there is no title, description, use case, chip, credit, expiry, place
 * or change control, and its one link is the app's own address.
 */
async function expectAppAlone(page: Page, copy: Copy, address: string) {
  const { addressLabel, reload, openInNewTab } = copy.apps.appPage;
  const words = async () =>
    (await main(page).innerText())
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join(' ');
  await expect.poll(words).toBe([addressLabel, address, reload, openInNewTab].join(' '));
  await expect(main(page).getByRole('heading')).toHaveCount(0);
  await expect(main(page).getByRole('button')).toHaveCount(1);
  await expect(main(page).getByRole('link')).toHaveCount(1);
  await expect(main(page).getByRole('link')).toHaveAttribute('href', `https://${address}`);
}

/** The app's document being asked for inside the page, by the frame. */
const documentRequest = (page: Page, app: AppDocument) =>
  page.waitForRequest((r) => r.url() === app.url && r.isNavigationRequest());

async function reloadFrame(page: Page, copy: Copy, app: AppDocument) {
  const asked = documentRequest(page, app);
  await frameRegion(page, copy).getByRole('button', { name: copy.apps.appPage.reload }).click();
  await asked;
}

/** Hold the app open, then let it answer. */
async function walkOpening(page: Page, copy: Copy, app: AppDocument, look: () => Promise<void>) {
  app.hold();
  await reloadFrame(page, copy, app);
  const opening = frameRegion(page, copy).getByRole('status');
  await expect(opening).toHaveText(filled(copy.apps.appPage.opening, 'address', app.address));
  await look();
  await app.serve();
  await expectAppShown(page, copy, app.address);
}

/** Nothing answers at the address; Try again shows the app once something does. */
async function walkUnreachable(
  page: Page,
  copy: Copy,
  app: AppDocument,
  look: () => Promise<void>,
) {
  const { unreachable, unreachableBody, retry } = copy.apps.appPage;
  app.block();
  await reloadFrame(page, copy, app);
  const region = frameRegion(page, copy);
  await expect(region.getByText(unreachable, { exact: true })).toBeVisible();
  await expect(region.getByText(filled(unreachableBody, 'address', app.address))).toBeVisible();
  await look();
  await app.serve();
  await region.getByRole('button', { name: retry }).click();
  await expectAppShown(page, copy, app.address);
}

// ── The recorded walk ───────────────────────────────────────────────────────

test('a person watches their app being built, then opens the running app', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-8364');
  const account = await signUpAs(page, 'build-page-walk@example.com');
  const { progress } = en.apps;
  let build!: Build;
  let app!: AppDocument;

  await chapter('Build it directly lands on the build page', async () => {
    await carryIdea(page, OWN_USE);
    await beat();
    await main(page).getByRole('button', { name: en.onboarding.choice.build }).click();
    await landedOnBuildPage(page);
    build = await newestBuild(account.workspaceId);
    const rail = page.getByRole('navigation', { name: 'Primary' });
    await expect(rail.getByRole('link', { name: en.shell.nav.build, exact: true })).toHaveAttribute(
      'href',
      BUILD_PAGE_PATH,
    );
  });

  await chapter('Before the first stage the page says the app is starting', async () => {
    // The worker reports the first stage within moments, so the moment before it is put back
    // rather than raced: the stage's row is lifted out, and returned exactly as it was.
    const first = await adminDb.generationStageEvent.findFirstOrThrow({
      where: { generationJobId: build.jobId },
    });
    await adminDb.generationStageEvent.delete({ where: { id: first.id } });
    await page.goto(BUILD_PAGE_PATH);
    await expect(
      main(page).getByRole('heading', { level: 1, name: progress.starting }),
    ).toBeVisible();
    await beat();
    await adminDb.generationStageEvent.create({ data: first });
    await expectRunningAt(page, en, 'reading_idea');
  });

  await chapter('Each stage appears as it is reached, with no reload', async () => {
    const document = await page.evaluateHandle(() => window.document);
    const timer = main(page).getByRole('timer', { name: progress.elapsedLabel });
    for (const stage of CONTAINER_REPORTED_STAGES) {
      const before = await timer.innerText();
      await reportStage(page, build.jobId, stage);
      await expectRunningAt(page, en, stage);
      await expect(timer).not.toHaveText(before);
      await beat();
    }
    expect(await document.evaluate((d) => d === window.document && d.defaultView !== null)).toBe(
      true,
    );
    await expectOnlyProgressWords(page, en);
  });

  await chapter('A reload in the middle shows the same progress', async () => {
    await page.reload();
    await expectRunningAt(page, en, 'writing_screens');
    await expect(main(page).getByText(progress.starting)).toHaveCount(0);
  });

  await chapter('The finished build offers the app', async () => {
    await succeed(page, build);
    await expect(
      main(page).getByRole('heading', { level: 1, name: en.apps.deploy.heading.online }),
    ).toBeVisible();
    await expectStages(page, en, 'finishing', 'done');
    const address = await giveAppAddress(build.repositoryId);
    app = await AppDocument.at(page.context(), address);
    // The frame opened before its address was answered here, so ask for the page again.
    await page.reload();
    await expectAppShown(page, en, address);
    // A finished app can be changed, so its rail also holds the empty change conversation
    // (Story MOTIR-9816). Nothing else is added to the page.
    const { title, help, opening, composer, starters } = en.apps.change;
    await expect(main(page).getByRole('textbox', { name: composer.placeholder })).toBeVisible();
    await expectOnlyProgressWords(page, en, [
      ...[address, title, help, opening],
      ...[composer.placeholder, composer.helper, composer.send],
      ...[starters.addField, starters.addScreen, starters.reword],
    ]);
  });

  await chapter('Open app shows the running app and nothing else', async () => {
    await main(page).getByRole('link', { name: progress.openApp }).click();
    await page.waitForURL((url) => url.pathname === builtAppPageHref(build.recordId));
    await expectAppShown(page, en, app.address);
    await expectAppAlone(page, en, app.address);
  });

  await chapter('Reload asks for the app again, inside its frame', async () => {
    const address = page.url();
    await reloadFrame(page, en, app);
    await expectAppShown(page, en, app.address);
    expect(page.url()).toBe(address);
  });

  await chapter('Open in a new tab opens the app at its own address', async () => {
    const opened = page.waitForEvent('popup');
    await main(page).getByRole('link', { name: en.apps.appPage.openInNewTab }).click();
    const tab = await opened;
    await expect(tab.getByRole('heading', { name: APP_DOCUMENT_HEADING })).toBeVisible();
    expect(tab.url()).toBe(app.url);
    await tab.close();
    // The tab was recorded too, and one test publishes one clip: this one's.
    await tab.video()?.delete();
  });

  await chapter('While the app has not answered, the frame says it is opening', async () => {
    await walkOpening(page, en, app, beat);
  });

  await chapter('An app that cannot be reached says so, and Try again brings it back', async () => {
    await walkUnreachable(page, en, app, beat);
    await expectAppAlone(page, en, app.address);
  });
});

// ── The other states ────────────────────────────────────────────────────────

test('a multi-tenant idea built directly behaves the same on both pages', async ({
  page,
  chapter,
}) => {
  const account = await signUpAs(page, 'build-page-multi@example.com');
  let build!: Build;

  await chapter('The build page asks and says nothing about a use case', async () => {
    build = await launch(page, account, MULTI);
    await expectRunningAt(page, en, 'reading_idea');
    await expectOnlyProgressWords(page, en);
  });

  await chapter('The built app’s page is the running app alone', async () => {
    await succeed(page, build, 'mvp');
    const app = await AppDocument.at(page.context(), await giveAppAddress(build.repositoryId));
    await main(page).getByRole('link', { name: en.apps.progress.openApp }).click();
    await expectAppShown(page, en, app.address);
    await expectAppAlone(page, en, app.address);
  });
});

test('a failed build names the stage and the reason, and Try again is a fresh launch', async ({
  page,
  chapter,
}) => {
  const account = await signUpAs(page, 'build-page-failed@example.com');
  const { stopped, progress } = en.apps;
  const reason = filled(stopped.reason, 'reason', FAILURE);
  const failing = filled(stopped.failingStage, 'stage', progress.stage.writing_schema);
  let build!: Build;

  await chapter('The page says generation failed, where and why', async () => {
    build = await launch(page, account);
    await reportStage(page, build.jobId, 'designing_domain');
    await reportStage(page, build.jobId, 'writing_schema');
    await expectRunningAt(page, en, 'writing_schema');
    await endShort(page, build.jobId, 'failed', FAILURE);
    await expectWaysOn(page, en, stopped.generationFailed);
    await expect(main(page).getByRole('alert')).toContainText(failing);
    await expect(main(page).getByRole('alert')).toContainText(reason);
    await expectStages(page, en, 'writing_schema', 'failed');
    await expectOnlyProgressWords(page, en, [failing, reason]);
  });

  await chapter('Try again builds the same idea with its own repository', async () => {
    const rows = () =>
      Promise.all([
        adminDb.buildRecord.findUniqueOrThrow({ where: { id: build.recordId } }),
        adminDb.generationJob.findUniqueOrThrow({ where: { id: build.jobId } }),
        adminDb.project.findUniqueOrThrow({ where: { id: build.projectId } }),
        adminDb.projectRepo.findMany({ where: { projectId: build.projectId } }),
      ]);
    const before = await rows();
    await main(page).getByRole('button', { name: stopped.tryAgain }).click();
    await page.waitForURL((url) => url.pathname.startsWith('/onboarding/build/'));
    const fresh = await newestBuild(account.workspaceId, 2);
    await landedOnBuildPage(page);
    expect(fresh.projectId).not.toBe(build.projectId);
    expect(fresh.repositoryId).not.toBe(build.repositoryId);
    expect(fresh.jobId).not.toBe(build.jobId);
    // The failed build gained nothing and lost nothing.
    expect(await rows()).toEqual(before);
    await expectRunningAt(page, en, 'reading_idea');
  });
});

test('a build stopped for no credit says so and why, and Make a plan goes on', async ({
  page,
  chapter,
  beat,
}) => {
  const account = await signUpAs(page, 'build-page-no-credit@example.com');
  const { stopped } = en.apps;

  await chapter('The page says the organisation has no credit left', async () => {
    const build = await launch(page, account);
    await reportStage(page, build.jobId, 'designing_domain');
    await endShort(page, build.jobId, 'no_credit', 'The model refused for no credit.');
    await expectWaysOn(page, en, stopped.noCredit);
    // The reason is the one the job recorded when it settled.
    const { reason } = await adminDb.generationJob.findUniqueOrThrow({
      where: { id: build.jobId },
    });
    expect(reason).toBeTruthy();
    await expect(main(page).getByRole('alert')).toContainText(
      filled(stopped.reason, 'reason', reason!),
    );
    await expectStages(page, en, 'designing_domain', 'stopped');
    await beat();
  });

  await chapter('Make a plan takes the idea to planning', async () => {
    await main(page).getByRole('button', { name: stopped.makePlan }).click();
    await page.waitForURL((url) => url.pathname === '/onboarding/discovery');
    expect(await adminDb.generationJob.count()).toBe(1);
  });
});

for (const [label, slug, credit, words, refusal] of [
  [
    'no credit',
    'free',
    freeOrgState(0),
    en.onboarding.choice.blocked.noCredit,
    en.onboarding.build.refusal.noCredit,
  ],
  [
    'an exhausted budget',
    'exhausted',
    paidOrgState({ balance: 0 }),
    en.onboarding.choice.blocked.exhausted,
    en.onboarding.build.refusal.exhausted,
  ],
] as const) {
  test(`with ${label} a direct build is refused on the entrance and no build page is reached`, async ({
    page,
    chapter,
    beat,
  }) => {
    const account = await signUpAs(page, `build-page-refused-${slug}@example.com`, credit);
    const visited: string[] = [];
    page.on('framenavigated', (frame) => visited.push(new URL(frame.url()).pathname));

    await chapter('The entrance says why the build was refused', async () => {
      await pickBuild(page, OWN_USE);
      await page.waitForURL(
        (url) => url.pathname === '/onboarding' && url.searchParams.has('blocked'),
      );
      await expect(main(page).getByText(refusal)).toBeVisible();
      await expect(main(page).getByText(words.heading, { exact: true })).toBeVisible();
      await beat();
    });

    await chapter('Make a plan stays usable, and nothing was built', async () => {
      await expect(main(page).getByRole('link', { name: en.onboarding.choice.plan })).toBeVisible();
      expect(visited).not.toContain(BUILD_PAGE_PATH);
      expect(await adminDb.buildRecord.count()).toBe(0);
      expect(await adminDb.generationJob.count()).toBe(0);
      expect(
        await adminDb.project.count({
          where: { workspaceId: account.workspaceId, kind: 'build_directly' },
        }),
      ).toBe(0);
      await beat();
    });
  });
}

test('a launch that failed says the build did not start, and why', async ({
  page,
  chapter,
  beat,
}) => {
  await signUpAs(page, 'build-page-launch-failed@example.com');
  const { stopped } = en.apps;

  await chapter('The page shows the recorded failure and the ways on', async () => {
    refuseAppKeyMint();
    await pickBuild(page, OWN_USE);
    await landedOnBuildPage(page);
    await expectWaysOn(page, en, stopped.launchFailed);
    const { failureMessage } = await adminDb.buildRecord.findFirstOrThrow();
    expect(failureMessage).toBeTruthy();
    await expect(main(page).getByRole('alert')).toContainText(
      filled(stopped.reason, 'reason', failureMessage!),
    );
    expect(await adminDb.generationJob.count()).toBe(0);
    await beat();
  });

  await chapter('A reload shows the same failure', async () => {
    await page.reload();
    await expectWaysOn(page, en, stopped.launchFailed);
    await beat();
  });
});

test('a build that has gone quiet reads as stalled, with the same ways on', async ({
  page,
  chapter,
  beat,
}) => {
  const account = await signUpAs(page, 'build-page-stalled@example.com');

  await chapter('Past the stated wait the page says the build stopped reporting', async () => {
    const { jobId } = await launch(page, account);
    await reportStage(page, jobId, 'designing_domain');
    await expectRunningAt(page, en, 'designing_domain');
    await beat();
    // The last sign of life is the later of the start and the newest event: age both.
    const quietSince = new Date(Date.now() - BUILD_STALLED_AFTER_MS - 60_000);
    await adminDb.generationJob.update({
      where: { id: jobId },
      data: { createdAt: quietSince, startedAt: quietSince },
    });
    await adminDb.generationStageEvent.updateMany({
      where: { generationJobId: jobId },
      data: { createdAt: quietSince },
    });
    await page.reload();
    await expectWaysOn(page, en, en.apps.stopped.stalled);
    await expect(main(page).getByText(en.apps.stopped.generationFailed)).toHaveCount(0);
    await expectStages(page, en, 'designing_domain', 'inProgress');
    await beat();
  });
});

test('a blocked progress poll keeps the last snapshot, and a reload draws it again', async ({
  page,
  chapter,
}) => {
  const account = await signUpAs(page, 'build-page-poll@example.com');
  const isPoll = (url: string) => /\/api\/generation-jobs\/[^/]+\/progress$/.test(url);
  const failedPoll = () => page.waitForEvent('requestfailed', (r) => isPoll(r.url()));
  const expectSnapshot = async () => {
    await failedPoll();
    await failedPoll();
    await expectRunningAt(page, en, 'designing_domain');
    await expect(main(page).getByText(en.apps.progress.starting)).toHaveCount(0);
    await expect(main(page).getByText(en.apps.readError.title)).toHaveCount(0);
  };

  await chapter('The stages already reached stay on the page', async () => {
    const { jobId } = await launch(page, account);
    await reportStage(page, jobId, 'designing_domain');
    await expectRunningAt(page, en, 'designing_domain');
    await page.route(
      (url) => isPoll(url.href),
      (route) => route.abort(),
    );
    await expectSnapshot();
  });

  await chapter('A reload while the poll is blocked shows the same progress', async () => {
    await page.reload();
    await expectSnapshot();
  });
});

test('addresses that are not this project’s build are not found, and a regular project keeps its app', async ({
  page,
  chapter,
  beat,
}) => {
  const seed = await seedBuildPage('not-found', {
    stages: GENERATION_STAGES,
    job: { status: 'succeeded' },
  });
  const app = await AppDocument.at(page.context(), seed.address);

  await chapter(
    'In a regular project there is no build page, and no other project’s app',
    async () => {
      await signIn(page, seed.email, seed.password);
      await expect(page.getByRole('button', { name: 'Switch project' })).toContainText(
        seed.regularName,
      );
      await expectNotFound(page, BUILD_PAGE_PATH);
      await expectNotFound(page, builtAppPageHref(seed.buildId));
      await expectNotFound(page, builtAppPageHref('no-such-build'));
    },
  );

  await chapter('In its own project the app’s page answers', async () => {
    await switchProject(page, seed.projectName);
    await page.goto(builtAppPageHref(seed.buildId));
    await expectAppShown(page, en, app.address);
    await beat();
  });

  await chapter('The same project made a regular one still shows its app', async () => {
    // The conversion itself is another story's; the kind it leaves behind is what matters.
    await adminDb.project.update({ where: { id: seed.projectId }, data: { kind: 'regular' } });
    await page.goto(builtAppPageHref(seed.buildId));
    await expectAppShown(page, en, app.address);
    await expectAppAlone(page, en, app.address);
    await expectNotFound(page, BUILD_PAGE_PATH);
  });
});

test('in zh both pages read in the catalogue’s words', async ({ page, chapter }) => {
  const account = await signUpAs(page, 'build-page-zh@example.com');
  const { stopped, progress } = zh.apps;

  await chapter('The failed build', async () => {
    const build = await launch(page, account);
    await setReaderLanguage(page, account.email, 'zh');
    await reportStage(page, build.jobId, 'designing_domain');
    await endShort(page, build.jobId, 'failed', FAILURE);
    await page.goto(BUILD_PAGE_PATH);
    await expectWaysOn(page, zh, stopped.generationFailed);
    await expectStages(page, zh, 'designing_domain', 'failed');
    await expectOnlyProgressWords(page, zh, [
      filled(stopped.failingStage, 'stage', progress.stage.designing_domain),
      filled(stopped.reason, 'reason', FAILURE),
    ]);
    await assertNoRawKeys(page, 'the failed build in zh');
  });

  await chapter('The built app’s page, opening and out of reach', async () => {
    await main(page).getByRole('button', { name: stopped.tryAgain }).click();
    const build = await newestBuild(account.workspaceId, 2);
    await landedOnBuildPage(page);
    await succeed(page, build);
    const app = await AppDocument.at(page.context(), await giveAppAddress(build.repositoryId));
    await main(page).getByRole('link', { name: progress.openApp }).click();
    await expectAppShown(page, zh, app.address);
    await expectAppAlone(page, zh, app.address);
    const look = async () => {
      await assertNoRawKeys(page, 'the built app’s page in zh');
      expect(await main(page).innerText()).not.toMatch(FORBIDDEN);
    };
    await walkOpening(page, zh, app, look);
    await walkUnreachable(page, zh, app, look);
  });
});
