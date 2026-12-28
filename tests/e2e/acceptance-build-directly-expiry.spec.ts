// Acceptance E2E: an app a free account built directly expires, a paying account's does not,
// and the live-app cap refuses with nothing created (Story MOTIR-8365 · Subtask MOTIR-13400).
//
// THE RECORDED WALK (the one test that declares the story): a free account builds an app and
// opens it; at its expiry the app is taken down and its address says it is gone, once and for
// all; then, at the live-app cap, Create project's Build it directly is refused with the reason
// and Make a plan still usable.
//
// THE OTHER TESTS: the same refusal on the onboarding entrance, in en and zh; a paying
// account's app, which a sweep leaves alone; a failed build, released like any other; and a
// free account that starts paying before its app is due.
//
// HOW IT IS STEERED. Every build is a real launch over the lane's seams, and the spec plays
// the generator's container, as `regression-build-directly-build.spec.ts` does. The sweep is
// the real job in the lane's worker: its schedule is held off and one run due now is enqueued.
// A lifetime cannot be waited out, so an app's life is moved back in time instead. The address
// is asked at the host contract, the answer the edge acts on: for an expired app it names
// Motir's own page, which the walk opens in English and in Chinese.
//
// NOT WALKED, AND WHOSE IT IS: the Expiry block, the keep-it action and the expired state on
// the app's own surface (MOTIR-13134, not shipped); the edge's redirect to the expired page
// (`tests/hosting/edgeForwarder.test.ts`; no lane runs the edge); a sweep cut off between two steps and a
// standing that cannot be read (`tests/hosting/buildDirectlyExpiryLimits.test.ts`); converting
// the project (MOTIR-13099, not shipped, and the epic's MOTIR-8368); and the refusal of a
// revoked key, which is the gateway's own.
//
// Every expected string is read from the catalogues and every figure from the limits module.
import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from './_helpers/acceptance-video';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signUpToOnboarding } from './_helpers/shell-session';
import { setReaderLanguage } from './_helpers/reader-language';
import { assertNoRawKeys } from './_helpers/i18n-walk';
import {
  freeOrgState,
  paidOrgState,
  resetBillingFixture,
  setOrgBillingState,
} from './_helpers/billing';
import { githubJournal, resetGithubFixture } from './_helpers/repository-set-seed';
import {
  clearAppKeyMintRefusal,
  readAppKeysJournal,
  resetAppKeysJournal,
} from './_helpers/app-keys-seam';
import {
  readGithubArchiveJournal,
  resetGithubArchiveJournal,
} from './_helpers/github-archive-seam';
import {
  fakeContainerForJob,
  markContainerExited,
  postJobReport,
  postSucceededResult,
} from './_helpers/generation-job-boundary';
import { AppDocument, APP_DOCUMENT_HEADING } from './_helpers/build-page-seed';
import { deployReaches, giveManifest, servingApp } from './_helpers/direct-deploy';
import { E2E_EDGE_CONTRACT_TOKEN } from './_helpers/edge-contract-token';
import { previewHostingFake, resetPreviewHosting } from './_helpers/preview-hosting';
import { holdScheduledJob } from './_helpers/scheduled-job-hold';
import {
  backdateExpiry,
  seedLiveInScopeRecords,
  seedOrganizationRepository,
} from '../fixtures/hosting/buildDirectlyExpiryLimits';
import { MOTIR_SYSTEM_USER_EMAIL, MOTIR_SYSTEM_USER_NAME } from '@/lib/ai/systemPrincipal';
import type { HostedApplication } from '@/generated/prisma/client';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { BUILD_DIRECTLY_LIMITS } from '@/lib/hosting/buildDirectlyLimits';
import {
  DIRECT_BUILD_BUDGET_SWEEP_CRON,
  directBuildBudgetSweep,
} from '@/lib/jobs/definitions/directBuildBudgetSweep';
import {
  DIRECT_RUN_CREDIT_SWEEP_CRON,
  directRunCreditSweep,
} from '@/lib/jobs/definitions/directRunCreditSweep';
import {
  DIRECT_BUILD_EXPIRY_SWEEP_CRON,
  directBuildExpirySweep,
} from '@/lib/jobs/definitions/directBuildExpirySweep';
import { BUILD_PAGE_PATH } from '@/lib/onboarding/buildPath';
import { PENDING_IDEA_COOKIE } from '@/lib/onboarding/pendingIdea';
import { ORGANIZATION_ROLE } from '@/lib/organizations/roles';
import { buildRecordService } from '@/lib/services/buildRecordService';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';

