// Acceptance E2E: while an app is being built the person sees what is being written now, can
// stop the build, and is asked whether to go on once the app has spent 80% of its budget
// (Story MOTIR-13273 · Subtask MOTIR-13755).
//
// THE RECORDED WALK (the one test that declares the story): the activity list growing newest
// first and unchanged by a reload; Stop build asking once, cancelled, then confirmed, ending
// the build at the end of the stage it is on; and a second build that pauses at 80%, waits
// through a reload, and goes on to the running app. The same walk runs in Chinese.
//
// THE OTHER TESTS: a build that has reported nothing; Finish up on a first build; a person
// who may only read; and the same three parts on a change to the app, in both languages.
//
// HOW IT IS STEERED. Every build is a real launch from the onboarding entrance and every
// change a real confirm, over the lane's seams. The spec plays the container: it reports
// stages with the job's own token and marks the container exited, and the job worker settles
// the job. What an app has spent is what the gateway's seam answers for its key. No job
// status and no credit row is written here. The app's document is request interception.
//
// THE RECEIPT IS CI's, and the spec never resizes the page: the phone is
// `build-directly-control-narrow.spec.ts`. Every expected string is read from the
// catalogues. Every wait is a committed read, a response armed before the action that makes
// it, or a rendered role.
import type { Locator, Page } from '@playwright/test';
import { createFormatter, createTranslator } from 'next-intl';
import { test, expect } from './_helpers/acceptance-video';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signIn, signUpToOnboarding } from './_helpers/shell-session';
import { setReaderLanguage } from './_helpers/reader-language';
import { assertNoRawKeys } from './_helpers/i18n-walk';
import { freeOrgState, resetBillingFixture, setOrgBillingState } from './_helpers/billing';
import { resetGithubFixture } from './_helpers/repository-set-seed';
import {
  clearAppKeyMintRefusal,
  resetAppKeyRunDebit,
  resetAppKeysJournal,
  resetAppKeyUsage,
  setAppKeyRunDebit,
  setAppKeyUsage,
} from './_helpers/app-keys-seam';
import {
  fakeContainerForJob,
  markContainerExited,
  postJobReport,
  postStageReport,
  postSucceededResult,
} from './_helpers/generation-job-boundary';
import { AppDocument, APP_DOCUMENT_HEADING } from './_helpers/build-page-seed';
import { addViewer, BUILD_DIRECTLY_PASSWORD } from './_helpers/build-directly-seed';
import {
  answerChangeTurn,
  giveExtensionContract,
  resetChangeConversationSeam,
  thinkOnNextTurn,
} from './_helpers/change-conversation-seam';
import {
  deployReaches,
  FIRST_BUILD_COMMIT,
  giveManifest,
  servingApp,
} from './_helpers/direct-deploy';
import { resetPreviewHosting } from './_helpers/preview-hosting';
import { MOTIR_SYSTEM_USER_EMAIL, MOTIR_SYSTEM_USER_NAME } from '@/lib/ai/systemPrincipal';
import { PROJECT_APP_NEAR_BUDGET_FRACTION } from '@/lib/appSurface/appBudget';
import { creditsFromAppQuota } from '@/lib/appSurface/appCredits';
import {
  CONTAINER_REPORTED_STAGES,
  generationJobDispatchId,
  type GenerationJobControl,
} from '@/lib/generationJob/vocabulary';
import { BUILD_DIRECTLY_LIMITS } from '@/lib/hosting/buildDirectlyLimits';
import { CHANGE_STAGES, type StageEventStage } from '@/lib/hosting/changeStageEvents';
import { BUILD_PAGE_PATH } from '@/lib/onboarding/buildPath';
import { PENDING_IDEA_COOKIE } from '@/lib/onboarding/pendingIdea';
import { ORGANIZATION_ROLE } from '@/lib/organizations/roles';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';

type Copy = typeof en;
type Locale = 'en' | 'zh';
const LOCALES: Locale[] = ['en', 'zh'];
const COPY: Record<Locale, Copy> = { en, zh };
/** The app's own copy with its arguments filled in, as the page fills them. */
const wordsOf = (locale: Locale) =>
  createTranslator({ locale, messages: COPY[locale], namespace: 'apps' });
