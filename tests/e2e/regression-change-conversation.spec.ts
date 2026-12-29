// Regression E2E: a person changes an app that was built directly by talking to Motir, and
// reads every build and change of it on its own page (Story MOTIR-9816 · Subtask MOTIR-13589).
//
// THE RECORDED WALK (the one test that declares the story): the conversation in its empty
// state beside the running app; Build history with the first build; a change that is asked
// about, answered, restated, restated again and confirmed; the four stages while the app
// keeps serving the version before; the change online by itself; and the history with its
// second page. The same walk runs in Chinese.
//
// THE OTHER TESTS, each in both languages: what is refused (a change outside the app's own
// domain, one sent while another is written, and no credit), the runs that end badly, a
// member who may only read and the reads that fail or are slow, and every place that shows
// nothing of the conversation, a project changed into a regular one included.
//
// HOW IT IS STEERED. The launch, the settles and the deploys are the real ones over the
// lane's seams. The spec plays the container: it posts reports with the job's own token and
// marks the container exited. Motir's replies are scripted behind the server
// (`_helpers/change-conversation-seam.ts`). The app's document is request interception.
//
// NOT READ HERE: the paths a change touched. No checkout exists in this lane, so the stored
// manifest and the change's own commit are read instead.
//
// Every expected string is read from the catalogues. Every wait is a committed read, a
// response armed before the action that makes it, or a rendered role.
import type { Page } from '@playwright/test';
import { createTranslator } from 'next-intl';
import { test, expect } from './_helpers/promoted-regression';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { SHELL_PASSWORD, signIn, signUpToOnboarding } from './_helpers/shell-session';
import { setReaderLanguage } from './_helpers/reader-language';
import { assertNoRawKeys } from './_helpers/i18n-walk';
import {
  freeOrgState,
  paidOrgState,
  resetBillingFixture,
  setOrgBillingState,
} from './_helpers/billing';
import { resetGithubFixture } from './_helpers/repository-set-seed';
import { clearAppKeyMintRefusal, resetAppKeysJournal } from './_helpers/app-keys-seam';
import { holdScheduledJob } from './_helpers/scheduled-job-hold';
import {
  fakeContainerForJob,
  markContainerExited,
  postJobReport,
  postSucceededResult,
} from './_helpers/generation-job-boundary';
import { AppDocument, APP_DOCUMENT_HEADING } from './_helpers/build-page-seed';
import { seedBuildDirectly } from './_helpers/build-directly-seed';
import {
  conversionNotice,
  expectConversionDone,
  openConversionNotice,
  openProjectTypeRoom,
  settingsRail,
} from './_helpers/build-directly-conversion';
import {
  answerChangeTurn,
  giveExtensionContract,
  holdChangeRecordReads,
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
import { holdHosting, releaseHosting } from './_helpers/production-seed';
import type { AppChangeTurnResult } from '@/lib/ai/appChangeTurn';
import { MOTIR_SYSTEM_USER_EMAIL, MOTIR_SYSTEM_USER_NAME } from '@/lib/ai/systemPrincipal';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { CHANGE_RUN_STAGES, type ChangeRunStage } from '@/lib/hosting/changeRunState';
import { CHANGE_STAGES } from '@/lib/hosting/changeStageEvents';
import {
  DIRECT_BUILD_BUDGET_SWEEP_CRON,
  directBuildBudgetSweep,
} from '@/lib/jobs/definitions/directBuildBudgetSweep';
import { BUILD_PAGE_PATH } from '@/lib/onboarding/buildPath';
import { PENDING_IDEA_COOKIE } from '@/lib/onboarding/pendingIdea';
import { ORGANIZATION_ROLE } from '@/lib/organizations/roles';
import { BUILD_STALLED_AFTER_MS } from '@/lib/services/buildProgressService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { PROJECT_SETTINGS_ROOT } from '@/lib/settings/projectSettingsNav';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { setWorkspaceRoleFor } from '../helpers/workspaceRoleFixtures';

type Copy = typeof en;
type Locale = 'en' | 'zh';
const LOCALES: Locale[] = ['en', 'zh'];
const COPY: Record<Locale, Copy> = { en, zh };
/** The app's own copy with its arguments filled in, as the page fills them. */
const wordsOf = (locale: Locale) =>
  createTranslator({ locale, messages: COPY[locale], namespace: 'apps' });

const IDEA = 'a booking page for my dog-walking business';
const HISTORY_PATH = '/apps/history';
const CHANGE_ROUTE = '/api/apps/change';
/** What the history reads at once (`listChangeHistory`). */
const HISTORY_PAGE = 20;
const CHANGE_COMMIT = 'd'.repeat(40);
/** Words no screen here may show: where the code lives, and what a direct build is not. */
const FORBIDDEN = /repositor|prototype|仓库|代码库|原型/i;

/** What the person and Motir write to each other. Motir's side is the script's. */
const TALK = {
  en: {
    ask: 'Let me note who walks each dog.\nShow the name on every booking.',
    whoWalks: 'Can one booking have more than one walker?',
    oneWalker: 'Only one walker',
    several: 'Several walkers',
    whichScreen: 'Where should the walker’s name appear?',
    onTheList: 'In the list of bookings, beside the time.',
    summary: 'Add a walker to each booking, and show the name in the list beside the time.',
    more: 'Also let me leave the walker empty.',
    fuller:
      'Add an optional walker to each booking, and show the name in the list beside the time.',
    signIn: 'Let my customers sign in with their phone number.',
    signInPart: 'how people sign in',
    signInRefusal: 'A direct change cannot alter how people sign in.',
    second: 'Make the list of bookings longer.',
    older: 'Older request',
  },
  zh: {
    ask: '让我记录每只狗由谁来遛。\n在每个预约上显示名字。',
    whoWalks: '一个预约可以有多个遛狗人吗？',
    oneWalker: '只有一个遛狗人',
    several: '可以有多个',
    whichScreen: '遛狗人的名字应该显示在哪里？',
    onTheList: '在预约列表里，放在时间旁边。',
    summary: '给每个预约加上遛狗人，并在列表里把名字显示在时间旁边。',
    more: '遛狗人也可以留空。',
    fuller: '给每个预约加上可以留空的遛狗人，并在列表里把名字显示在时间旁边。',
    signIn: '让我的客户用手机号登录。',
    signInPart: '登录方式',
    signInRefusal: '直接修改不能改变登录方式。',
    second: '把预约列表加长。',
    older: '较早的请求',
  },
} satisfies Record<Locale, Record<string, string>>;

const main = (page: Page) => page.getByRole('main');
const rail = (page: Page) => page.getByRole('navigation', { name: 'Primary' });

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
  resetPreviewHosting('serverless');
  releaseHosting();
  // The budget sweep acts on an organisation with no credit left, which is what one test here
  // makes and reads for itself.
  await holdScheduledJob(directBuildBudgetSweep.id, DIRECT_BUILD_BUDGET_SWEEP_CRON);
});