const IDEA = 'a booking page for my dog-walking business';
/** Words no surface here may show: what a direct build is not, and where its code lives. */
const FORBIDDEN = /prototype|原型|repositor|仓库|代码库/i;
const HOUR_MS = 60 * 60 * 1000;
/** How long a process remembers an organisation's plan (`lib/services/orgPlanReader.ts`). */
const PLAN_CACHE_TTL_MS = 30_000;
const FREE = BUILD_DIRECTLY_LIMITS.free;
const SWEEP_JOB_ID = directBuildExpirySweep.id;

type Copy = typeof en;

const main = (page: Page) => page.getByRole('main');
/** A free account: no subscription, with credit left to build on. */
const freeWithCredit = () => freeOrgState(100_000);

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
  resetGithubArchiveJournal();
  resetAppKeysJournal();
  clearAppKeyMintRefusal();
  resetPreviewHosting('serverless');
  await holdScheduledJob(SWEEP_JOB_ID, DIRECT_BUILD_EXPIRY_SWEEP_CRON);
  // The budget sweep (MOTIR-13556) journals a lift for a plan-holding organisation's app; held
  // off, none lands inside a count of the shared app-keys journal.
  await holdScheduledJob(directBuildBudgetSweep.id, DIRECT_BUILD_BUDGET_SWEEP_CRON);
  // The run-credit sweep (MOTIR-13657) journals a debit read for every run it finds open.
  await holdScheduledJob(directRunCreditSweep.id, DIRECT_RUN_CREDIT_SWEEP_CRON);
});

test.afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── The person and the launch ───────────────────────────────────────────────

interface Account {
  userId: string;
  workspaceId: string;
  organizationId: string;
}