const listOf = (locale: Locale, items: string[]) =>
  createFormatter({ locale }).list(items, { type: 'conjunction' });

const IDEA = 'a booking page for my dog-walking business';
const CHANGE_COMMIT = 'd'.repeat(40);

/** What the person asks for and how Motir restates it. Motir's side is the script's. */
const TALK = {
  en: {
    first: 'Let me note who walks each dog.',
    firstSummary: 'Add a walker to each booking.',
    second: 'Show the next walk first.',
    secondSummary: 'Sort the list of bookings by the time of the walk.',
  },
  zh: {
    first: '让我记录每只狗由谁来遛。',
    firstSummary: '给每个预约加上遛狗人。',
    second: '先显示下一次遛狗。',
    secondSummary: '按遛狗时间排列预约列表。',
  },
} satisfies Record<Locale, Record<string, string>>;

// ── An app's budget, in the gateway's own units ─────────────────────────────

/** What an app may spend while its organisation holds no plan. */
const BUDGET = BUILD_DIRECTLY_LIMITS.free.perAppCreditBudget;
/** The first figure at which the app is asked about. */
const AT_THE_LIMIT = Math.ceil(BUDGET * PROJECT_APP_NEAR_BUDGET_FRACTION);
/** What the stopped runs of these walks cost: well under the limit. */
const A_LITTLE = Math.round(BUDGET / 20);

const main = (page: Page) => page.getByRole('main');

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
  resetChangeConversationSeam();
  resetAppKeysJournal();
  clearAppKeyMintRefusal();
  resetAppKeyUsage();
  resetAppKeyRunDebit();
  resetPreviewHosting('serverless');
});