test.afterAll(async () => {
  releaseHosting();
  resetChangeConversationSeam();
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── The people and the app ──────────────────────────────────────────────────

interface Person {
  id: string;
  email: string;
}

interface Owner extends Person {
  workspaceId: string;
  organizationId: string;
}

interface App {
  buildId: string;
  firstJobId: string;
  projectId: string;
  repositoryId: string;
  workspaceId: string;
  address: string;
}

/** A fresh account with credit: its workspace's manager, who may deploy. */
async function signUpAs(page: Page, email: string): Promise<Owner> {
  await signUpToOnboarding(page, email);
  const { id } = await adminDb.user.findFirstOrThrow({ where: { email } });
  const [{ workspaceId }, { organizationId }] = await Promise.all([
    adminDb.workspaceMembership.findFirstOrThrow({ where: { userId: id } }),
    adminDb.organizationMembership.findFirstOrThrow({
      where: { userId: id, role: ORGANIZATION_ROLE.owner },
    }),
  ]);
  setOrgBillingState(organizationId, paidOrgState({ balance: 100_000 }));
  return { id, email, workspaceId, organizationId };
}

/** A member of the workspace: may browse the project, may not deploy. */
async function addMember({ workspaceId, projectId }: App): Promise<Person> {
  const email = `change-member-${workspaceId.slice(-6)}@example.com`;
  const { id } = await usersService.createUser({ email, password: SHELL_PASSWORD, name: 'Mia' });
  await workspacesService.addMember({ userId: id, workspaceId });
  await setWorkspaceRoleFor(id, workspaceId, 'member');
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId: id, workspaceId } },
    data: { activeProjectId: projectId },
  });
  return { id, email };
}

/** Put someone else in front of the same screens, reading in `locale`. The credential form
 *  is always met in English, as a signed-out browser has it. */
async function switchPerson(page: Page, person: Person, locale: Locale) {
  await page.context().clearCookies();
  await adminDb.user.update({ where: { id: person.id }, data: { locale: 'en' } });
  await signIn(page, person.email, SHELL_PASSWORD);
  await setReaderLanguage(page, person.email, locale);
}

