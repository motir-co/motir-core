// Regression E2E: an app built directly goes online by itself, and who may put one online or
// create a project (Story MOTIR-13272 · Subtask MOTIR-13492).
//
// THE RECORDED WALK (the one test that declares the story): an idea is built directly; the
// build page says the app is going online, then shows it running, with nobody pressing
// anything and no reload; a finished change goes online at the same address; a version that
// cannot start says why while the one before it keeps serving; a member reads who can try
// again and who can create a project; and a manager's Try again puts the version online. The
// same walk runs in Chinese.
//
// THE OTHER TESTS: every other place a person who may not create a project meets, the create
// request sent directly, a custom role that may deploy, a change by someone who may not, and
// one success reported twice.
//
// HOW IT IS STEERED. The launch, the settle and the deploy are the real ones over the lane's
// seams (`_helpers/direct-deploy.ts`). The hosting fake's hold keeps a deploy in flight for
// as long as the page is looked at. The app's document is request interception
// (`AppDocument`), so what is proved is Motir's record, its page and the address it opens.
//
// WHERE A LATER VERSION IS SHOWN. The page's heading, stages and notice describe the first
// build. A change's deploy is shown by the change's own turn in the conversation (Story
// MOTIR-9816), so every chapter about a later version reads that turn, and that the heading
// still says the app is online.
//
// Every expected string is read from the catalogues. Every wait is a committed read, a
// response armed before the action that makes it, or a rendered role.
import type { Page, Request } from '@playwright/test';
import { test, expect } from './_helpers/promoted-regression';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { SHELL_PASSWORD, signIn, signUpToOnboarding } from './_helpers/shell-session';
import { setReaderLanguage } from './_helpers/reader-language';
import { assertNoRawKeys } from './_helpers/i18n-walk';
import { paidOrgState, resetBillingFixture, setOrgBillingState } from './_helpers/billing';
import { githubJournal, resetGithubFixture } from './_helpers/repository-set-seed';
import {
  clearAppKeyMintRefusal,
  readAppKeysJournal,
  resetAppKeysJournal,
} from './_helpers/app-keys-seam';
import { holdScheduledJob } from './_helpers/scheduled-job-hold';
import {
  fakeContainerForJob,
  markContainerExited,
  postSucceededResult,
} from './_helpers/generation-job-boundary';
import {
  AppDocument,
  APP_DOCUMENT_HEADING,
  seedBuildPage,
  type BuildPageSeed,
} from './_helpers/build-page-seed';
import {
  deployReaches,
  failNextDeploy,
  finishChange,
  FIRST_BUILD_COMMIT,
  giveManifest,
  servingApp,
} from './_helpers/direct-deploy';
import { resetPreviewHosting } from './_helpers/preview-hosting';
import { holdHosting, releaseHosting } from './_helpers/production-seed';
import { MOTIR_SYSTEM_USER_EMAIL, MOTIR_SYSTEM_USER_NAME } from '@/lib/ai/systemPrincipal';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import {
  DIRECT_BUILD_BUDGET_SWEEP_CRON,
  directBuildBudgetSweep,
} from '@/lib/jobs/definitions/directBuildBudgetSweep';
import { BUILD_PAGE_PATH } from '@/lib/onboarding/buildPath';
import { PENDING_IDEA_COOKIE } from '@/lib/onboarding/pendingIdea';
import { ORGANIZATION_ROLE } from '@/lib/organizations/roles';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { createCustomRoleAs, setWorkspaceRoleFor } from '../helpers/workspaceRoleFixtures';

type Copy = typeof en;
type Locale = 'en' | 'zh';
const COPY: Record<Locale, Copy> = { en, zh };
const IDEA = 'a booking page for my dog-walking business';
const CHANGE = 'd'.repeat(40);
const NEXT_CHANGE = 'e'.repeat(40);
/** Words no screen here may show: where the code lives, and what a direct build is not. */
const FORBIDDEN = /repositor|prototype|仓库|代码库|原型/i;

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
  resetAppKeysJournal();
  clearAppKeyMintRefusal();
  resetPreviewHosting('serverless');
  releaseHosting();
  // The budget sweep (MOTIR-13556) journals a lift for a plan-holding organisation's app; held
  // off, none lands inside a count of the shared app-keys journal.
  await holdScheduledJob(directBuildBudgetSweep.id, DIRECT_BUILD_BUDGET_SWEEP_CRON);
});