test.afterAll(async () => {
  resetChangeConversationSeam();
  resetAppKeyUsage();
  resetAppKeyRunDebit();
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── The person and the launch ───────────────────────────────────────────────

interface Owner {
  email: string;
  name: string;
  workspaceId: string;
}

/** A fresh account with credit and no plan, so an app it builds has a budget of its own. */
async function signUpAs(page: Page, email: string, locale: Locale): Promise<Owner> {
  await signUpToOnboarding(page, email);
  const { id, name } = await adminDb.user.findFirstOrThrow({ where: { email } });
  const [{ workspaceId }, { organizationId }] = await Promise.all([
    adminDb.workspaceMembership.findFirstOrThrow({ where: { userId: id } }),
    adminDb.organizationMembership.findFirstOrThrow({
      where: { userId: id, role: ORGANIZATION_ROLE.owner },
    }),
  ]);
  setOrgBillingState(organizationId, freeOrgState(100_000));
  await setReaderLanguage(page, email, locale);
  return { email, name, workspaceId };
}

interface Build {
  jobId: string;
  projectId: string;
  repositoryId: string;
  /** The app's key at the gateway, which is what its spend is asked about. */
  keyId: number;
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
  const keyId = record.gatewayKeyRef!;
  // The gateway answers for the run from now on, so its cost can be fixed when it ends.
  setAppKeyRunDebit(keyId, 0);
  return { jobId, projectId: record.projectId!, repositoryId: record.repositoryId!, keyId };
}

const landedOnBuildPage = (page: Page) =>
  page.waitForURL((url) => url.pathname === BUILD_PAGE_PATH, { timeout: 150_000 });

/** Carry the idea into onboarding, as the public site does, and choose Build it directly. */
async function launch(page: Page, copy: Copy, owner: Owner): Promise<Build> {
  await page.context().addCookies([
    {
      name: PENDING_IDEA_COOKIE,
      value: encodeURIComponent(IDEA),
      url: new URL('/', page.url()).href,
    },
  ]);
  await page.goto('/onboarding');
  await main(page).getByRole('button', { name: copy.onboarding.choice.build }).click();
  await landedOnBuildPage(page);
  return newestBuild(owner.workspaceId);
}

// ── The container's side, and what the server committed ─────────────────────

const jobRow = (jobId: string) => adminDb.generationJob.findUniqueOrThrow({ where: { id: jobId } });

async function expectStatus(jobId: string, status: string) {
  await expect.poll(async () => (await jobRow(jobId)).status, { timeout: 120_000 }).toBe(status);
}

/** The container says it begins `stage`, and is told `control`. */
async function reportStage(
  page: Page,
  jobId: string,
  stage: StageEventStage,
  control: GenerationJobControl = 'continue',
) {
  await expect.poll(() => fakeContainerForJob(jobId) !== undefined, { timeout: 60_000 }).toBe(true);
  expect(await postStageReport(page.request, jobId, stage)).toBe(control);
}

/** The container is gone; the worker's next pass settles the job and fixes what it cost. */
async function exitAndSettle(jobId: string, status: string) {
  markContainerExited(jobId);
  await expectStatus(jobId, status);
  await expect.poll(async () => (await creditOf(jobId)).isFinal, { timeout: 60_000 }).toBe(true);
}

/** What the gateway answers the app's key has used, and has left of its budget. */
const appHasSpent = (keyId: number, quota: number) =>
  setAppKeyUsage(keyId, { usedQuota: quota, remainingQuota: BUDGET - quota });

/** The app has spent 80% of its budget, so the container that reports `stage` is told to
 *  pause. It leaves, and the job waits with nothing running and nothing being spent. */
async function pauseAt(page: Page, { jobId, keyId }: Build, stage: StageEventStage) {
  appHasSpent(keyId, AT_THE_LIMIT);
  await reportStage(page, jobId, stage, 'pause');
  await expectStatus(jobId, 'paused');
  markContainerExited(jobId);
  // The job's place on the fleet comes free with its container; an answer takes it again.
  await expect
    .poll(
      () =>
        adminDb.fleetInFlightSlot.count({
          where: { workload: 'hosted_agent', ref: generationJobDispatchId(jobId) },
        }),
      { timeout: 120_000 },
    )
    .toBe(0);
  expect((await jobRow(jobId)).status).toBe('paused');
}

/** The first build succeeds, and the app goes online by itself. */
async function finishBuild(page: Page, { jobId, repositoryId }: Build) {
  await giveManifest(repositoryId);
  const result = { useCase: 'internal_tool', hasMultipleDestinations: false };
  expect(await postSucceededResult(page.request, jobId, result)).toBe(200);
  await exitAndSettle(jobId, 'succeeded');
  await deployReaches(repositoryId, 'online');
}

/** What the job's own run is on record as having cost. */
const creditOf = (jobId: string) =>
  adminDb.directRunCredit.findUniqueOrThrow({ where: { generationJobId: jobId } });
const creditsOf = async (jobId: string) => (await creditOf(jobId)).creditsSpent;

// ── The activity list ───────────────────────────────────────────────────────

const activity = (scope: Locator, copy: Copy) =>
  scope.getByRole('list', { name: copy.apps.activity.label });

/** One line per stage, newest first, each the catalogue's own sentence; the newest is marked
 *  while the run works and none is once it does not. */
async function expectActivity(
  scope: Locator,
  copy: Copy,
  stages: readonly StageEventStage[],
  working = true,
) {
  const lines = activity(scope, copy).getByRole('listitem');
  await expect(lines).toHaveCount(stages.length);
  for (const [i, stage] of stages.entries()) {
    const line = lines.nth(i);
    await expect(line.getByText(copy.apps.activity.stage[stage], { exact: true })).toBeVisible();
    await expect(line.getByText(copy.apps.activity.now, { exact: true })).toHaveCount(
      working && i === 0 ? 1 : 0,
    );
  }
}

// ── Stop build ──────────────────────────────────────────────────────────────

const stopButton = (scope: Locator, copy: Copy) =>
  scope.getByRole('button', { name: copy.apps.stop.label, exact: true });
const stopDialog = (page: Page, copy: Copy) =>
  page.getByRole('dialog', { name: copy.apps.stop.confirmTitle });

/** Stop build asks once, and says what a stop does. */
async function openStop(page: Page, scope: Locator, copy: Copy) {
  await stopButton(scope, copy).click();
  await expect(stopDialog(page, copy).getByText(copy.apps.stop.confirmBody)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(1);
}

/** Cancelled, nothing was asked of the build. */
async function cancelStop(page: Page, scope: Locator, copy: Copy, jobId: string) {
  await stopDialog(page, copy)
    .getByRole('button', { name: copy.apps.stop.cancel, exact: true })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(stopButton(scope, copy)).toBeEnabled();
  expect(await jobRow(jobId)).toMatchObject({ status: 'running', stopRequestedAt: null });
}

/** Confirmed, the request is on record and the build is still on its stage. */
async function confirmStop(page: Page, copy: Copy, jobId: string) {
  const asked = page.waitForResponse((r) => r.url().endsWith(`/${jobId}/stop`));
  await stopDialog(page, copy)
    .getByRole('button', { name: copy.apps.stop.confirmAction, exact: true })
    .click();
  expect((await asked).status()).toBe(200);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const job = await jobRow(jobId);
  expect(job.status).toBe('running');
  expect(job.stopRequestedAt).not.toBeNull();
}

/** A stopped run says what it finished, what it cost and who stopped it, and nothing else
 *  reads as an ending: no failure, and no success. */
async function expectStopped(
  scope: Locator,
  locale: Locale,
  notice: Locator,
  said: { jobId: string; finished: string[]; cost: number; by: string },
) {
  const copy = COPY[locale];
  const words = wordsOf(locale);
  await expect(notice.getByText(copy.apps.stop.stoppedHeading, { exact: true })).toBeVisible();
  await expect(
    notice.getByText(words('stop.stoppedFinished', { stages: listOf(locale, said.finished) })),
  ).toBeVisible();
  expect(await creditsOf(said.jobId)).toBe(said.cost);
  await expect(notice.getByText(words('stop.stoppedCost', { credits: said.cost }))).toBeVisible();
  await expect(notice.getByText(words('stop.stoppedBy', { name: said.by }))).toBeVisible();
  await expect(scope.getByRole('alert')).toHaveCount(0);
  await expect(scope.getByText(copy.apps.stopped.generationFailed)).toHaveCount(0);
  await expect(scope.getByRole('link', { name: copy.apps.progress.openApp })).toHaveCount(0);
  await expect(stopButton(scope, copy)).toHaveCount(0);
}

const stoppedNotice = (page: Page, copy: Copy) =>
  main(page).getByRole('status').filter({ hasText: copy.apps.stop.stoppedHeading });

// ── The 80% check-in ────────────────────────────────────────────────────────

const checkIn = (scope: Locator, copy: Copy) =>
  scope.getByRole('status').filter({ hasText: copy.apps.checkIn.title });
const answerButton = (scope: Locator, copy: Copy, answer: 'keepBuilding' | 'finishUp') =>
  checkIn(scope, copy).getByRole('button', { name: copy.apps.checkIn[answer], exact: true });

/** The pause says where the build stands and offers both answers; there is nothing to stop. */
async function expectCheckIn(scope: Locator, copy: Copy) {
  await expect(checkIn(scope, copy).getByText(copy.apps.checkIn.body)).toBeVisible();
  await expect(scope.getByText(copy.apps.checkIn.pausedStatus, { exact: true })).toBeVisible();
  await expect(answerButton(scope, copy, 'keepBuilding')).toBeEnabled();
  await expect(answerButton(scope, copy, 'finishUp')).toBeEnabled();
  await expect(stopButton(scope, copy)).toHaveCount(0);
}

/** The answer reaches the job, which runs again; the question goes away by itself. */
async function answer(
  page: Page,
  scope: Locator,
  copy: Copy,
  jobId: string,
  given: 'keepBuilding' | 'finishUp',
) {
  const asked = page.waitForResponse((r) => r.url().endsWith(`/${jobId}/check-in`));
  await answerButton(scope, copy, given).click();
  expect((await asked).status()).toBe(200);
  await expectStatus(jobId, 'running');
  await expect(checkIn(scope, copy)).toHaveCount(0);
}

// ── What the page's words are ───────────────────────────────────────────────

/** The three parts' own sentences, with those that take an argument left out. */
const englishOf = (copy: Copy) => {
  const { activity: a, stop, checkIn: c } = copy.apps;
  return [a.label, ...Object.values(a.stage), ...Object.values(stop), ...Object.values(c)].filter(
    (sentence) => !sentence.includes('{'),
  );
};

/** No raw key is on screen, and outside English no English sentence is left in place. */
async function expectItsWords(page: Page, locale: Locale, what: string) {
  await assertNoRawKeys(page, `${what} (${locale})`);
  if (locale === 'en') return;
  const text = await page.evaluate(() => document.body.innerText);
  expect(
    englishOf(en).filter((sentence) => text.includes(sentence)),
    `English left on ${what}`,
  ).toEqual([]);
}

interface Pace {
  chapter: (label: string, body: () => Promise<void>) => Promise<void>;
  beat: () => Promise<void>;
}

// ── The recorded walk, in either language ───────────────────────────────────

async function walk(page: Page, locale: Locale, { chapter, beat }: Pace) {
  const copy = COPY[locale];
  const { progress, stopped } = copy.apps;
  const owner = await signUpAs(page, `build-control-${locale}@example.com`, locale);
  let build!: Build;

  await chapter('The build starts, and the page says what is being written', async () => {
    build = await launch(page, copy, owner);
    await expectActivity(main(page), copy, ['reading_idea']);
    await beat();
    const document = await page.evaluateHandle(() => window.document);
    await reportStage(page, build.jobId, 'designing_domain');
    await expectActivity(main(page), copy, ['designing_domain', 'reading_idea']);
    expect(await document.evaluate((d) => d === window.document && d.defaultView !== null)).toBe(
      true,
    );
    await expectItsWords(page, locale, 'the build being written');
    await beat();
  });

  await chapter('A reload shows the same lines', async () => {
    await page.reload();
    await expectActivity(main(page), copy, ['designing_domain', 'reading_idea']);
    await beat();
  });

  await chapter('Stop build asks once, and Cancel leaves the build running', async () => {
    await openStop(page, main(page), copy);
    await expectItsWords(page, locale, 'the confirmation');
    await beat();
    await cancelStop(page, main(page), copy, build.jobId);
    await beat();
  });

  await chapter('Confirmed, the build stops at the end of the stage it is on', async () => {
    setAppKeyRunDebit(build.keyId, A_LITTLE);
    await openStop(page, main(page), copy);
    await beat();
    await confirmStop(page, copy, build.jobId);
    await expect(stoppedNotice(page, copy)).toHaveCount(0);
    await reportStage(page, build.jobId, 'writing_schema', 'stop');
    const lines = ['writing_schema', 'designing_domain', 'reading_idea'] as const;
    await expectActivity(main(page), copy, lines);
    await beat();
    await exitAndSettle(build.jobId, 'stopped');
    await expect(
      main(page).getByRole('heading', { level: 1, name: copy.apps.stop.stoppedHeading }),
    ).toBeVisible();
    await expectStopped(main(page), locale, stoppedNotice(page, copy), {
      jobId: build.jobId,
      finished: [progress.stage.reading_idea, progress.stage.designing_domain],
      cost: creditsFromAppQuota(A_LITTLE),
      by: owner.name,
    });
    // The build ended there: a later stage is not taken, and none ever appears.
    expect(
      await postJobReport(page.request, build.jobId, { kind: 'stage', stage: 'writing_screens' }),
    ).toBe(409);
    await page.reload();
    await expectActivity(main(page), copy, lines, false);
    await expectItsWords(page, locale, 'the stopped build');
    await beat();
  });

  await chapter('A second build pauses at 80% of its budget and asks', async () => {
    await main(page).getByRole('button', { name: stopped.tryAgain }).click();
    build = await newestBuild(owner.workspaceId, 2);
    await landedOnBuildPage(page);
    await expectActivity(main(page), copy, ['reading_idea']);
    await reportStage(page, build.jobId, 'designing_domain');
    await expectActivity(main(page), copy, ['designing_domain', 'reading_idea']);
    await pauseAt(page, build, 'writing_schema');
    await expectCheckIn(main(page), copy);
    await expectActivity(
      main(page),
      copy,
      ['writing_schema', 'designing_domain', 'reading_idea'],
      false,
    );
    await expectItsWords(page, locale, 'the check-in');
    await beat();
  });

  await chapter('Left unanswered, it is still paused and spends nothing', async () => {
    const spent = await creditsOf(build.jobId);
    await page.reload();
    await expectCheckIn(main(page), copy);
    expect((await jobRow(build.jobId)).status).toBe('paused');
    expect(fakeContainerForJob(build.jobId)?.record.gone).toBe(true);
    expect(await creditsOf(build.jobId)).toBe(spent);
    await beat();
  });

  await chapter('Keep building carries on from the stage it paused at', async () => {
    await answer(page, main(page), copy, build.jobId, 'keepBuilding');
    const lines = ['writing_schema', 'designing_domain', 'reading_idea'] as const;
    await expectActivity(main(page), copy, lines);
    // The container that carries on reports the stage it takes up; no line comes twice.
    await reportStage(page, build.jobId, 'writing_schema');
    await expectActivity(main(page), copy, lines);
    await beat();
    await reportStage(page, build.jobId, 'writing_screens');
    await expectActivity(main(page), copy, ['writing_screens', ...lines]);
    await beat();
  });

  await chapter('The build finishes, and the app is there to open', async () => {
    await finishBuild(page, build);
    await expect(main(page).getByRole('link', { name: progress.openApp })).toBeVisible();
    const everyStage = ['finishing', ...[...CONTAINER_REPORTED_STAGES].reverse(), 'reading_idea'];
    await expectActivity(main(page), copy, everyStage as StageEventStage[], false);
    await expect(stopButton(main(page), copy)).toHaveCount(0);
    await beat();
  });
}

test('a person watches what is written, stops a build, and answers the 80% check-in', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-13273');
  await walk(page, 'en', { chapter, beat });
});

test('the same walk in Chinese reads in the catalogue’s words', async ({ page, chapter, beat }) => {
  await walk(page, 'zh', { chapter, beat });
});

// ── The first build's other cases ───────────────────────────────────────────

test('before the first stage event the activity list claims nothing', async ({
  page,
  chapter,
  beat,
}) => {
  const owner = await signUpAs(page, 'build-control-first@example.com', 'en');
  const { jobId } = await launch(page, en, owner);

  await chapter('With no stage reported there is no list and no line', async () => {
    // The worker reports the first stage within moments, so the moment before it is put back
    // rather than raced: the stage's row is lifted out, and returned exactly as it was.
    const first = await adminDb.generationStageEvent.findFirstOrThrow({
      where: { generationJobId: jobId },
    });
    await adminDb.generationStageEvent.delete({ where: { id: first.id } });
    await page.goto(BUILD_PAGE_PATH);
    await expect(
      main(page).getByRole('heading', { level: 1, name: en.apps.progress.starting }),
    ).toBeVisible();
    await expect(activity(main(page), en)).toHaveCount(0);
    await expect(main(page).getByText(en.apps.activity.label)).toHaveCount(0);
    await expect(main(page).getByText(en.apps.activity.now, { exact: true })).toHaveCount(0);
    await beat();
    await adminDb.generationStageEvent.create({ data: first });
    await expectActivity(main(page), en, ['reading_idea']);
    await beat();
  });
});

test('Finish up skips the stages that are left and finishes what exists', async ({
  page,
  chapter,
  beat,
}) => {
  const owner = await signUpAs(page, 'build-control-finish@example.com', 'en');
  const build = await launch(page, en, owner);

  await chapter('The build is paused at 80% of its budget', async () => {
    await reportStage(page, build.jobId, 'designing_domain');
    await pauseAt(page, build, 'writing_schema');
    await expectCheckIn(main(page), en);
    await beat();
  });

  await chapter('Finish up ends it with no line for a stage it skipped', async () => {
    await answer(page, main(page), en, build.jobId, 'finishUp');
    await reportStage(page, build.jobId, 'writing_schema', 'finish_up');
    await finishBuild(page, build);
    await expect(main(page).getByRole('link', { name: en.apps.progress.openApp })).toBeVisible();
    await expectActivity(
      main(page),
      en,
      ['finishing', 'writing_schema', 'designing_domain', 'reading_idea'],
      false,
    );
    await expect(checkIn(main(page), en)).toHaveCount(0);
    await beat();
  });
});

test('a person who may only read sees the list and is offered nothing', async ({
  page,
  chapter,
  beat,
}) => {
  const owner = await signUpAs(page, 'build-control-owner@example.com', 'en');
  const build = await launch(page, en, owner);
  const { jobId } = build;
  await reportStage(page, jobId, 'designing_domain');

  /** Asked directly with their own session, both doors refuse and the job does not move. */
  const expectRefused = async () => {
    const before = await jobRow(jobId);
    for (const [door, data] of [
      ['stop', undefined],
      ['check-in', { answer: 'keep_building' }],
    ] as const) {
      const response = await page.request.post(`/api/generation-jobs/${jobId}/${door}`, { data });
      expect(response.status()).toBe(403);
      expect(await response.json()).toMatchObject({ permission: 'app:deploy' });
    }
    expect(await jobRow(jobId)).toEqual(before);
  };

  await chapter('While the build runs they read the same lines, with no Stop build', async () => {
    const email = await addViewer(owner, build.projectId, 'control');
    await page.context().clearCookies();
    await signIn(page, email, BUILD_DIRECTLY_PASSWORD);
    await page.goto(BUILD_PAGE_PATH);
    await expectActivity(main(page), en, ['designing_domain', 'reading_idea']);
    await expect(main(page).getByText(en.apps.stop.label)).toHaveCount(0);
    await expectRefused();
    await beat();
  });

  await chapter('While it is paused they read that it waits, with no answer to give', async () => {
    await pauseAt(page, build, 'writing_schema');
    await expect(checkIn(main(page), en).getByText(en.apps.checkIn.pausedStatus)).toBeVisible();
    await expect(checkIn(main(page), en).getByRole('button')).toHaveCount(0);
    await expect(main(page).getByText(en.apps.stop.label)).toHaveCount(0);
    await expectRefused();
    await beat();
  });
});

// ── The same three parts on a change to the app ─────────────────────────────

const conversation = (page: Page, copy: Copy) =>
  main(page).getByRole('region', { name: copy.apps.change.title });
const runStatus = (page: Page, copy: Copy) =>
  conversation(page, copy).getByTestId('change-run-status');

/** Ask for a change, have Motir restate it, and confirm it; answers the job it started. */
async function startChange(page: Page, copy: Copy, text: string, summary: string) {
  const { composer, summary: restated } = copy.apps.change;
  const region = conversation(page, copy);
  thinkOnNextTurn();
  await region.getByRole('textbox', { name: composer.placeholder }).fill(text);
  await region.getByRole('button', { name: composer.send, exact: true }).click();
  await expect(
    region.getByRole('log').getByRole('status').filter({ hasText: copy.apps.change.thinking }),
  ).toBeVisible();
  answerChangeTurn({ kind: 'change_summary', summary });
  await expect(region.getByText(summary)).toBeVisible({ timeout: 30_000 });
  const started = page.waitForResponse((r) => r.url().endsWith('/api/apps/change/confirm'));
  await region.getByRole('button', { name: restated.confirm }).click();
  const answered = await started;
  expect(answered.status()).toBe(200);
  const { jobId } = (await answered.json()) as { jobId: string };
  await expect(runStatus(page, copy)).toHaveAttribute('data-job', jobId);
  await expect(runStatus(page, copy)).toHaveAttribute('data-state', 'running');
  return jobId;
}

async function expectAppShown(page: Page, copy: Copy, address: string) {
  const frame = main(page)
    .getByRole('region', { name: copy.apps.appPage.frameRegionName })
    .getByTitle(address);
  await expect(
    frame.contentFrame().getByRole('heading', { name: APP_DOCUMENT_HEADING }),
  ).toBeVisible();
}

for (const locale of LOCALES) {
  test(`a change shows its lines, stops, and pauses at the app’s 80% (${locale})`, async ({
    page,
    chapter,
    beat,
  }) => {
    const copy = COPY[locale];
    const talk = TALK[locale];
    const { change, progress } = copy.apps;
    const [entities, screens, logic] = CHANGE_STAGES;
    const owner = await signUpAs(page, `build-control-change-${locale}@example.com`, locale);
    const app = await launch(page, copy, owner);
    // The first build spent most of the way to the limit, and the changes spend a little.
    const mostOfIt = AT_THE_LIMIT - 2 * A_LITTLE;
    appHasSpent(app.keyId, mostOfIt);
    setAppKeyRunDebit(app.keyId, mostOfIt);
    await giveExtensionContract(app.repositoryId);
    await finishBuild(page, app);
    const { address } = await servingApp(app.repositoryId);
    await AppDocument.at(page.context(), address);
    setAppKeyRunDebit(app.keyId, A_LITTLE);
    await page.goto(BUILD_PAGE_PATH);
    const run = runStatus(page, copy);

    await chapter('The change lists what it is writing', async () => {
      const jobId = await startChange(page, copy, talk.first, talk.firstSummary);
      await expect(activity(run, copy)).toHaveCount(0);
      await reportStage(page, jobId, entities!);
      await expectActivity(run, copy, [entities!]);
      await expectItsWords(page, locale, 'the change being written');
      await beat();
      await openStop(page, run, copy);
      await beat();
      await cancelStop(page, run, copy, jobId);
      await openStop(page, run, copy);
      await confirmStop(page, copy, jobId);
      await reportStage(page, jobId, screens!, 'stop');
      await expectActivity(run, copy, [screens!, entities!]);
      await exitAndSettle(jobId, 'stopped');
    });

    await chapter('Stopped, the app is still the version before', async () => {
      const { generationJobId } = await adminDb.directChange.findFirstOrThrow({
        where: { projectId: app.projectId },
      });
      await expect(run).toHaveAttribute('data-state', 'stopped');
      const notice = run.getByRole('status').filter({ hasText: copy.apps.stop.stoppedHeading });
      await expectStopped(run, locale, notice, {
        jobId: generationJobId!,
        finished: [change.stage[entities!]],
        cost: creditsFromAppQuota(A_LITTLE),
        by: owner.name,
      });
      await expect(notice.getByText(change.run.previousVersion)).toBeVisible();
      await expectActivity(run, copy, [screens!, entities!], false);
      await expectAppShown(page, copy, address);
      expect(await servingApp(app.repositoryId)).toMatchObject({
        commitSha: FIRST_BUILD_COMMIT,
        address,
      });
      expect(
        await adminDb.directDeploy.count({ where: { projectRepositoryId: app.repositoryId } }),
      ).toBe(1);
      await expectItsWords(page, locale, 'the stopped change');
      await beat();
    });

    let second!: Build;
    await chapter('The next change pauses once the app has spent 80%', async () => {
      const jobId = await startChange(page, copy, talk.second, talk.secondSummary);
      second = { ...app, jobId };
      await reportStage(page, jobId, entities!);
      await pauseAt(page, second, screens!);
      await expect(run).toHaveAttribute('data-state', 'paused');
      await expectCheckIn(run, copy);
      await expectActivity(run, copy, [screens!, entities!], false);
      // It is the app's total that reached the limit: the change itself has spent far less.
      expect(await creditsOf(jobId)).toBeLessThan((await creditsOf(app.jobId)) / 2);
      await expectItsWords(page, locale, 'the paused change');
      await beat();
    });

    await chapter('Finish up puts what is written online', async () => {
      const { jobId, repositoryId } = second;
      await answer(page, run, copy, jobId, 'finishUp');
      await reportStage(page, jobId, screens!, 'finish_up');
      expect(
        await postJobReport(page.request, jobId, {
          kind: 'result',
          outcome: 'succeeded',
          useCase: 'internal_tool',
          commitSha: CHANGE_COMMIT,
          entities: [
            { id: 'entity-booking', name: 'Booking', filePath: 'prisma/schema/domain.prisma' },
          ],
          screens: [
            { id: 'screen-bookings', name: 'Bookings', filePath: 'app/(authed)/bookings/page.tsx' },
          ],
          hasMultipleDestinations: false,
        }),
      ).toBe(200);
      await exitAndSettle(jobId, 'succeeded');
      await deployReaches(repositoryId, 'online', CHANGE_COMMIT);
      await expect(run).toHaveAttribute('data-state', 'live', { timeout: 60_000 });
      await expectActivity(run, copy, [screens!, entities!], false);
      await expect(run.getByText(copy.apps.activity.stage[logic!])).toHaveCount(0);
      await expect(run.getByRole('link', { name: progress.openApp })).toBeVisible();
      expect((await servingApp(repositoryId)).commitSha).toBe(CHANGE_COMMIT);
      await beat();
    });
  });
}