async function containerOf(jobId: string) {
  await expect.poll(() => fakeContainerForJob(jobId) !== undefined, { timeout: 60_000 }).toBe(true);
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

/** An idea built directly, up to the app online at its own address. */
async function buildTheApp(page: Page, owner: Owner, locale: Locale): Promise<App> {
  const copy = COPY[locale];
  await setReaderLanguage(page, owner.email, locale);
  await page.context().addCookies([
    {
      name: PENDING_IDEA_COOKIE,
      value: encodeURIComponent(IDEA),
      url: new URL('/', page.url()).href,
    },
  ]);
  await page.goto('/onboarding');
  await main(page).getByRole('button', { name: copy.onboarding.choice.build }).click();
  await page.waitForURL((url) => url.pathname === BUILD_PAGE_PATH, { timeout: 150_000 });
  const launched = { workspaceId: owner.workspaceId, outcome: 'launched' as const };
  await expect
    .poll(() => adminDb.buildRecord.count({ where: launched }), { timeout: 60_000 })
    .toBe(1);
  const record = await adminDb.buildRecord.findFirstOrThrow({ where: launched });
  const firstJobId = record.generationJobId!;
  const repositoryId = record.repositoryId!;
  await giveManifest(repositoryId);
  await giveExtensionContract(repositoryId);
  await containerOf(firstJobId);
  // Before the first build has succeeded there is nothing to change yet.
  await expect(conversation(page, copy)).toHaveCount(0);
  expect(
    await postSucceededResult(page.request, firstJobId, {
      useCase: 'internal_tool',
      hasMultipleDestinations: false,
    }),
  ).toBe(200);
  await exitAndSettle(firstJobId, 'succeeded');
  await deployReaches(repositoryId, 'online');
  const { address } = await servingApp(repositoryId);
  expect(address).toMatch(/\.motir\.e2e$/);
  await AppDocument.at(page.context(), address);
  return {
    buildId: record.id,
    firstJobId,
    projectId: record.projectId!,
    repositoryId,
    workspaceId: owner.workspaceId,
    address,
  };
}

// ── The conversation ────────────────────────────────────────────────────────

const conversation = (page: Page, copy: Copy) =>
  main(page).getByRole('region', { name: copy.apps.change.title });
const thread = (page: Page, copy: Copy) => conversation(page, copy).getByRole('log');
const composer = (page: Page, copy: Copy) =>
  conversation(page, copy).getByRole('textbox', { name: copy.apps.change.composer.placeholder });
const sendButton = (page: Page, copy: Copy) =>
  conversation(page, copy).getByRole('button', {
    name: copy.apps.change.composer.send,
    exact: true,
  });
const confirmButton = (page: Page, copy: Copy) =>
  conversation(page, copy).getByRole('button', { name: copy.apps.change.summary.confirm });
const runStatus = (page: Page, copy: Copy) =>
  conversation(page, copy).getByTestId('change-run-status');
const turnsOf = (page: Page, copy: Copy, kind: string) =>
  thread(page, copy).locator(`[data-kind="${kind}"]`);

async function openBuildPage(page: Page, copy: Copy) {
  await page.goto(BUILD_PAGE_PATH);
  await expect(thread(page, copy)).toContainText(copy.apps.change.opening);
}

/** Motir has the newest turn: the page says so and Send stays off, whatever is typed. */
async function expectThinking(page: Page, copy: Copy, text: string) {
  await expect(thread(page, copy).locator('[data-turn="user"]').last()).toHaveText(text);
  await expect(thread(page, copy).getByRole('status')).toHaveText(copy.apps.change.thinking);
  await composer(page, copy).fill(text);
  await expect(sendButton(page, copy)).toBeDisabled();
  await expect(conversation(page, copy)).toContainText(copy.apps.change.composer.sendBusy);
  await composer(page, copy).fill('');
}

/** Motir answers, and the composer takes the next turn. */
async function answered(page: Page, copy: Copy, reply: AppChangeTurnResult) {
  const before = await turnsOf(page, copy, reply.kind).count();
  answerChangeTurn(reply);
  await expect(turnsOf(page, copy, reply.kind)).toHaveCount(before + 1, { timeout: 30_000 });
  await expect(thread(page, copy).getByRole('status')).toHaveCount(0);
  await composer(page, copy).fill('.');
  await expect(sendButton(page, copy)).toBeEnabled();
  await composer(page, copy).fill('');
}

/** Send one turn from the composer and have Motir answer it. */
async function say(page: Page, copy: Copy, text: string, reply: AppChangeTurnResult) {
  thinkOnNextTurn();
  await composer(page, copy).fill(text);
  await sendButton(page, copy).click();
  await expectThinking(page, copy, text);
  await answered(page, copy, reply);
}

/** Confirm the summary on screen; answers the change it started, as the server wrote it. */
async function confirmChange(page: Page, copy: Copy): Promise<string> {
  const started = page.waitForResponse((r) => r.url().endsWith(`${CHANGE_ROUTE}/confirm`));
  await confirmButton(page, copy).click();
  const answer = await started;
  expect(answer.status()).toBe(200);
  const { jobId } = (await answer.json()) as { jobId: string };
  await expect(runStatus(page, copy)).toHaveAttribute('data-job', jobId);
  return jobId;
}

/** Everything a change can leave behind, as rows. */
async function recordsOf({ projectId, repositoryId }: App) {
  const [changes, jobs, deploys, threads, plans, workItems] = await Promise.all([
    adminDb.directChange.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' } }),
    adminDb.generationJob.count({ where: { projectId } }),
    adminDb.directDeploy.count({ where: { projectRepositoryId: repositoryId } }),
    adminDb.directChangeThread.count({ where: { projectRepositoryId: repositoryId } }),
    adminDb.plan.count({ where: { projectId } }),
    adminDb.workItem.count({ where: { projectId } }),
  ]);
  return { changes, jobs, deploys, threads, plans, workItems };
}

/** Nothing was written and nothing was started: the app is as its first build left it. */
async function expectNothingWritten(app: App) {
  const { changes, jobs, deploys } = await recordsOf(app);
  expect(changes.filter((c) => c.generationJobId !== null || c.commitSha !== null)).toEqual([]);
  expect({ jobs, deploys }).toEqual({ jobs: 1, deploys: 1 });
  expect((await servingApp(app.repositoryId)).commitSha).toBe(FIRST_BUILD_COMMIT);
}

// ── The change's run ────────────────────────────────────────────────────────

type Mark = keyof Copy['apps']['progress']['marker'];

/** The four stages in order: those before `at` done, `at` marked, the rest waiting. */
async function expectRunRows(page: Page, copy: Copy, at: ChangeRunStage | null, mark: Mark) {
  // The rows carry their stage; the activity list under them draws items of its own.
  const rows = runStatus(page, copy).locator('li[data-stage]');
  await expect(rows).toHaveCount(CHANGE_RUN_STAGES.length);
  const reached = at === null ? -1 : CHANGE_RUN_STAGES.indexOf(at);
  for (const [i, stage] of CHANGE_RUN_STAGES.entries()) {
    const expected = i < reached ? 'done' : i === reached ? mark : 'waiting';
    await expect(rows.nth(i)).toContainText(copy.apps.change.stage[stage]);
    await expect(
      rows.nth(i).getByRole('img', { name: copy.apps.progress.marker[expected] }),
    ).toBeVisible();
  }
}

/** The run is in `state`, read from the server, and says `line`. */
async function expectRun(page: Page, copy: Copy, state: string, line: string) {
  await expect(runStatus(page, copy)).toHaveAttribute('data-state', state, { timeout: 60_000 });
  await expect(runStatus(page, copy).getByText(line)).toBeVisible();
}

async function reportStage(page: Page, jobId: string, stage: (typeof CHANGE_STAGES)[number]) {
  await containerOf(jobId);
  expect(await postJobReport(page.request, jobId, { kind: 'stage', stage })).toBe(200);
}

/** The container's success: the entries it kept beside a new one, and a commit of its own. */
async function succeedChange(page: Page, jobId: string, commitSha: string) {
  await containerOf(jobId);
  expect(
    await postJobReport(page.request, jobId, {
      kind: 'result',
      outcome: 'succeeded',
      useCase: 'internal_tool',
      commitSha,
      entities: [
        { id: 'entity-booking', name: 'Booking', filePath: 'prisma/schema/domain.prisma' },
        { id: 'entity-walker', name: 'Walker', filePath: 'prisma/schema/domain.prisma' },
      ],
      screens: [
        { id: 'screen-bookings', name: 'Bookings', filePath: 'app/(authed)/bookings/page.tsx' },
      ],
      hasMultipleDestinations: false,
    }),
  ).toBe(200);
  await exitAndSettle(jobId, 'succeeded');
}

async function endShort(page: Page, jobId: string, outcome: 'failed' | 'no_credit') {
  const report = { kind: 'result', outcome, reason: 'The change did not pass its own checks.' };
  expect(await postJobReport(page.request, jobId, report)).toBe(200);
  await exitAndSettle(jobId, outcome === 'failed' ? 'failed' : 'stopped_for_no_credit');
}

/** The running app is on the build page, at the address Motir recorded for it. */
async function expectPreview(page: Page, copy: Copy, address: string) {
  const frame = main(page)
    .getByRole('region', { name: copy.apps.appPage.frameRegionName })
    .getByTitle(address);
  await expect(frame).toHaveAttribute('src', `https://${address}`);
  await expect(
    frame.contentFrame().getByRole('heading', { name: APP_DOCUMENT_HEADING }),
  ).toBeVisible();
}

// ── The history ─────────────────────────────────────────────────────────────

const historyList = (page: Page, copy: Copy) =>
  main(page).getByRole('region', { name: copy.apps.history.listLabel });
const entries = (page: Page, copy: Copy) => historyList(page, copy).getByRole('listitem');
const showMore = (page: Page, copy: Copy) =>
  main(page).getByRole('button', { name: copy.apps.history.showMore });

async function openHistory(page: Page, copy: Copy) {
  await rail(page).getByRole('link', { name: copy.apps.history.nav, exact: true }).click();
  await page.waitForURL((url) => url.pathname === HISTORY_PATH);
  await expect(
    main(page).getByRole('heading', { level: 1, name: copy.apps.history.title }),
  ).toBeVisible();
  await expect(historyList(page, copy)).toBeVisible();
}

/** One entry says who asked, when and how it ended; its credit slot is empty, as its record. */
async function expectEntry(
  page: Page,
  copy: Copy,
  at: number,
  said: { kind: 'build' | 'change'; who: string; when: Date; outcome: string; text?: string },
) {
  const entry = entries(page, copy).nth(at);
  await expect(entry).toHaveAttribute('data-entry', said.kind);
  await expect(entry.locator('[data-who]')).toHaveText(said.who);
  await expect(entry.locator('time')).toHaveAttribute('datetime', said.when.toISOString());
  await expect(entry.getByText(said.outcome, { exact: true })).toBeVisible();
  if (said.text) await expect(entry.getByText(said.text)).toBeVisible();
  await expect(entry.locator('[data-credits]')).toHaveCount(0);
}

const nameOf = async ({ id }: Person) =>
  (await adminDb.user.findUniqueOrThrow({ where: { id } })).name;

/** Requests asked for before this walk, refused ones that started nothing: arrangement, so
 *  the history has a second page. */
async function seedOlderRequests(app: App, owner: Person, text: string) {
  const { createdAt } = await adminDb.buildRecord.findUniqueOrThrow({ where: { id: app.buildId } });
  await adminDb.directChange.createMany({
    data: Array.from({ length: HISTORY_PAGE }, (_, i) => ({
      workspaceId: app.workspaceId,
      projectId: app.projectId,
      projectRepositoryId: app.repositoryId,
      requestedByUserId: owner.id,
      changeText: `${text} ${i + 1}`,
      hostingUseCase: 'internal_tool' as const,
      outcome: 'refused' as const,
      refusalCode: 'change_scope_refusal' as const,
      createdAt: new Date(createdAt.getTime() + i + 1),
    })),
  });
}

// ── What no screen shows ────────────────────────────────────────────────────

/** Every word is a catalogue's, none names where the code lives, and nothing here leads to a
 *  plan: no plan card, no switch to a plan, and no region beside `regions`. */
async function expectItsWords(page: Page, copy: Copy, what: string, regions?: string[]) {
  await assertNoRawKeys(page, what);
  expect(await main(page).innerText()).not.toMatch(FORBIDDEN);
  for (const role of ['button', 'link'] as const) {
    for (const name of [copy.apps.stopped.makePlan, copy.onboarding.choice.plan]) {
      await expect(main(page).getByRole(role, { name, exact: true })).toHaveCount(0);
    }
  }
  const hrefs = await main(page)
    .getByRole('link')
    .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
  expect(hrefs.filter((href) => /^\/(plan|onboarding|items|roadmap)/.test(href))).toEqual([]);
  if (regions) {
    await expect(main(page).getByRole('region')).toHaveCount(regions.length);
    for (const name of regions)
      await expect(main(page).getByRole('region', { name })).toBeVisible();
  }
}

/** Nothing of the conversation or the history, and no way to either. */
async function expectNoChangeSurface(page: Page, copy: Copy) {
  await expect(conversation(page, copy)).toHaveCount(0);
  await expect(composer(page, copy)).toHaveCount(0);
  await expect(historyList(page, copy)).toHaveCount(0);
  await expect(main(page).locator(`a[href="${HISTORY_PATH}"]`)).toHaveCount(0);
  await expect(main(page).locator(`a[href="${BUILD_PAGE_PATH}"]`)).toHaveCount(0);
}

const buildPageRegions = (copy: Copy) => [
  copy.apps.appPage.frameRegionName,
  copy.apps.change.title,
];

async function expectNotFound(page: Page, copy: Copy, path: string) {
  await page.goto(path);
  await expect(page.getByRole('heading', { name: copy.errors.notFound.title })).toBeVisible();
}

// ── The recorded walk, in either language ───────────────────────────────────

interface Pace {
  chapter: (label: string, body: () => Promise<void>) => Promise<void>;
  beat: () => Promise<void>;
}

async function walk(page: Page, locale: Locale, { chapter, beat }: Pace) {
  const copy = COPY[locale];
  const talk = TALK[locale];
  const { change, history, progress } = copy.apps;
  const words = wordsOf(locale);
  const owner = await signUpAs(page, `change-walk-${locale}@example.com`);
  const who = await nameOf(owner);
  const app = await buildTheApp(page, owner, locale);
  const build = await adminDb.buildRecord.findUniqueOrThrow({ where: { id: app.buildId } });
  const before = await recordsOf(app);
  let jobId!: string;

  await chapter('An app that was built can be changed, beside the running app', async () => {
    await openBuildPage(page, copy);
    await expectPreview(page, copy, app.address);
    await expect(composer(page, copy)).toBeVisible();
    await expect(composer(page, copy)).toHaveJSProperty('tagName', 'TEXTAREA');
    const starters = conversation(page, copy).getByRole('group', { name: change.starters.label });
    const { addField, addScreen, reword } = change.starters;
    await expect(starters.getByRole('button')).toHaveText([addField, addScreen, reword]);
    await expect(historyList(page, copy)).toHaveCount(0);
    await expect(main(page).getByText(history.emptyChanges)).toHaveCount(0);
    await expectItsWords(page, copy, 'the empty conversation', buildPageRegions(copy));
    await beat();
  });

  await chapter('Build history is its own page, directly under Build', async () => {
    const labels = await rail(page).getByRole('link').allInnerTexts();
    const build_ = labels.findIndex((label) => label.trim() === copy.shell.nav.build);
    expect(build_).toBeGreaterThanOrEqual(0);
    expect(labels[build_ + 1]?.trim()).toBe(history.nav);
    await openHistory(page, copy);
    await expect(entries(page, copy)).toHaveCount(1);
    await expectEntry(page, copy, 0, {
      kind: 'build',
      who,
      when: build.claimedAt,
      outcome: history.outcome.buildLive,
    });
    await expect(main(page).getByText(history.emptyChanges)).toBeVisible();
    await expect(showMore(page, copy)).toHaveCount(0);
    await expectItsWords(page, copy, 'the history of the first build', [history.listLabel]);
    await beat();
    await main(page).getByRole('link', { name: history.backToBuild }).click();
    await expect(composer(page, copy)).toBeVisible();
  });

  await chapter('A change is described, and Motir asks before it writes anything', async () => {
    await expect(sendButton(page, copy)).toBeDisabled();
    await composer(page, copy).fill(talk.ask);
    await expect(composer(page, copy)).toHaveValue(talk.ask);
    await expect(sendButton(page, copy)).toBeEnabled();
    await beat();
    await say(page, copy, talk.ask, {
      kind: 'clarifying_question',
      questions: [{ text: talk.whoWalks, suggestedAnswers: [talk.oneWalker, talk.several] }],
    });
    const question = turnsOf(page, copy, 'clarifying_question').last();
    await expect(question).toContainText(words('change.question.lead', { count: 1 }));
    await expect(question).toContainText(talk.whoWalks);
    await expect(question).toContainText(change.question.waiting);
    await expectNothingWritten(app);
    expect((await recordsOf(app)).changes).toEqual([]);
    await beat();
  });

  await chapter('An answer refines the same change, and a reload keeps the thread', async () => {
    thinkOnNextTurn();
    await turnsOf(page, copy, 'clarifying_question')
      .last()
      .getByRole('group', { name: change.question.suggestedAnswer })
      .getByRole('button', { name: talk.oneWalker })
      .click();
    await expectThinking(page, copy, talk.oneWalker);
    await answered(page, copy, {
      kind: 'clarifying_question',
      questions: [{ text: talk.whichScreen, suggestedAnswers: [] }],
    });
    // The question that was answered is a record now: it offers its answers no more.
    await expect(
      thread(page, copy).getByRole('group', { name: change.question.suggestedAnswer }),
    ).toHaveCount(0);
    const turns = await thread(page, copy).locator('[data-turn]').allTextContents();
    // The opening line, the change, the question, its answer and the next question.
    expect(turns).toHaveLength(5);
    await page.reload();
    await expect(thread(page, copy).locator('[data-turn]')).toHaveText(turns);
    await openHistory(page, copy);
    await openBuildPage(page, copy);
    await expect(thread(page, copy).locator('[data-turn]')).toHaveText(turns);
    expect((await recordsOf(app)).threads).toBe(1);
    await beat();
  });

  await chapter('Motir restates the change, and talking on writes nothing', async () => {
    await say(page, copy, talk.onTheList, { kind: 'change_summary', summary: talk.summary });
    await expect(turnsOf(page, copy, 'change_summary').last()).toContainText(change.summary.lead);
    await expect(thread(page, copy).getByText(talk.summary)).toBeVisible();
    await expect(confirmButton(page, copy)).toBeEnabled();
    await expect(composer(page, copy)).toBeEditable();
    await expect(thread(page, copy).getByText(change.summary.confirmHelper)).toBeVisible();
    await beat();
    await say(page, copy, talk.more, { kind: 'change_summary', summary: talk.fuller });
    await expect(thread(page, copy).getByText(talk.fuller)).toBeVisible();
    // Only the newest summary can be confirmed.
    await expect(confirmButton(page, copy)).toHaveCount(1);
    await expect(turnsOf(page, copy, 'change_summary').first().getByRole('button')).toHaveCount(0);
    await expectNothingWritten(app);
    expect((await recordsOf(app)).changes).toEqual([]);
    await expectItsWords(page, copy, 'the summary', buildPageRegions(copy));
    await beat();
  });

  await chapter('Confirmed, the change is written while the app keeps running', async () => {
    await seedOlderRequests(app, owner, talk.older);
    jobId = await confirmChange(page, copy);
    expect(await adminDb.generationJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
      mode: 'change',
      projectId: app.projectId,
    });
    await expectRun(page, copy, 'running', change.run.running);
    await expectRunRows(page, copy, null, 'waiting');
    await expect(confirmButton(page, copy)).toHaveCount(0);
    await beat();
    for (const stage of CHANGE_STAGES) {
      await reportStage(page, jobId, stage);
      await expectRunRows(page, copy, stage, 'inProgress');
      await beat();
    }
    await page.reload();
    await expectRun(page, copy, 'running', change.run.running);
    await expectRunRows(page, copy, 'change_domain_logic', 'inProgress');
    await expectPreview(page, copy, app.address);
    expect((await servingApp(app.repositoryId)).commitSha).toBe(FIRST_BUILD_COMMIT);
    await expectItsWords(page, copy, 'the change being written', buildPageRegions(copy));
  });

  await chapter('It goes online by itself, and the version before serves until then', async () => {
    holdHosting('deploy');
    await succeedChange(page, jobId, CHANGE_COMMIT);
    await deployReaches(app.repositoryId, 'going_online', CHANGE_COMMIT);
    await expectRunRows(page, copy, 'deploy', 'inProgress');
    await expectRun(page, copy, 'running', change.run.running);
    await expect(runStatus(page, copy).getByRole('button')).toHaveCount(0);
    await expect(runStatus(page, copy).getByRole('link')).toHaveCount(0);
    await expectPreview(page, copy, app.address);
    expect(await servingApp(app.repositoryId)).toMatchObject({
      commitSha: FIRST_BUILD_COMMIT,
      address: app.address,
    });
    await beat();
    releaseHosting();
    await deployReaches(app.repositoryId, 'online', CHANGE_COMMIT);
  });

  await chapter('The change is live, and nobody pressed anything', async () => {
    expect(
      await adminDb.directDeploy.count({
        where: { projectRepositoryId: app.repositoryId, commitSha: CHANGE_COMMIT },
      }),
    ).toBe(1);
    await expectRun(page, copy, 'live', change.run.live);
    await expectRunRows(page, copy, 'deploy', 'done');
    await expect(runStatus(page, copy)).toContainText(words('change.run.liveBody', { credits: 0 }));
    await expect(runStatus(page, copy).getByRole('button')).toHaveCount(0);
    await expect(
      runStatus(page, copy).getByRole('link', { name: progress.openApp }),
    ).toHaveAttribute('href', builtAppPageHref(app.buildId));
    await expectPreview(page, copy, app.address);
    expect(await servingApp(app.repositoryId)).toMatchObject({
      commitSha: CHANGE_COMMIT,
      address: app.address,
    });
    await expect(confirmButton(page, copy)).toHaveCount(0);
    await expectItsWords(page, copy, 'the change online', buildPageRegions(copy));
    await beat();
  });

  await chapter('What Motir recorded: one change, one deploy, and no plan', async () => {
    const after = await recordsOf(app);
    expect(after.changes.filter((c) => c.generationJobId !== null)).toMatchObject([
      {
        generationJobId: jobId,
        changeText: talk.fuller,
        requestedByUserId: owner.id,
        commitSha: CHANGE_COMMIT,
        outcome: 'live',
        creditsSpent: null,
      },
    ]);
    expect(after).toMatchObject({
      jobs: before.jobs + 1,
      deploys: before.deploys + 1,
      threads: 1,
      plans: before.plans,
      workItems: before.workItems,
    });
    const { entities, screens } = await adminDb.generationManifest.findFirstOrThrow({
      where: { projectRepositoryId: app.repositoryId },
    });
    expect(entities).toMatchObject([{ id: 'entity-booking' }, { id: 'entity-walker' }]);
    expect(screens).toMatchObject([{ id: 'screen-bookings' }]);
  });

  await chapter('The history holds the change and the first build', async () => {
    const recorded = await adminDb.directChange.findUniqueOrThrow({
      where: { generationJobId: jobId },
    });
    await openHistory(page, copy);
    await expect(entries(page, copy)).toHaveCount(HISTORY_PAGE);
    await expectEntry(page, copy, 0, {
      kind: 'change',
      who,
      when: recorded.createdAt,
      outcome: history.outcome.changeLive,
      text: talk.fuller,
    });
    await expect(entries(page, copy).nth(1).getByText(history.outcome.refused)).toBeVisible();
    await expect(main(page).getByText(history.endOfList)).toHaveCount(0);
    await beat();
    await showMore(page, copy).click();
    await expect(entries(page, copy)).toHaveCount(HISTORY_PAGE + 2);
    await expect(showMore(page, copy)).toHaveCount(0);
    await expect(main(page).getByText(history.endOfList)).toBeVisible();
    await expectEntry(page, copy, HISTORY_PAGE + 1, {
      kind: 'build',
      who,
      when: build.claimedAt,
      outcome: history.outcome.buildLive,
    });
    await expectItsWords(page, copy, 'the whole history', [history.listLabel]);
    await beat();
  });
}