test.afterAll(async () => {
  releaseHosting();
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── The people ──────────────────────────────────────────────────────────────

interface Person {
  id: string;
  email: string;
  password: string;
}

/** A fresh account on the onboarding entrance, with credit: its workspace's manager. */
async function signUpAs(page: Page, email: string): Promise<Person & { workspaceId: string }> {
  await signUpToOnboarding(page, email);
  const { id } = await adminDb.user.findFirstOrThrow({ where: { email } });
  const { workspaceId } = await adminDb.workspaceMembership.findFirstOrThrow({
    where: { userId: id },
  });
  const { organizationId } = await adminDb.organizationMembership.findFirstOrThrow({
    where: { userId: id, role: ORGANIZATION_ROLE.owner },
  });
  setOrgBillingState(organizationId, paidOrgState({ balance: 100_000 }));
  return { id, email, password: SHELL_PASSWORD, workspaceId };
}

/** Someone else in the workspace, on a built-in role or a custom one's id. */
async function addPerson(
  workspaceId: string,
  projectId: string | null,
  role = 'member',
): Promise<Person> {
  const email = `direct-deploy-${role.slice(-8).toLowerCase()}-${workspaceId.slice(-6)}@example.com`;
  const { id } = await usersService.createUser({ email, password: SHELL_PASSWORD, name: 'Mia' });
  await workspacesService.addMember({ userId: id, workspaceId });
  await setWorkspaceRoleFor(id, workspaceId, role);
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId: id, workspaceId } },
    data: { activeProjectId: projectId },
  });
  return { id, email, password: SHELL_PASSWORD };
}

/** Put someone else in front of the same screen, reading in `locale`. The credential form
 *  is always met in English, as a signed-out browser has it. */
async function switchPerson(
  page: Page,
  person: Person,
  locale: Locale,
  landing: 'workbench' | 'no-project' = 'workbench',
) {
  await page.context().clearCookies();
  await adminDb.user.update({ where: { id: person.id }, data: { locale: 'en' } });
  await signIn(page, person.email, person.password, { landing });
  await setReaderLanguage(page, person.email, locale);
}

/** Carry the idea into onboarding, as the public site does. */
async function carryIdea(page: Page) {
  await page.context().addCookies([
    {
      name: PENDING_IDEA_COOKIE,
      value: encodeURIComponent(IDEA),
      url: new URL('/', page.url()).href,
    },
  ]);
  await page.goto('/onboarding');
}

// ── The build and its deploys ───────────────────────────────────────────────

interface Build {
  recordId: string;
  jobId: string;
  projectId: string;
  repositoryId: string;
  workspaceId: string;
}

async function launchedBuild(workspaceId: string): Promise<Build> {
  const launched = { workspaceId, outcome: 'launched' as const };
  await expect
    .poll(() => adminDb.buildRecord.count({ where: launched }), { timeout: 60_000 })
    .toBe(1);
  const record = await adminDb.buildRecord.findFirstOrThrow({ where: launched });
  return {
    recordId: record.id,
    jobId: record.generationJobId!,
    projectId: record.projectId!,
    repositoryId: record.repositoryId!,
    workspaceId,
  };
}

/** Build it directly from the onboarding entrance, up to the build page. */
async function launch(page: Page, workspaceId: string, copy: Copy = en): Promise<Build> {
  await main(page).getByRole('button', { name: copy.onboarding.choice.build }).click();
  await page.waitForURL((url) => url.pathname === BUILD_PAGE_PATH, { timeout: 150_000 });
  return launchedBuild(workspaceId);
}

/** The container posts its success, `reports` times, and exits; the worker settles the job. */
async function succeed(page: Page, build: Build, reports = 1) {
  await giveManifest(build.repositoryId);
  await expect
    .poll(() => fakeContainerForJob(build.jobId) !== undefined, { timeout: 60_000 })
    .toBe(true);
  const report = () =>
    postSucceededResult(page.request, build.jobId, {
      useCase: 'internal_tool',
      hasMultipleDestinations: false,
    });
  expect(await report()).toBe(200);
  for (let i = 1; i < reports; i += 1) await report();
  markContainerExited(build.jobId);
}

// ── What the build page shows ───────────────────────────────────────────────

const DEPLOY_ROW = 'deploy';
type Mark = keyof Copy['apps']['progress']['marker'];