async function signUpAs(page: Page, email: string, standing = freeWithCredit()): Promise<Account> {
  await signUpToOnboarding(page, email);
  const user = await adminDb.user.findFirstOrThrow({ where: { email } });
  const [membership, organization] = await Promise.all([
    adminDb.workspaceMembership.findFirstOrThrow({ where: { userId: user.id } }),
    adminDb.organizationMembership.findFirstOrThrow({
      where: { userId: user.id, role: ORGANIZATION_ROLE.owner },
    }),
  ]);
  setOrgBillingState(organization.organizationId, standing);
  return {
    userId: user.id,
    workspaceId: membership.workspaceId,
    organizationId: organization.organizationId,
  };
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

interface Build {
  recordId: string;
  choiceId: string;
  workspaceId: string;
  jobId: string;
  projectId: string;
  repositoryId: string;
  keyId: number;
}

/** Build it directly from the onboarding entrance, up to the build page. */
async function launch(page: Page, account: Account): Promise<Build> {
  await carryIdea(page);
  await main(page).getByRole('button', { name: en.onboarding.choice.build }).click();
  await page.waitForURL((url) => url.pathname === BUILD_PAGE_PATH, { timeout: 150_000 });
  const launched = { workspaceId: account.workspaceId, outcome: 'launched' as const };
  await expect
    .poll(() => adminDb.buildRecord.count({ where: launched }), { timeout: 60_000 })
    .toBe(1);
  const record = await adminDb.buildRecord.findFirstOrThrow({ where: launched });
  return {
    recordId: record.id,
    choiceId: record.choiceId,
    workspaceId: account.workspaceId,
    jobId: record.generationJobId!,
    projectId: record.projectId!,
    repositoryId: record.repositoryId!,
    keyId: record.gatewayKeyRef!,
  };
}

/** The container posts how the build ended and exits; the worker settles the job. */
async function endBuild(page: Page, build: Build, outcome: 'succeeded' | 'failed') {
  const { jobId } = build;
  await giveManifest(build.repositoryId);
  await expect.poll(() => fakeContainerForJob(jobId) !== undefined, { timeout: 60_000 }).toBe(true);
  const status =
    outcome === 'succeeded'
      ? await postSucceededResult(page.request, jobId, {
          useCase: 'internal_tool',
          hasMultipleDestinations: false,
        })
      : await postJobReport(page.request, jobId, {
          kind: 'result',
          outcome,
          reason: 'The screens did not pass their own checks.',
        });
  expect(status).toBe(200);
  markContainerExited(jobId);
  await expect
    .poll(
      async () => (await adminDb.generationJob.findUniqueOrThrow({ where: { id: jobId } })).status,
      { timeout: 120_000 },
    )
    .toBe(outcome);
}

// ── The running app ─────────────────────────────────────────────────────────

/** The app the finished build put online by itself. Who may open a new app is MOTIR-9817's;
 *  this walk opens it to everyone, so its address answers with the app until it expires. */
async function online(build: Build) {
  await deployReaches(build.repositoryId, 'online');
  await adminDb.hostedApplication.update({
    where: { projectRepositoryId: build.repositoryId },
    data: { access: 'public' },
  });
  const application = await servingApp(build.repositoryId);
  const { address, target, productionAppName } = application;
  return { address, application, appRef: productionAppName!, target };
}

const isRunning = ({ target, appRef }: { target: HostedApplication['target']; appRef: string }) =>
  previewHostingFake(target).app(appRef) !== undefined;

/** The host contract's answer for an address, as anyone and as the edge asks it. */
async function askAddress(request: APIRequestContext, address: string) {
  const callers: Record<string, string>[] = [
    {},
    { authorization: `Bearer ${E2E_EDGE_CONTRACT_TOKEN}` },
  ];
  const answers = [];
  for (const headers of callers) {
    const res = await request.get(`/api/public/hosts/${encodeURIComponent(address)}`, { headers });
    expect(res.status()).toBe(200);
    answers.push((await res.json()) as Record<string, unknown>);
  }
  return answers;
}

async function expectAnswersApp(request: APIRequestContext, address: string, id: string) {
  for (const answer of await askAddress(request, address)) {
    expect(answer).toMatchObject({ kind: 'application', application: { id } });
  }
}

/** The address is gone for everyone, and names the page of Motir's that says so. */
async function expectAnswersGone(request: APIRequestContext, address: string): Promise<string> {
  const answers = await askAddress(request, address);
  for (const answer of answers) {
    expect(answer).toEqual({
      kind: 'expired_application',
      workspace: { name: expect.any(String) },
      keptForHours: FREE.lifetimeMs / HOUR_MS,
      pageUrl: expect.stringMatching(/^http.+\/expired\?host=/),
    });
  }
  return answers[0]!['pageUrl'] as string;
}

/** Motir's page for the expired app, in the reader's language, with its two ways on. */
async function expectExpiredPage(page: Page, copy: Copy, duration: string) {
  const { heading, body, startAgain, choosePlan } = copy.expiredApp;
  await expect(main(page).getByRole('heading', { name: heading })).toBeVisible();
  await expect(main(page).getByText(body.replace('{duration}', duration))).toBeVisible();
  await expect(main(page).getByRole('link', { name: startAgain })).toBeVisible();
  await expect(main(page).getByRole('link', { name: choosePlan })).toBeVisible();
  expect(await main(page).innerText()).not.toMatch(FORBIDDEN);
  await assertNoRawKeys(page, 'the expired app page');
}

// ── The sweep and what it moves ─────────────────────────────────────────────

/** One run of the expiry sweep, due now, by the lane's job worker. */
async function sweep() {
  const run = await adminDb.jobQueueRun.create({
    data: {
      jobId: SWEEP_JOB_ID,
      eventName: `scheduled.${SWEEP_JOB_ID}`,
      runAt: new Date(),
      maxAttempts: 1,
    },
  });
  await expect
    .poll(
      async () => (await adminDb.jobQueueRun.findUniqueOrThrow({ where: { id: run.id } })).state,
      { timeout: 60_000 },
    )
    .toBe('succeeded');
}

const buildDto = async (build: Build) =>
  (await buildRecordService.getByChoiceId(build.choiceId, { workspaceId: build.workspaceId }))!;

/** Every row a release may move. */
const rowsOf = (build: Build) =>
  Promise.all([
    adminDb.buildRecord.findUniqueOrThrow({ where: { id: build.recordId } }),
    adminDb.projectRepo.findUniqueOrThrow({ where: { id: build.repositoryId } }),
    adminDb.hostedApplication.findUnique({ where: { projectRepositoryId: build.repositoryId } }),
  ]);

/** The mint route alone: a lift of a key's ceiling is a POST too, on the key's own path. */
const MINT_PATH = '/api/motir/app-keys';
const mints = () =>
  readAppKeysJournal().filter(({ method, path }) => method === 'POST' && path === MINT_PATH);
const revokes = () =>
  readAppKeysJournal()
    .filter(({ method }) => method === 'DELETE')
    .map(({ path }) => path);
const revokeOf = (build: Build) => `/api/motir/app-keys/${build.keyId}`;

/** The key is revoked, the repository archived and released, the record marked expired. */
async function expectReleased(build: Build) {
  expect(revokes()).toEqual([revokeOf(build)]);
  const repository = await adminDb.projectRepo.findUniqueOrThrow({
    where: { id: build.repositoryId },
    include: { githubRepo: true },
  });
  expect(repository.state).toBe('released');
  const { owner, name } = repository.githubRepo!;
  expect(readGithubArchiveJournal()).toEqual([{ owner, repo: name }]);
  expect((await buildDto(build)).expiredAt).not.toBeNull();
}

/** The one mint asked for, and the limits it carried. */
function expectMint(expected: { expiresAt: Date | null; quota: number | null }) {
  expect(mints()).toHaveLength(1);
  const body = mints()[0]!.body as { expiresAt: number; quota?: number; unlimitedQuota?: boolean };
  if (expected.quota === null) {
    // No ceiling of its own: the flag, and no quota at all.
    expect(body.unlimitedQuota).toBe(true);
    expect('quota' in body).toBe(false);
  } else {
    expect(body.quota).toBe(expected.quota);
    expect('unlimitedQuota' in body).toBe(false);
  }
  if (expected.expiresAt) {
    expect(body.expiresAt).toBe(Math.floor(expected.expiresAt.getTime() / 1000));
  } else {
    expect(body.expiresAt).toBeGreaterThan(Date.now() / 1000);
  }
}

// ── The refusal ─────────────────────────────────────────────────────────────

/** Everything a launch creates, and every outside call it makes. */
const created = async () => ({
  projects: await adminDb.project.count(),
  repositories: await adminDb.projectRepo.count(),
  jobs: await adminDb.generationJob.count(),
  records: await adminDb.buildRecord.count(),
  // A launch mints and revokes. A read is an earlier build's own debit, taken as it settles.
  keyCalls: readAppKeysJournal().filter(({ method }) => method !== 'GET').length,
  githubCalls: githubJournal().length,
});

/** The Blocked notice names the cap, and Make a plan is the way on. */
async function expectRefusedAtCap(page: Page, copy: Copy) {
  const { heading, body } = copy.onboarding.choice.blocked.liveAppCap;
  const refusal = copy.onboarding.build.refusal.liveAppCap;
  const notice = page.getByRole('status').filter({ hasText: heading });
  await expect(notice).toBeVisible();
  const shown = await notice.innerText();
  const lines = shown.split('\n').map((line) => line.trim());
  expect(lines.filter(Boolean)).toEqual([heading, body, refusal]);
  expect(shown).not.toMatch(FORBIDDEN);
  await expect(page.getByRole('button', { name: copy.onboarding.choice.build })).toBeDisabled();
  await expect(page.getByRole('link', { name: copy.onboarding.choice.plan })).toBeEnabled();
  const choice = await adminDb.onboardingChoice.findFirstOrThrow({
    orderBy: { createdAt: 'desc' },
  });
  expect(choice).toMatchObject({ refusalCode: 'live_app_cap', refusalMessage: refusal });
}

// ── The recorded walk ───────────────────────────────────────────────────────

test('a free account’s app is taken down at its expiry, and the live-app cap refuses one more', async ({
  page,
  request,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-8365');
  const email = 'expiry-walk@example.com';
  const account = await signUpAs(page, email);
  let build!: Build;
  let running!: Awaited<ReturnType<typeof online>>;

  await chapter('A free account builds an app directly, and it gets one lifetime', async () => {
    build = await launch(page, account);
    await beat();
    const { claimedAt, expiresAt, expiredAt, standingUnreadable } = await buildDto(build);
    expect(expiresAt).toEqual(new Date(claimedAt.getTime() + FREE.lifetimeMs));
    expect({ expiredAt, standingUnreadable }).toEqual({
      expiredAt: null,
      standingUnreadable: false,
    });
    expectMint({ expiresAt, quota: FREE.perAppCreditBudget });
  });

  await chapter('The running app is the page’s only content, with no expiry on it', async () => {
    await endBuild(page, build, 'succeeded');
    running = await online(build);
    await AppDocument.at(page.context(), running.address);
    await main(page).getByRole('link', { name: en.apps.progress.openApp }).click();
    await page.waitForURL((url) => url.pathname === builtAppPageHref(build.recordId));
    const frame = main(page).getByTitle(running.address).contentFrame();
    await expect(frame.getByRole('heading', { name: APP_DOCUMENT_HEADING })).toBeVisible();
    const { addressLabel, reload, openInNewTab } = en.apps.appPage;
    await expect
      .poll(async () => (await main(page).innerText()).split(/\s+/).filter(Boolean).join(' '))
      .toBe([addressLabel, running.address, reload, openInNewTab].join(' '));
    await expect(main(page).getByRole('heading')).toHaveCount(0);
    await expectAnswersApp(request, running.address, running.application.id);
    await beat();
  });

  await chapter('At its expiry the app is taken down and its address says it is gone', async () => {
    const brought = await seedOrganizationRepository(account.workspaceId, build.projectId);
    await backdateExpiry(build.recordId);
    await sweep();
    await expectReleased(build);
    expect(isRunning(running)).toBe(false);
    // What the organisation brought is not the build's to touch.
    expect(await adminDb.projectRepo.findUniqueOrThrow({ where: { id: brought.id } })).toEqual(
      brought,
    );
    const days = FREE.lifetimeMs / HOUR_MS / 24;
    await page.goto(await expectAnswersGone(request, running.address));
    await expectExpiredPage(page, en, `${days} days`);
    await beat();
    await setReaderLanguage(page, email, 'zh');
    await page.reload();
    await expectExpiredPage(page, zh, `${days} 天`);
    await beat();
    await setReaderLanguage(page, email, 'en');
  });

  await chapter('A second sweep finds nothing left to do', async () => {
    const before = await rowsOf(build);
    await sweep();
    expect(await rowsOf(build)).toEqual(before);
    await expectReleased(build);
  });

  await chapter('At the live-app cap, Create project refuses to build one more', async () => {
    const { switch: openSwitcher } = en.shell.projectSwitcher;
    const { prompt } = en.onboarding.createProjectQuestion;
    await seedLiveInScopeRecords(account, FREE.liveAppCap);
    const before = await created();
    await page.goto(BUILD_PAGE_PATH);
    await page.getByRole('button', { name: openSwitcher }).click();
    await page.getByRole('button', { name: en.shell.project.create }).first().click();
    await page.getByRole('textbox', { name: prompt }).fill(IDEA);
    await beat();
    await page.getByRole('button', { name: en.onboarding.choice.build }).click();
    await page.waitForURL((url) => url.searchParams.has('createProjectChoice'), {
      timeout: 60_000,
    });
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectRefusedAtCap(page, en);
    expect(await created()).toEqual(before);
    await beat();
  });
});

// ── The other states ────────────────────────────────────────────────────────

test('at the cap the onboarding entrance refuses with the reason, in English and in Chinese', async ({
  page,
  chapter,
  beat,
}) => {
  const email = 'expiry-cap@example.com';
  const account = await signUpAs(page, email);
  await seedLiveInScopeRecords(account, FREE.liveAppCap);
  const before = await created();
  const refuse = async (copy: Copy) => {
    await carryIdea(page);
    await main(page).getByRole('button', { name: copy.onboarding.choice.build }).click();
    await page.waitForURL(
      (url) => url.pathname === '/onboarding' && url.searchParams.has('blocked'),
      { timeout: 60_000 },
    );
    await expectRefusedAtCap(page, copy);
    expect(await created()).toEqual(before);
    await beat();
  };

  await chapter('One more build is refused, and Make a plan stays usable', () => refuse(en));

  await chapter('In Chinese the same refusal reads in the catalogue’s words', async () => {
    await setReaderLanguage(page, email, 'zh');
    await refuse(zh);
    await assertNoRawKeys(page, 'the live-app cap refusal in zh');
    expect(await main(page).innerText()).not.toMatch(FORBIDDEN);
    await beat();
  });
});

test('a paying account’s app has no expiry, and a sweep leaves it alone', async ({
  page,
  request,
  chapter,
  beat,
}) => {
  const account = await signUpAs(
    page,
    'expiry-paying@example.com',
    paidOrgState({ balance: 100_000 }),
  );
  let build!: Build;

  await chapter('The build carries no expiry, and its key still ends', async () => {
    build = await launch(page, account);
    expect(await buildDto(build)).toMatchObject({ expiresAt: null, expiredAt: null });
    expectMint({ expiresAt: null, quota: null });
    await beat();
  });

  await chapter('After a sweep the app is as it was', async () => {
    await endBuild(page, build, 'succeeded');
    const running = await online(build);
    const before = await rowsOf(build);
    await sweep();
    expect(await rowsOf(build)).toEqual(before);
    expect(revokes()).toEqual([]);
    expect(readGithubArchiveJournal()).toEqual([]);
    expect(isRunning(running)).toBe(true);
    await expectAnswersApp(request, running.address, running.application.id);
    await expect(main(page).getByRole('link', { name: en.apps.progress.openApp })).toBeVisible();
    await beat();
  });
});

test('a failed build is released at its expiry too, with no key left behind', async ({
  page,
  chapter,
  beat,
}) => {
  const account = await signUpAs(page, 'expiry-failed@example.com');
  let build!: Build;

  await chapter('A free account’s build fails', async () => {
    build = await launch(page, account);
    await endBuild(page, build, 'failed');
    const { generationFailed } = en.apps.stopped;
    await expect(
      main(page).getByRole('heading', { level: 1, name: generationFailed }),
    ).toBeVisible();
    await beat();
  });

  await chapter('At its expiry it is released, and its key is revoked', async () => {
    await backdateExpiry(build.recordId);
    await sweep();
    await expectReleased(build);
    await page.reload();
    await beat();
  });
});

test('an account that starts paying keeps its app past the expiry', async ({
  page,
  request,
  chapter,
  beat,
}) => {
  const account = await signUpAs(page, 'expiry-upgraded@example.com');
  let build!: Build;
  let running!: Awaited<ReturnType<typeof online>>;

  await chapter('A free account’s app is online and will expire', async () => {
    build = await launch(page, account);
    await endBuild(page, build, 'succeeded');
    running = await online(build);
    expect((await buildDto(build)).expiresAt).not.toBeNull();
    await beat();
  });

  await chapter('The account pays, and the sweep lifts the expiry', async () => {
    setOrgBillingState(account.organizationId, paidOrgState({ balance: 100_000 }));
    const paidAt = Date.now();
    // The worker remembers a plan it has read for that long, and a due app it still thinks is
    // free would be taken down: the app falls due once no such memory can be left.
    await expect
      .poll(() => Date.now() - paidAt, { timeout: 2 * PLAN_CACHE_TTL_MS })
      .toBeGreaterThan(PLAN_CACHE_TTL_MS);
    await backdateExpiry(build.recordId);
    await sweep();
    expect(await buildDto(build)).toMatchObject({ expiresAt: null, expiredAt: null });
  });

  await chapter('Nothing was taken down, and its address still answers the app', async () => {
    await sweep();
    expect(revokes()).toEqual([]);
    expect(readGithubArchiveJournal()).toEqual([]);
    expect(await buildDto(build)).toMatchObject({ expiresAt: null, expiredAt: null });
    expect(isRunning(running)).toBe(true);
    await expectAnswersApp(request, running.address, running.application.id);
    await page.reload();
    await beat();
  });
});