test('a person changes their app by talking to Motir, and reads every change of it', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-9816');
  await walk(page, 'en', { chapter, beat });
});

test('in Chinese the same walk reads in the catalogue’s words', async ({ page, chapter, beat }) => {
  await walk(page, 'zh', { chapter, beat });
});

// ── The other tests, in both languages ──────────────────────────────────────

/** An app online and its one change restated, waiting to be confirmed. */
async function appWithSummary(page: Page, locale: Locale, slug: string) {
  const copy = COPY[locale];
  const talk = TALK[locale];
  const owner = await signUpAs(page, `change-${slug}-${locale}@example.com`);
  const app = await buildTheApp(page, owner, locale);
  await openBuildPage(page, copy);
  await say(page, copy, talk.ask, { kind: 'change_summary', summary: talk.summary });
  return { owner, app };
}

for (const locale of LOCALES) {
  const copy = COPY[locale];
  const talk = TALK[locale];
  const words = wordsOf(locale);
  const { change, history, stopped } = copy.apps;

  test(`what a change may not do is refused in words, and nothing starts (${locale})`, async ({
    page,
  }) => {
    const { owner, app } = await appWithSummary(page, locale, 'refused');
    const refusal = conversation(page, copy).locator('[data-refusal]');
    const refusedSend = async (text: string, status: number) => {
      const sent = page.waitForResponse((r) => r.url().endsWith(CHANGE_ROUTE));
      await composer(page, copy).fill(text);
      await sendButton(page, copy).click();
      expect((await sent).status()).toBe(status);
      // What was typed is kept, and nothing of it is on the thread.
      await expect(composer(page, copy)).toHaveValue(text);
      await expect(thread(page, copy).getByText(text)).toHaveCount(0);
    };

    await test.step('With the budget used up neither a confirm nor a send goes through', async () => {
      setOrgBillingState(owner.organizationId, paidOrgState({ balance: 0 }));
      await confirmButton(page, copy).click();
      await expect(refusal).toHaveText(change.refusal.budgetBody);
      await expect(refusal).toHaveAttribute('data-refusal', 'budget');
      await refusedSend(talk.second, 402);
      await expect(refusal).toHaveText(change.refusal.budgetBody);
      await expectNothingWritten(app);
    });

    await test.step('With no credit at all it says so, and the thread stays readable', async () => {
      setOrgBillingState(owner.organizationId, freeOrgState(0));
      await refusedSend(talk.second, 402);
      await expect(refusal).toHaveText(change.refusal.noCreditBody);
      await confirmButton(page, copy).click();
      await expect(refusal).toHaveText(change.refusal.noCreditBody);
      await page.reload();
      await expect(thread(page, copy).getByText(talk.summary)).toBeVisible();
      await expectNothingWritten(app);
      await expectItsWords(page, copy, 'the refusals', buildPageRegions(copy));
      setOrgBillingState(owner.organizationId, paidOrgState({ balance: 100_000 }));
    });

    await test.step('A change to how people sign in names that part and the one way on', async () => {
      await say(page, copy, talk.signIn, {
        kind: 'change_scope_refusal',
        outOfScope: [talk.signInPart],
        refusal: talk.signInRefusal,
      });
      const turn = turnsOf(page, copy, 'change_scope_refusal');
      await expect(turn).toContainText(change.scope.heading);
      await expect(turn).toContainText(words('change.scope.body', { parts: talk.signInPart }));
      await expect(turn.getByRole('link')).toHaveCount(1);
      await expect(confirmButton(page, copy)).toHaveCount(0);
      await expectNothingWritten(app);
      expect((await recordsOf(app)).changes.at(-1)).toMatchObject({
        changeText: talk.signIn,
        outcome: 'refused',
        refusalCode: 'change_scope_refusal',
      });
      await expectItsWords(page, copy, 'the scope refusal', buildPageRegions(copy));
      await turn.getByRole('link', { name: change.scope.wayOn }).click();
      await expect(
        page.getByRole('heading', { level: 1, name: copy.settings.projectType.title }),
      ).toBeVisible();
      await openBuildPage(page, copy);
      await expect(thread(page, copy).getByText(talk.signIn)).toBeVisible();
    });

    let jobId!: string;
    await test.step('While a change is written a second one is refused', async () => {
      await say(page, copy, talk.ask, { kind: 'change_summary', summary: talk.summary });
      jobId = await confirmChange(page, copy);
      await reportStage(page, jobId, 'change_entities_schema');
      const before = await recordsOf(app);
      await refusedSend(talk.second, 409);
      await expect(refusal).toContainText(change.refusal.runningHeading);
      await expect(refusal).toContainText(change.refusal.runningBody);
      await expect(runStatus(page, copy)).toHaveAttribute('data-job', jobId);
      await expectRun(page, copy, 'running', change.run.running);
      expect(await recordsOf(app)).toEqual(before);
      await expectItsWords(page, copy, 'the second change', buildPageRegions(copy));
    });

    await test.step('A run whose credit ends stops there and says so', async () => {
      await endShort(page, jobId, 'no_credit');
      await expectRun(page, copy, 'stopped_for_no_credit', stopped.noCredit);
      const stage = change.stage.change_entities_schema;
      await expect(runStatus(page, copy)).toContainText(
        words('change.run.stoppedBody', { stage, credits: 0 }),
      );
      await expectRunRows(page, copy, 'change_entities_schema', 'stopped');
      await expect(runStatus(page, copy).getByRole('link')).toHaveText([change.run.topUp]);
      expect((await servingApp(app.repositoryId)).commitSha).toBe(FIRST_BUILD_COMMIT);
      await expectItsWords(page, copy, 'the stopped run', buildPageRegions(copy));
      await openHistory(page, copy);
      await expect(entries(page, copy).first()).toContainText(history.outcome.stopped);
      await expect(entries(page, copy).nth(1)).toContainText(history.outcome.refused);
    });
  });

  test(`a change that goes quiet or fails says where, and can be asked for again (${locale})`, async ({
    page,
  }) => {
    const { owner, app } = await appWithSummary(page, locale, 'failed');
    const stage = change.stage.change_screens;
    const jobId = await confirmChange(page, copy);
    let again!: string;

    await test.step('Past the stated wait a silent run reads as taking longer', async () => {
      await reportStage(page, jobId, 'change_entities_schema');
      await reportStage(page, jobId, 'change_screens');
      await expectRunRows(page, copy, 'change_screens', 'inProgress');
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
      await expectRun(page, copy, 'stalled', words('change.run.stalled', { stage }));
      await expect(runStatus(page, copy).getByRole('alert')).toHaveCount(0);
      await expectItsWords(page, copy, 'the silent run', buildPageRegions(copy));
    });

    await test.step('A run that failed names its stage, and the app is as it was', async () => {
      await endShort(page, jobId, 'failed');
      await expectRun(page, copy, 'failed', words('change.run.failedHeading', { stage }));
      await expectRunRows(page, copy, 'change_screens', 'failed');
      await expect(runStatus(page, copy).getByRole('alert')).toContainText(
        change.run.previousVersion,
      );
      await expect(runStatus(page, copy).getByText(change.run.live)).toHaveCount(0);
      await expectPreview(page, copy, app.address);
      expect(await servingApp(app.repositoryId)).toMatchObject({ commitSha: FIRST_BUILD_COMMIT });
      const { changes, deploys } = await recordsOf(app);
      expect(changes).toMatchObject([
        { generationJobId: jobId, outcome: 'failed', creditsSpent: null, commitSha: null },
      ]);
      expect(deploys).toBe(1);
      await expectItsWords(page, copy, 'the failed run', buildPageRegions(copy));
    });

    await test.step('Asked for again, the same change runs as a new job', async () => {
      const started = page.waitForResponse((r) => r.url().endsWith(`${CHANGE_ROUTE}/retry`));
      await runStatus(page, copy).getByRole('button', { name: change.run.retry }).click();
      ({ jobId: again } = (await (await started).json()) as { jobId: string });
      expect(again).not.toBe(jobId);
      await expect(runStatus(page, copy)).toHaveAttribute('data-job', again);
      await expectRun(page, copy, 'running', change.run.running);
      await reportStage(page, again, 'change_entities_schema');
      await expectRunRows(page, copy, 'change_entities_schema', 'inProgress');
      expect((await recordsOf(app)).changes).toMatchObject([
        { generationJobId: jobId, outcome: 'failed', changeText: talk.summary },
        { generationJobId: again, outcome: null, changeText: talk.summary },
      ]);
    });

    await test.step('The new run goes online, and the failed one stays in the history', async () => {
      await succeedChange(page, again, CHANGE_COMMIT);
      await deployReaches(app.repositoryId, 'online', CHANGE_COMMIT);
      await expectRun(page, copy, 'live', change.run.live);
      const [failed, live] = (await recordsOf(app)).changes;
      const who = await nameOf(owner);
      await openHistory(page, copy);
      await expect(entries(page, copy)).toHaveCount(3);
      const asked = { kind: 'change', who, text: talk.summary } as const;
      await expectEntry(page, copy, 0, {
        ...asked,
        when: live!.createdAt,
        outcome: history.outcome.changeLive,
      });
      await expectEntry(page, copy, 1, {
        ...asked,
        when: failed!.createdAt,
        outcome: history.outcome.failed,
      });
    });
  });

  test(`a member reads and may not ask, and a read that fails is never an empty page (${locale})`, async ({
    page,
  }) => {
    const { owner, app } = await appWithSummary(page, locale, 'reads');
    const member = await addMember(app);
    const summary = await adminDb.directChangeTurn.findFirstOrThrow({
      where: { kind: 'change_summary' },
    });

    await test.step('A member reads the thread and the history, and who can ask', async () => {
      await switchPerson(page, member, locale);
      await openBuildPage(page, copy);
      await expect(thread(page, copy).getByText(talk.summary)).toBeVisible();
      await expect(conversation(page, copy).getByText(change.readOnly)).toBeVisible();
      await expect(composer(page, copy)).toHaveCount(0);
      await expect(conversation(page, copy).getByRole('button')).toHaveCount(0);
      await expectItsWords(page, copy, 'the read-only thread', buildPageRegions(copy));
      await openHistory(page, copy);
      await expect(entries(page, copy)).toHaveCount(1);
      await expect(entries(page, copy).first()).toContainText(history.outcome.buildLive);
    });

    await test.step('Sent directly, a change and a confirm are refused by the server', async () => {
      const before = await recordsOf(app);
      const turns = await adminDb.directChangeTurn.count();
      const { projectId } = app;
      for (const [route, data] of [
        [CHANGE_ROUTE, { projectId, text: talk.second }],
        [`${CHANGE_ROUTE}/confirm`, { projectId, summaryTurnId: summary.id }],
      ] as const) {
        const answer = await page.request.post(route, { data });
        expect(answer.status()).toBe(403);
        expect(await answer.json()).toMatchObject({ permission: 'app:deploy' });
      }
      expect(await recordsOf(app)).toEqual(before);
      expect(await adminDb.directChangeTurn.count()).toBe(turns);
    });

    const isRead = (url: URL) => url.pathname === CHANGE_ROUTE;
    await test.step('A conversation that cannot be read says so, and comes back', async () => {
      await switchPerson(page, owner, locale);
      await page.route(isRead, (route) => route.abort());
      await page.goto(BUILD_PAGE_PATH);
      const { title, body, retry } = change.loadError;
      const shown = conversation(page, copy);
      await expect(shown.getByText(title)).toBeVisible();
      await expect(shown.getByText(body)).toBeVisible();
      await expect(shown.getByText(change.opening)).toHaveCount(0);
      await expect(composer(page, copy)).toHaveCount(0);
      const document = await page.evaluateHandle(() => window.document);
      await page.unroute(isRead);
      await shown.getByRole('button', { name: retry }).click();
      await expect(thread(page, copy).getByText(talk.summary)).toBeVisible();
      expect(await document.evaluate((d) => d === window.document && d.defaultView !== null)).toBe(
        true,
      );
    });

    await test.step('While it is being read it says it is loading', async () => {
      const gate = Promise.withResolvers<void>();
      await page.route(isRead, async (route) => {
        await gate.promise;
        await route.continue();
      });
      await page.reload();
      const shown = conversation(page, copy);
      await expect(shown.getByRole('status')).toContainText(change.loading);
      await expect(shown.getByText(change.opening)).toHaveCount(0);
      await expect(composer(page, copy)).toHaveCount(0);
      gate.resolve();
      await expect(thread(page, copy).getByText(talk.summary)).toBeVisible();
      await page.unroute(isRead);
    });

    await test.step('A slow history says it is loading, and one that fails says that', async () => {
      const { title, body, retry } = history.loadError;
      const reads = await holdChangeRecordReads();
      try {
        await page.goto(HISTORY_PATH, { waitUntil: 'commit' });
        await expect(main(page).getByRole('status')).toHaveText(history.loading);
        await expect(historyList(page, copy)).toHaveCount(0);
        await expect(main(page).getByText(history.empty)).toHaveCount(0);
        await reads.cutOff();
        await expect(main(page).getByText(title)).toBeVisible();
      } finally {
        await reads.release();
      }
      await expect(main(page).getByText(body)).toBeVisible();
      await expect(historyList(page, copy)).toHaveCount(0);
      await expect(main(page).getByText(history.empty)).toHaveCount(0);
      const document = await page.evaluateHandle(() => window.document);
      await main(page).getByRole('button', { name: retry }).click();
      await expect(entries(page, copy)).toHaveCount(1);
      expect(await document.evaluate((d) => d === window.document && d.defaultView !== null)).toBe(
        true,
      );
    });
  });

  test(`only the build page and Build history show the conversation, and a regular project neither (${locale})`, async ({
    page,
  }) => {
    const { app } = await appWithSummary(page, locale, 'places');
    const appPage = builtAppPageHref(app.buildId);

    const expectAppAlone = async () => {
      await page.goto(appPage);
      await expectPreview(page, copy, app.address);
      await expectNoChangeSurface(page, copy);
      await expect(main(page).getByRole('heading')).toHaveCount(0);
      await expect(main(page).getByRole('link')).toHaveCount(1);
      await expect(main(page).getByRole('link')).toHaveAttribute('href', `https://${app.address}`);
      await expectItsWords(page, copy, 'the app’s page', [copy.apps.appPage.frameRegionName]);
      // The app itself carries nothing of Motir's.
      const running = main(page).getByTitle(app.address).contentFrame();
      await expect(running.getByRole('textbox')).toHaveCount(0);
      await expect(running.getByRole('link')).toHaveCount(0);
      await expect(running.getByText(change.title)).toHaveCount(0);
    };

    await test.step('The app’s own page and the app are the app alone', expectAppAlone);

    await test.step('No room of the project’s settings shows any of it', async () => {
      await page.goto(PROJECT_SETTINGS_ROOT);
      const links = settingsRail(page, copy).getByRole('link');
      await expect(links.first()).toBeVisible();
      const hrefs = await links.evaluateAll((all) => all.map((a) => a.getAttribute('href') ?? ''));
      const rooms = [...new Set(hrefs)].filter((href) => href.startsWith(PROJECT_SETTINGS_ROOT));
      expect(rooms.length).toBeGreaterThan(0);
      for (const room of rooms) {
        await page.goto(room);
        await expect(main(page).getByRole('heading').first()).toBeVisible();
        await expectNoChangeSurface(page, copy);
        await assertNoRawKeys(page, room);
      }
    });

    await test.step('Changed into a regular project, it has neither page and the app runs on', async () => {
      const before = await servingApp(app.repositoryId);
      await openProjectTypeRoom(page, copy);
      await openConversionNotice(page, copy);
      await conversionNotice(page, copy)
        .getByRole('button', { name: copy.settings.projectType.conversionNotice.confirm })
        .click();
      await expectConversionDone(page, copy);
      await expectNotFound(page, copy, BUILD_PAGE_PATH);
      await expectNotFound(page, copy, HISTORY_PATH);
      await page.goto('/workbench');
      await expect(
        rail(page).getByRole('link', { name: copy.shell.nav.issues, exact: true }),
      ).toBeVisible();
      for (const name of [copy.shell.nav.build, history.nav]) {
        await expect(rail(page).getByRole('link', { name, exact: true })).toHaveCount(0);
      }
      await expectNoChangeSurface(page, copy);
      await expectAppAlone();
      expect(await servingApp(app.repositoryId)).toEqual(before);
      const read = await page.request.get(`${CHANGE_ROUTE}?projectId=${app.projectId}`);
      expect(read.status()).toBe(404);
    });

    await test.step('A project that was always regular has neither page', async () => {
      const seed = await seedBuildDirectly(`change-places-${locale}`);
      const admin = await adminDb.user.findUniqueOrThrow({ where: { email: seed.adminEmail } });
      await page.context().clearCookies();
      await signIn(page, seed.adminEmail, seed.password);
      await setReaderLanguage(page, admin.email, locale);
      await page.goto('/workbench');
      await expect(
        rail(page).getByRole('link', { name: copy.shell.nav.issues, exact: true }),
      ).toBeVisible();
      await expect(rail(page).getByRole('link', { name: history.nav, exact: true })).toHaveCount(0);
      await expectNoChangeSurface(page, copy);
      await expectNotFound(page, copy, BUILD_PAGE_PATH);
      await expectNotFound(page, copy, HISTORY_PATH);
    });
  });
}