/** The heading, and the deploy's row in the stage list. */
async function expectDeploy(page: Page, copy: Copy, heading: string, mark: Mark) {
  const { stagesLabel, marker } = copy.apps.progress;
  await expect(main(page).getByRole('heading', { level: 1, name: heading })).toBeVisible({
    timeout: 60_000,
  });
  const row = main(page)
    .getByRole('list', { name: stagesLabel })
    .locator(`[data-stage="${DEPLOY_ROW}"]`);
  await expect(row).toContainText(copy.apps.deploy.stage);
  await expect(row.getByRole('img', { name: marker[mark] })).toBeVisible();
}

const changeRun = (page: Page) => main(page).getByTestId('change-run-status');

/** The change's own turn says `line` with its deploy marked, and the heading above it still
 *  describes the first build, which is online. */
async function expectChangeDeploy(
  page: Page,
  copy: Copy,
  state: 'running' | 'live' | 'failed',
  mark: Mark,
) {
  const { run, stage } = copy.apps.change;
  const line = {
    running: run.running,
    live: run.live,
    failed: run.failedHeading.replace('{stage}', stage.deploy),
  }[state];
  await expect(changeRun(page)).toHaveAttribute('data-state', state, { timeout: 60_000 });
  await expect(changeRun(page).getByText(line)).toBeVisible();
  const row = changeRun(page).locator(`[data-stage="${DEPLOY_ROW}"]`);
  await expect(row).toContainText(stage.deploy);
  await expect(row.getByRole('img', { name: copy.apps.progress.marker[mark] })).toBeVisible();
  await expectDeploy(page, copy, copy.apps.deploy.heading.online, 'done');
}

/** Why the change's deploy failed, said under its row. */
const expectCause = (page: Page, copy: Copy, cause: string) =>
  expect(changeRun(page)).toContainText(copy.apps.stopped.reason.replace('{reason}', cause));

/** The running app is on the page itself, at the address Motir recorded for it. */
async function expectPreview(page: Page, copy: Copy, address: string) {
  const frame = main(page)
    .getByRole('region', { name: copy.apps.appPage.frameRegionName })
    .getByTitle(address);
  await expect(frame).toHaveAttribute('src', `https://${address}`);
  await expect(
    frame.contentFrame().getByRole('heading', { name: APP_DOCUMENT_HEADING }),
  ).toBeVisible();
}

/** Every word on the page is a catalogue's, and none names where the code lives. */
async function expectItsWords(page: Page, what: string) {
  await assertNoRawKeys(page, what);
  expect(await main(page).innerText()).not.toMatch(FORBIDDEN);
}

const tryAgain = (page: Page, copy: Copy) =>
  changeRun(page).getByRole('button', { name: copy.apps.change.run.retry, exact: true });

/** Open the project dropdown. */
async function openSwitcher(page: Page, copy: Copy) {
  await page.getByRole('button', { name: copy.shell.projectSwitcher.switch }).click();
  const list = page.getByRole('dialog').filter({ hasText: copy.shell.projectSwitcher.heading });
  await expect(list).toBeVisible();
  return list;
}

/** The dropdown offers no way to create a project, and says who can. */
async function expectCannotCreate(page: Page, copy: Copy) {
  const list = await openSwitcher(page, copy);
  const { create, planWithAi, whoCanCreate } = copy.shell.project;
  await expect(list.getByText(whoCanCreate)).toBeVisible();
  for (const name of [create, planWithAi]) {
    await expect(list.getByRole('button', { name })).toHaveCount(0);
  }
}

// ── The recorded walk, in either language ───────────────────────────────────

interface Pace {
  chapter: (label: string, body: () => Promise<void>) => Promise<void>;
  beat: () => Promise<void>;
}

async function walk(page: Page, locale: Locale, { chapter, beat }: Pace) {
  const copy = COPY[locale];
  const { deploy, progress } = copy.apps;
  const { heading, preview, reason } = deploy;
  const manager = await signUpAs(page, `direct-deploy-walk-${locale}@example.com`);
  await setReaderLanguage(page, manager.email, locale);
  let build!: Build;
  let address!: string;
  let member!: Person;

  await chapter('An idea is built directly', async () => {
    await carryIdea(page);
    await beat();
    build = await launch(page, manager.workspaceId, copy);
    await expect(main(page).getByText(IDEA)).toBeVisible();
    await expect(main(page).getByText(preview.expected)).toBeVisible();
    member = await addPerson(manager.workspaceId, build.projectId);
  });

  const document = await page.evaluateHandle(() => window.document);

  await chapter('The finished build starts going online by itself', async () => {
    holdHosting('deploy');
    await succeed(page, build);
    await expectDeploy(page, copy, heading.goingOnline, 'inProgress');
    await expect(main(page).getByText(preview.expected)).toBeVisible();
    await expect(main(page).getByRole('link', { name: progress.openApp })).toHaveCount(0);
    ({ address } = await servingApp(build.repositoryId));
    await AppDocument.at(page.context(), address);
    await expectItsWords(page, 'the app going online');
    await beat();
  });

  await chapter('The app is online and running on the build page, with no reload', async () => {
    releaseHosting();
    await deployReaches(build.repositoryId, 'online');
    await expectDeploy(page, copy, heading.online, 'done');
    await expectPreview(page, copy, address);
    expect(await document.evaluate((d) => d === window.document && d.defaultView !== null)).toBe(
      true,
    );
    await expectItsWords(page, 'the app online');
    await beat();
  });

  await chapter('Open app shows the running app on its own page', async () => {
    await main(page).getByRole('link', { name: progress.openApp }).click();
    await page.waitForURL((url) => url.pathname === builtAppPageHref(build.recordId));
    await expectPreview(page, copy, address);
    await beat();
  });

  await chapter('A finished change goes online by itself, at the same address', async () => {
    holdHosting('deploy');
    await finishChange({ ...build, commitSha: CHANGE }, manager.id);
    await page.goto(BUILD_PAGE_PATH);
    await expectChangeDeploy(page, copy, 'running', 'inProgress');
    // The version before it keeps running until the new one takes its place.
    await expectPreview(page, copy, address);
    expect(await servingApp(build.repositoryId)).toMatchObject({ commitSha: FIRST_BUILD_COMMIT });
    await beat();
    releaseHosting();
    await deployReaches(build.repositoryId, 'online', CHANGE);
    await expectChangeDeploy(page, copy, 'live', 'done');
    await expectPreview(page, copy, address);
    expect(await servingApp(build.repositoryId)).toMatchObject({ commitSha: CHANGE, address });
  });

  await chapter(
    'A version that cannot start says why, and the one before keeps running',
    async () => {
      failNextDeploy();
      await finishChange({ ...build, commitSha: NEXT_CHANGE }, manager.id);
      await deployReaches(build.repositoryId, 'failed', NEXT_CHANGE);
      await page.goto(BUILD_PAGE_PATH);
      await expectChangeDeploy(page, copy, 'failed', 'failed');
      const alert = main(page).getByRole('alert');
      await expectCause(page, copy, reason.releaseFailed);
      await expect(alert).toContainText(copy.apps.change.run.previousVersion);
      await expect(tryAgain(page, copy)).toBeEnabled();
      await expectPreview(page, copy, address);
      expect(await servingApp(build.repositoryId)).toMatchObject({ commitSha: CHANGE, address });
      await expectItsWords(page, 'the failed deploy');
      await beat();
    },
  );

  await chapter('A member reads who can try again, and who can create a project', async () => {
    await switchPerson(page, member, locale);
    await page.goto(BUILD_PAGE_PATH);
    const alert = main(page).getByRole('alert');
    await expectCause(page, copy, reason.releaseFailed);
    await expect(alert).toContainText(deploy.whoCan);
    await expect(tryAgain(page, copy)).toHaveCount(0);
    await beat();
    await expectCannotCreate(page, copy);
    await expectItsWords(page, 'the failed deploy as a member reads it');
    await beat();
  });

  await chapter('A manager tries again, and the app serves the new version', async () => {
    await switchPerson(page, manager, locale);
    await page.goto(BUILD_PAGE_PATH);
    holdHosting('deploy');
    await tryAgain(page, copy).click();
    await expectChangeDeploy(page, copy, 'running', 'inProgress');
    await beat();
    releaseHosting();
    await deployReaches(build.repositoryId, 'online', NEXT_CHANGE);
    await expectChangeDeploy(page, copy, 'live', 'done');
    await expectPreview(page, copy, address);
    expect(await servingApp(build.repositoryId)).toMatchObject({ commitSha: NEXT_CHANGE, address });
    await expect(main(page).getByRole('alert')).toHaveCount(0);
  });
}

test('an app built directly goes online by itself, and every version after it', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-13272');
  await walk(page, 'en', { chapter, beat });
});

test('in Chinese the same walk reads in the catalogue’s words', async ({ page, chapter, beat }) => {
  await walk(page, 'zh', { chapter, beat });
});

// ── Everyone who may not create a project ───────────────────────────────────

/** Everything a created project can leave, inside Motir and outside it. */
const left = async () => ({
  projects: await adminDb.project.count(),
  repositories: await adminDb.projectRepo.count(),
  jobs: await adminDb.generationJob.count(),
  records: await adminDb.buildRecord.count(),
  keyCalls: readAppKeysJournal().length,
  githubCalls: githubJournal().length,
});

const failedBuild = (slug: string) =>
  seedBuildPage(slug, {
    stages: ['reading_idea', 'designing_domain'],
    job: { status: 'failed', reason: 'The screens did not pass their own checks.' },
  });
const asManager = (seed: BuildPageSeed): Person => ({
  id: seed.userId,
  email: seed.email,
  password: seed.password,
});

for (const locale of ['en', 'zh'] as const) {
  test(`a member finds no way to create a project anywhere, and reads who can (${locale})`, async ({
    page,
    chapter,
    beat,
  }) => {
    const copy = COPY[locale];
    const { whoCanCreate } = copy.shell.project;
    const { choice } = copy.onboarding;
    const seed = await failedBuild(`withheld-${locale}`);
    const member = await addPerson(seed.workspaceId, seed.projectId);
    const before = await left();

    await chapter('A build that failed offers a member no way on', async () => {
      await switchPerson(page, member, locale);
      await page.goto(BUILD_PAGE_PATH);
      const { generationFailed, tryAgain: again, makePlan } = copy.apps.stopped;
      await expect(
        main(page).getByRole('heading', { level: 1, name: generationFailed }),
      ).toBeVisible();
      await expect(main(page).getByText(whoCanCreate)).toBeVisible();
      for (const name of [again, makePlan]) {
        await expect(main(page).getByRole('button', { name })).toHaveCount(0);
      }
      await expectItsWords(page, 'the failed build as a member reads it');
      await beat();
    });

    await chapter('The project dropdown offers none either', async () => {
      await expectCannotCreate(page, copy);
      await beat();
    });

    await chapter('After an idea, Make a plan is the one choice', async () => {
      await adminDb.workspaceMembership.updateMany({
        where: { userId: member.id },
        data: { activeProjectId: seed.regularId },
      });
      await carryIdea(page);
      await expect(main(page).getByRole('button', { name: choice.plan })).toBeEnabled();
      await expect(main(page).getByText(choice.build)).toHaveCount(0);
      await expect(main(page).getByText(whoCanCreate)).toBeVisible();
      await expectItsWords(page, 'the choice as a member reads it');
      await beat();
    });

    await chapter('With no project to enter, the screen says who can create one', async () => {
      await adminDb.project.updateMany({
        where: { workspaceId: seed.workspaceId },
        data: { accessMode: 'members' },
      });
      await switchPerson(page, member, locale, 'no-project');
      await page.reload();
      const { title, create } = copy.shell.noProject;
      await expect(main(page).getByRole('heading', { name: title })).toBeVisible();
      await expect(main(page).getByText(whoCanCreate)).toBeVisible();
      await expect(main(page).getByRole('button', { name: create })).toHaveCount(0);
      await expectItsWords(page, 'the no-project screen');
      await beat();
      expect(await left()).toEqual(before);
    });
  });
}

/** Press Create project as someone who may, and stop the request on its way out. */
async function captureCreateRequest(page: Page): Promise<Request> {
  const { create, nameLabel } = en.shell.project;
  const held = Promise.withResolvers<Request>();
  await (await openSwitcher(page, en)).getByRole('button', { name: create }).click();
  await page.getByRole('button', { name: en.onboarding.createProjectQuestion.skip }).click();
  await page.getByRole('textbox', { name: nameLabel }).fill('Sent directly');
  await page.route('**/*', async (route, request) => {
    if (request.headers()['next-action'] === undefined) return route.fallback();
    held.resolve(request);
    await route.abort();
  });
  await page.getByRole('dialog').getByRole('button', { name: create, exact: true }).click();
  const request = await held.promise;
  await page.unroute('**/*');
  return request;
}

/** Send a captured request as whoever is signed in now. */
async function sendAsReader(page: Page, captured: Request) {
  const own = ['next-action', 'next-router-state-tree', 'content-type', 'accept'];
  const headers = Object.fromEntries(
    Object.entries(captured.headers()).filter(([name]) => own.includes(name)),
  );
  return page.request.post(captured.url(), {
    headers: { ...headers, origin: new URL(captured.url()).origin },
    data: captured.postData() ?? '',
  });
}

test('the create-project request sent directly is refused, whoever may deploy', async ({
  page,
  chapter,
  beat,
}) => {
  const seed = await failedBuild('direct-create');
  // The seed used up the free plan's projects, which would refuse the manager too.
  const { organizationId: id } = await adminDb.workspace.findUniqueOrThrow({
    where: { id: seed.workspaceId },
  });
  await adminDb.organization.update({ where: { id }, data: { isMeta: true } });
  let request!: Request;

  await chapter('A manager’s own request is held back', async () => {
    await switchPerson(page, asManager(seed), 'en');
    request = await captureCreateRequest(page);
    await beat();
  });

  const deployer = await createCustomRoleAs({
    ctx: { userId: seed.userId, workspaceId: seed.workspaceId },
    name: 'Releases',
    permissions: ['project:browse', 'app:deploy'],
  });
  for (const [who, role] of [
    ['a member', 'member'],
    ['someone whose role may only deploy', deployer.id],
  ] as const) {
    await chapter(`Sent by ${who}, it creates nothing`, async () => {
      await switchPerson(page, await addPerson(seed.workspaceId, seed.regularId, role), 'en');
      const before = await left();
      const answer = await sendAsReader(page, request);
      expect(answer.ok()).toBe(false);
      expect(await left()).toEqual(before);
      await expectCannotCreate(page, en);
      await beat();
    });
  }

  await chapter('Sent by the manager, the same request creates the project', async () => {
    await switchPerson(page, asManager(seed), 'en');
    const { projects } = await left();
    expect((await sendAsReader(page, request)).ok()).toBe(true);
    expect((await left()).projects).toBe(projects + 1);
    await beat();
  });
});

// ── Who puts an app online ──────────────────────────────────────────────────

test('one success reported twice is one deploy, and only someone who may deploy adds another', async ({
  page,
  chapter,
  beat,
}) => {
  const manager = await signUpAs(page, 'direct-deploy-people@example.com');
  let build!: Build;
  let deployer!: Person;
  const deploys = () =>
    adminDb.directDeploy.findMany({
      where: { projectRepositoryId: build.repositoryId },
      orderBy: { createdAt: 'asc' },
      select: { commitSha: true, state: true },
    });
  const releases = () => adminDb.hostedRelease.count();

  await chapter('The build reports its success twice', async () => {
    await carryIdea(page);
    build = await launch(page, manager.workspaceId);
    await succeed(page, build, 2);
    await deployReaches(build.repositoryId, 'online');
    await expectDeploy(page, en, en.apps.deploy.heading.online, 'done');
    expect(await deploys()).toEqual([{ commitSha: FIRST_BUILD_COMMIT, state: 'online' }]);
    expect(await releases()).toBe(1);
    await AppDocument.at(page.context(), (await servingApp(build.repositoryId)).address);
    await beat();
  });

  await chapter('A change asked for by a member is refused, and nothing waits', async () => {
    const member = await addPerson(manager.workspaceId, build.projectId);
    await expect(finishChange({ ...build, commitSha: CHANGE }, member.id)).rejects.toMatchObject({
      code: 'WORKSPACE_PERMISSION_DENIED',
      permission: 'app:deploy',
    });
    expect(await deploys()).toHaveLength(1);
    await switchPerson(page, member, 'en');
    await page.goto(BUILD_PAGE_PATH);
    await expectDeploy(page, en, en.apps.deploy.heading.online, 'done');
    expect(await servingApp(build.repositoryId)).toMatchObject({ commitSha: FIRST_BUILD_COMMIT });
    await beat();
  });

  await chapter('A custom role that may deploy tries a failed one again', async () => {
    const role = await createCustomRoleAs({
      ctx: { userId: manager.id, workspaceId: manager.workspaceId },
      name: 'Releases',
      permissions: ['project:browse', 'app:deploy'],
    });
    deployer = await addPerson(manager.workspaceId, build.projectId, role.id);
    failNextDeploy();
    await finishChange({ ...build, commitSha: CHANGE }, deployer.id);
    await deployReaches(build.repositoryId, 'failed', CHANGE);
    await switchPerson(page, deployer, 'en');
    await page.goto(BUILD_PAGE_PATH);
    await expectChangeDeploy(page, en, 'failed', 'failed');
    await beat();
    await tryAgain(page, en).click();
    await deployReaches(build.repositoryId, 'online', CHANGE);
    await expectChangeDeploy(page, en, 'live', 'done');
    expect(await servingApp(build.repositoryId)).toMatchObject({ commitSha: CHANGE });
  });

  await chapter('That role is still offered no way to create a project', async () => {
    await expectCannotCreate(page, en);
    await beat();
  });
});
