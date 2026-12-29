// THE STORY'S INTEGRATION GATE (Story MOTIR-8367 · MOTIR-13660): what each run of a directly
// built app cost, from the gateway's debit to the operator's report, over the real datastore.
//
// Real: the gateway client, the recording service, the job paths that call it, the sweep, the
// per-build read, the report, the change record, the builder's standing and every Postgres
// row. Faked, only where a call leaves the process: the gateway's HTTP answers (`fetch`), the
// git host, the container, the queue sender, the hosting target and motir-ai's plan read.
//
// The build and change records are seeded, because the launch and the change request are other
// stories' and have their own gates. The runs are not: each is started and settled by the
// generation job service, which is what decides when a figure is read.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/ai/motirAiClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/motirAiClient')>()),
  getOrgSubscription: vi.fn(),
}));
vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: vi.fn(async () => undefined),
}));
vi.mock('@/lib/github/runGitCredential', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/runGitCredential')>()),
  mintRepositoryCredential: async () => ({
    repository: 'motir-projects/app',
    token: 'ghs_write_token_secret',
    expiresAt: new Date(Date.now() + 3600_000),
    author: { name: 'bot', email: 'bot@example.test' },
  }),
  readDefaultBranchHeadSha: async () => 'a'.repeat(40),
  revokeRepositoryCredential: async () => true,
}));
vi.mock('@/lib/orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestrator')>()),
  hostedAgentFleetConfig: () => ({ image: 'img@sha256:abc', region: 'iad' }),
}));
vi.mock('@/lib/gateway/runKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/runKeyClient')>()),
  gatewayRunUrl: () => 'https://gateway.test',
}));

import { ProjectBuild } from '@/app/(authed)/apps/_components/ProjectBuild';
import type { HostingUseCase } from '@/generated/prisma/client';
import { getOrgSubscription } from '@/lib/ai/motirAiClient';
import { creditsFromAppQuota } from '@/lib/appSurface/appCredits';
import { resetOwnedOrgCache } from '@/lib/ciMetering/ownedOrgs';
import { db } from '@/lib/db';
import type { DirectRunCreditReport } from '@/lib/dto/directRunCreditReport';
import { ENVIRONMENT_CONFIG_KEY_ENV } from '@/lib/environmentConfig/crypto';
import { MOTIR_APP_KEY_MINT_SECRET_ENV_VAR } from '@/lib/gateway/appKeyClient';
import { GenerationJobRefusedError } from '@/lib/generationJob/errors';
import type { BuildDirectlyStanding } from '@/lib/hosting/buildDirectlyLimits';
import { directRunCreditSweep } from '@/lib/jobs/definitions/directRunCreditSweep';
import { jobServices } from '@/lib/jobs/services';
import { resetHostingFakes } from '@/lib/orchestrator/hosting';
import { directChangeService } from '@/lib/services/directChangeService';
import { listRunCreditsForBuild } from '@/lib/services/directRunCreditReadService';
import { directRunCreditReportService } from '@/lib/services/directRunCreditReportService';
import { generationJobRepository } from '@/lib/repositories/generationJobRepository';
import { directRunCreditService } from '@/lib/services/directRunCreditService';
import { generationJobService } from '@/lib/services/generationJobService';
import { _resetOrgPlanCache } from '@/lib/services/orgPlanReader';
import { projectAppSurfaceService } from '@/lib/services/projectAppSurfaceService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { seedLiveApplication } from '../fixtures/hosting/buildDirectlyExpiryLimits';
import {
  entities,
  installServiceSpies,
  makeRepository,
  mode as container,
  resetSeams,
  screens,
  startChange,
  startJob,
  type TestRepository,
} from '../generationJob/jobFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

const GATEWAY = 'https://gateway.test';
const SECRET = 'mint-secret-value';
const KEY_VALUE = 'gateway-token-secret';
const SHA = 'b'.repeat(40);

// ── the clock ───────────────────────────────────────────────────────────────

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
/** Only `Date` is faked: the database client's own timers run. */
const at = (minute: number) => vi.setSystemTime(T0 + minute * 60_000);

// ── the test gateway ────────────────────────────────────────────────────────

/** What the gateway holds: one row per model request, each stamped with its second. */
const gateway = {
  rows: [] as { keyId: number; at: number; quota: number }[],
  /** The key's total since it was minted. No run figure may come from it. */
  lifetime: 9_000_000,
  refuses: null as { status: number; code: string } | null,
  asked: [] as string[],
};

const debitsAsked = () => gateway.asked.filter((path) => path.includes('/debit'));
/** One model request on a key, at a minute of the test's clock. */
const spend = (app: App, minute: number, quota: number) =>
  gateway.rows.push({ keyId: app.keyRef, at: T0 / 1000 + minute * 60, quota });

async function answer(url: string, init: RequestInit): Promise<Response> {
  const { origin, pathname, searchParams } = new URL(url);
  const headers = new Headers(init.headers);
  if (origin !== GATEWAY || headers.get('authorization') !== `Bearer ${SECRET}`) {
    throw new Error(`the suite answers nothing at ${url}`);
  }
  gateway.asked.push(pathname);
  const [, id, read] = /^\/api\/motir\/app-keys\/(\d+)\/(debit|usage)$/.exec(pathname) ?? [];
  if (!id) throw new Error(`the gateway has no ${pathname}`);
  if (gateway.refuses) {
    const { status, code } = gateway.refuses;
    return Response.json({ error: { code, message: 'no' } }, { status });
  }
  const keyId = Number(id);
  if (read === 'usage') {
    return Response.json({ keyId, usedQuota: gateway.lifetime, remainingQuota: 1_000_000 });
  }
  const [from, to] = [Number(searchParams.get('from')), Number(searchParams.get('to'))];
  const debitedQuota = gateway.rows
    .filter((row) => row.keyId === keyId && row.at >= from && row.at < to)
    .reduce((sum, row) => sum + row.quota, 0);
  return Response.json({ keyId, from, to, debitedQuota });
}

// ── the app and its runs ────────────────────────────────────────────────────

interface App extends TestRepository {
  buildId: string;
  keyRef: number;
}

let nextKey = 70;
/** What motir-ai answers for each organisation's plan; an absent one has none. */
const plans = new Map<string, 'active' | 'down'>();

/** A launched build, before its first job: the record, its key and its derived use case. */
async function makeApp(
  identifier: string,
  useCase: Extract<HostingUseCase, 'internal_tool' | 'mvp'> = 'internal_tool',
  standing: BuildDirectlyStanding = 'free',
): Promise<App> {
  const r = await makeRepository(identifier, useCase);
  await adminDb.project.update({ where: { id: r.projectId }, data: { kind: 'build_directly' } });
  const membership = { userId: r.fx.ownerId, projectId: r.projectId };
  await adminDb.projectMembership.deleteMany({ where: { userId: membership.userId } });
  if (standing === 'member') {
    await adminDb.projectMembership.create({
      data: { ...membership, workspaceId: r.workspaceId },
    });
  }
  if (standing === 'paying' || standing === 'unknown') {
    const { organizationId } = await adminDb.workspace.findUniqueOrThrow({
      where: { id: r.workspaceId },
    });
    plans.set(organizationId, standing === 'paying' ? 'active' : 'down');
  }
  const keyRef = ++nextKey;
  const build = await adminDb.buildRecord.create({
    data: {
      workspaceId: r.workspaceId,
      userId: r.fx.ownerId,
      choiceId: `choice-${identifier}`,
      projectId: r.projectId,
      repositoryId: r.repositoryId,
      hostingUseCase: useCase,
      gatewayKeyRef: keyRef,
      outcome: 'launched',
      claimedAt: new Date(),
    },
  });
  return { ...r, buildId: build.id, keyRef };
}

type Ending = 'succeeded' | 'failed' | 'stopped_for_no_credit';

/** The container reports how it ended and exits, and the worker settles the job. */
async function end(app: App, jobId: string, ending: Ending): Promise<void> {
  const job = await adminDb.generationJob.findUniqueOrThrow({ where: { id: jobId } });
  await generationJobService.acceptReport(
    job,
    ending === 'succeeded'
      ? {
          kind: 'result',
          outcome: 'succeeded',
          useCase: job.hostingUseCase,
          commitSha: SHA,
          entities,
          screens,
          hasMultipleDestinations: false,
        }
      : {
          kind: 'result',
          outcome: ending === 'failed' ? 'failed' : 'no_credit',
          reason: 'it ended',
        },
  );
  expect(await generationJobService.settleJob(app.workspaceId, jobId, 'exited')).toBe(ending);
}

/** The launch records the job on the build once the start has answered. */
async function startFirstBuild(app: App): Promise<string> {
  const { generationJobId } = await startJob(app);
  await adminDb.buildRecord.update({ where: { id: app.buildId }, data: { generationJobId } });
  return generationJobId;
}

/** A first build from `minute`, ten minutes long, spending `quota` in the middle. */
async function firstBuild(app: App, minute: number, quota: number, ending: Ending = 'succeeded') {
  at(minute);
  const jobId = await startFirstBuild(app);
  spend(app, minute + 5, quota);
  at(minute + 10);
  await end(app, jobId, ending);
  return jobId;
}

async function changeRun(app: App, minute: number, quota: number, ending: Ending = 'succeeded') {
  at(minute);
  const { generationJobId: jobId, changeRecordId } = await startChange(app);
  spend(app, minute + 5, quota);
  at(minute + 10);
  await end(app, jobId, ending);
  return { jobId, changeRecordId };
}

const runOf = (generationJobId: string) =>
  adminDb.directRunCredit.findUniqueOrThrow({ where: { generationJobId } });
const record = (app: App, generationJobId: string) =>
  directRunCreditService.recordRunCredit({ workspaceId: app.workspaceId, generationJobId });
const readBuild = (app: App) =>
  withWorkspaceServiceContext(app.workspaceId, (tx) => listRunCreditsForBuild(app.buildId, tx));

/** One fire of the scheduled sweep, through its real handler and service bag. */
async function sweep() {
  const step = { run: async (_id: string, fn: () => unknown) => fn() };
  return directRunCreditSweep.handler({ step } as never, jobServices);
}

beforeEach(async () => {
  await truncateAuthTables();
  resetSeams();
  resetHostingFakes();
  _resetOrgPlanCache();
  resetOwnedOrgCache();
  Object.assign(gateway, { rows: [], lifetime: 9_000_000, refuses: null, asked: [] });
  plans.clear();
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', 'motir.site');
  vi.stubEnv(ENVIRONMENT_CONFIG_KEY_ENV, 'd'.repeat(64));
  vi.stubEnv('MOTIR_GATEWAY_URL', GATEWAY);
  vi.stubEnv(MOTIR_APP_KEY_MINT_SECRET_ENV_VAR, SECRET);
  vi.stubGlobal('fetch', vi.fn(answer));
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
  installServiceSpies();
  vi.mocked(getOrgSubscription).mockImplementation(async ({ coreOrganizationId }) => {
    const plan = plans.get(coreOrganizationId);
    if (plan === 'down') throw new Error('motir-ai is down');
    return { status: plan ?? null, currentPeriodEnd: null, priceId: null, planTier: null } as never;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  _resetOrgPlanCache();
  resetOwnedOrgCache();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a first build', () => {
  it.each(['succeeded', 'failed', 'stopped_for_no_credit'] as const)(
    'that ends %s holds the gateway’s debit over its window, in whole credits, final',
    async (ending) => {
      const app = await makeApp('AAA');
      const jobId = await firstBuild(app, 0, 500_000, ending);
      expect(await runOf(jobId)).toMatchObject({
        buildRecordId: app.buildId,
        runKind: 'first_build',
        hostingUseCase: 'internal_tool',
        segment: 'free',
        outcome: ending,
        gatewayKeyRef: app.keyRef,
        creditsSpent: 360,
        isFinal: true,
      });
    },
  );

  it('that did not succeed holds its figure before anything can read that it ended', async () => {
    // A page stops reading at the terminal state, so a later figure would never reach it.
    const app = await makeApp('AAA');
    const markTerminal = generationJobRepository.markTerminal;
    const atTheEnd: number[] = [];
    vi.spyOn(generationJobRepository, 'markTerminal').mockImplementation(async (id, ...rest) => {
      atTheEnd.push((await runOf(id)).creditsSpent);
      return markTerminal(id, ...rest);
    });
    await firstBuild(app, 0, 500_000, 'failed');
    expect(atTheEnd).toEqual([360]);
  });

  it('sums the debit before it is turned into credits, so small requests are not each rounded', async () => {
    const app = await makeApp('AAA');
    at(0);
    const jobId = await startFirstBuild(app);
    for (const minute of [1, 2, 3]) spend(app, minute, 1_000);
    at(10);
    await end(app, jobId, 'succeeded');
    expect(creditsFromAppQuota(1_000) * 3).toBe(3);
    expect((await runOf(jobId)).creditsSpent).toBe(2);
  });

  it('refused before any job started records no run', async () => {
    const refused = await makeRepository('AAA', 'planned_product');
    await expect(startJob(refused)).rejects.toBeInstanceOf(GenerationJobRefusedError);
    expect(await sweep()).toMatchObject({ selected: 0 });
    expect(await adminDb.generationJob.count()).toBe(0);
    expect(await adminDb.directRunCredit.count()).toBe(0);
  });

  it('whose container never ran holds a final zero, with no gateway read', async () => {
    const app = await makeApp('AAA');
    spend(app, 0, 500_000);
    container.boot = 'admission_deferred';
    const { generationJobId } = await startJob(app);
    expect(await runOf(generationJobId)).toMatchObject({
      buildRecordId: app.buildId,
      outcome: 'failed',
      creditsSpent: 0,
      isFinal: true,
    });
    expect(gateway.asked).toEqual([]);
  });
});

describe('where a figure comes from', () => {
  it('leaves out the running app’s own calls outside the run, before and after it', async () => {
    const app = await makeApp('AAA');
    spend(app, 9, 700_000);
    const jobId = await firstBuild(app, 10, 500_000);
    // The run ended at minute 20, so a call in that second is already the app's.
    spend(app, 20, 700_000);
    spend(app, 40, 700_000);
    const before = await runOf(jobId);
    at(60);
    expect(await sweep()).toMatchObject({ selected: 0 });
    expect(await record(app, jobId)).toMatchObject({ credits: 360, state: 'unchanged' });
    expect(before.creditsSpent).toBe(360);
    expect(await runOf(jobId)).toEqual(before);
  });

  it('is the debit bounded to the run, never the key’s total or another read', async () => {
    const app = await makeApp('AAA');
    const jobId = await firstBuild(app, 0, 500_000);
    expect((await runOf(jobId)).creditsSpent).toBe(360);
    expect(creditsFromAppQuota(gateway.lifetime)).toBeGreaterThan(360);
    expect(gateway.asked).toEqual([`/api/motir/app-keys/${app.keyRef}/debit`]);
  });

  it.each([
    ['a refusal', { status: 404, code: 'app_key_not_found' }],
    ['a failed read', { status: 500, code: 'app_key_debit_not_read' }],
  ])(
    '%s moves nothing and guesses nothing; the next sweep finishes the run',
    async (_n, refuses) => {
      const app = await makeApp('AAA');
      const jobId = await startFirstBuild(app);
      spend(app, 2, 250_000);
      at(5);
      await sweep();
      const live = await runOf(jobId);
      expect(live).toMatchObject({ creditsSpent: 180, isFinal: false });

      gateway.refuses = refuses;
      spend(app, 6, 250_000);
      at(8);
      expect(await record(app, jobId)).toEqual({
        credits: 180,
        final: false,
        changed: false,
        state: 'gateway_unavailable',
      });
      at(10);
      // The settle stands though its reading did not answer.
      await end(app, jobId, 'succeeded');
      expect(await runOf(jobId)).toEqual(live);

      gateway.refuses = null;
      at(15);
      expect(await sweep()).toMatchObject({ selected: 1, recorded: 1 });
      expect(await runOf(jobId)).toMatchObject({
        creditsSpent: 360,
        isFinal: true,
        outcome: 'succeeded',
      });
    },
  );
});

describe('a figure over repeated readings', () => {
  it('never goes down while the run is live', async () => {
    const app = await makeApp('AAA');
    const jobId = await startFirstBuild(app);
    spend(app, 1, 500_000);
    at(5);
    await sweep();
    gateway.rows = [];
    spend(app, 1, 100_000);
    at(6);
    expect(await sweep()).toMatchObject({ selected: 1, unchanged: 1 });
    expect(await runOf(jobId)).toMatchObject({ creditsSpent: 360, isFinal: false });
  });

  it('is never overwritten once final, and a final run is not asked about', async () => {
    const app = await makeApp('AAA');
    const jobId = await firstBuild(app, 0, 500_000);
    const settled = await runOf(jobId);
    spend(app, 6, 5_000_000);
    gateway.asked = [];
    expect(await record(app, jobId)).toEqual({
      credits: 360,
      final: true,
      changed: false,
      state: 'unchanged',
    });
    expect(gateway.asked).toEqual([]);
    expect(await runOf(jobId)).toEqual(settled);
  });

  it('changes nothing when the same debit is read twice, and stays one row', async () => {
    const app = await makeApp('AAA');
    const jobId = await startFirstBuild(app);
    spend(app, 1, 500_000);
    at(5);
    expect(await record(app, jobId)).toMatchObject({ credits: 360, state: 'recorded' });
    const first = await runOf(jobId);
    at(6);
    expect(await record(app, jobId)).toMatchObject({ credits: 360, state: 'unchanged' });
    expect(debitsAsked()).toHaveLength(2);
    expect(await runOf(jobId)).toEqual(first);
    expect(await adminDb.directRunCredit.count()).toBe(1);
  });
});

describe('the changes of an app', () => {
  it('stand beside the first build of an mvp app as runs of their own', async () => {
    const app = await makeApp('AAA', 'mvp');
    const first = await firstBuild(app, 0, 500_000);
    const built = await runOf(first);
    const one = await changeRun(app, 20, 250_000);
    const two = await changeRun(app, 40, 100_000, 'failed');
    expect(await adminDb.directRunCredit.count({ where: { buildRecordId: app.buildId } })).toBe(3);
    expect(await runOf(first)).toEqual(built);
    expect(await runOf(one.jobId)).toMatchObject({
      runKind: 'change',
      hostingUseCase: 'mvp',
      creditsSpent: 180,
      outcome: 'succeeded',
      isFinal: true,
    });
    expect(await runOf(two.jobId)).toMatchObject({ creditsSpent: 72, outcome: 'failed' });
  });

  it('of an internal tool are recorded too, and carry their cost to the Change history', async () => {
    const app = await makeApp('AAA', 'internal_tool');
    await firstBuild(app, 0, 500_000);
    const { jobId, changeRecordId } = await changeRun(app, 20, 250_000);
    expect(await runOf(jobId)).toMatchObject({
      buildRecordId: app.buildId,
      runKind: 'change',
      hostingUseCase: 'internal_tool',
      creditsSpent: 180,
    });
    const change = await directChangeService.readChangeByGenerationJobId(jobId, {
      workspaceId: app.workspaceId,
    });
    expect(change).toMatchObject({ id: changeRecordId, outcome: 'live', creditsSpent: 180 });
  });

  it('a change refused before any job adds no run to the build', async () => {
    const app = await makeApp('AAA');
    await firstBuild(app, 0, 500_000);
    const before = await readBuild(app);
    await directChangeService.recordRefusedChange({
      workspaceId: app.workspaceId,
      projectId: app.projectId,
      projectRepositoryId: app.repositoryId,
      requestedByUserId: app.fx.ownerId,
      changeText: 'Add a map.',
      refusalCode: 'budget_exhausted',
    });
    at(30);
    expect(await sweep()).toMatchObject({ selected: 0 });
    expect(await readBuild(app)).toEqual(before);
  });
});

describe('one build’s runs read together', () => {
  it('oldest first, each with its facts, summing to the app’s spend and naming no key', async () => {
    const app = await makeApp('AAA', 'mvp', 'paying');
    await firstBuild(app, 0, 500_000);
    await changeRun(app, 20, 250_000, 'stopped_for_no_credit');
    at(40);
    const { generationJobId: live } = await startChange(app);
    spend(app, 41, 100_000);
    at(45);
    await sweep();

    const answer = await readBuild(app);
    const shared = { segment: 'paying', hostingUseCase: 'mvp' };
    expect(answer!.runs).toMatchObject([
      {
        ...shared,
        runKind: 'first_build',
        outcome: 'succeeded',
        figureFinal: true,
        credits: 360,
      },
      {
        ...shared,
        runKind: 'change',
        outcome: 'stopped_for_no_credit',
        figureFinal: true,
        credits: 180,
      },
      {
        ...shared,
        runKind: 'change',
        generationJobId: live,
        outcome: null,
        figureFinal: false,
        credits: 72,
      },
    ]);
    expect(answer!.totalCredits).toBe(612);
    for (const hidden of [KEY_VALUE, SECRET, 'gatewayKeyRef']) {
      expect(JSON.stringify(answer)).not.toContain(hidden);
    }
    const other = await makeApp('BBB');
    expect(
      await withWorkspaceServiceContext(other.workspaceId, (tx) =>
        listRunCreditsForBuild(app.buildId, tx),
      ),
    ).toBeNull();
  });
});

describe('the report', () => {
  const splitOf = (
    report: DirectRunCreditReport,
    split: keyof DirectRunCreditReport['splits'],
    value: string | null,
  ) => report.splits[split].find((entry) => entry.value === value);
  const NO_DATA = {
    runCount: 0,
    sampleSize: 0,
    status: 'no_runs',
    median: null,
    highPercentile: null,
    max: null,
  };

  it('splits runs of every kind and recommends caps with their rule, and nothing where nothing ran', async () => {
    const free = await makeApp('AAA', 'internal_tool', 'free');
    await firstBuild(free, 0, 500_000);
    await changeRun(free, 20, 250_000);
    await changeRun(free, 40, 100_000, 'failed');
    const second = await makeApp('BBB', 'internal_tool', 'free');
    await firstBuild(second, 60, 1_000_000);
    const member = await makeApp('CCC', 'mvp', 'member');
    await firstBuild(member, 80, 250_000, 'stopped_for_no_credit');
    const unread = await makeApp('DDD', 'mvp', 'unknown');
    await firstBuild(unread, 100, 100_000, 'failed');

    const report = await directRunCreditReportService.buildReport();
    expect(report.totalRuns).toBe(6);
    // 72, 180, 360 and 720: the two middle ones average 270.
    expect(splitOf(report, 'byHostingUseCase', 'internal_tool')).toMatchObject({
      runCount: 4,
      sampleSize: 4,
      status: 'thin',
      median: 270,
      highPercentile: 720,
      max: 720,
    });
    expect(splitOf(report, 'byHostingUseCase', 'mvp')).toMatchObject({ runCount: 2, max: 180 });
    expect(report.splits.byHostingUseCase).toHaveLength(2);
    expect(splitOf(report, 'byRunKind', 'change')).toMatchObject({ runCount: 2, median: 126 });
    expect(splitOf(report, 'byOutcome', 'failed')).toMatchObject({ runCount: 2, median: 72 });
    // A standing that could not be read is counted as its own segment.
    expect(splitOf(report, 'bySegment', 'unknown')).toMatchObject({ runCount: 1, sampleSize: 1 });
    // One run is a sample of one, and says it is thin.
    expect(splitOf(report, 'bySegment', 'member')).toMatchObject({
      runCount: 1,
      sampleSize: 1,
      status: 'thin',
      median: 180,
      highPercentile: 180,
      max: 180,
    });
    expect(splitOf(report, 'bySegment', 'paying')).toMatchObject(NO_DATA);
    expect(splitOf(report, 'byOutcome', null)).toMatchObject(NO_DATA);

    const caps = Object.fromEntries(
      report.caps.firstBuild.map((c) => [`${c.hostingUseCase}/${c.segment}`, c.value]),
    );
    expect(caps).toEqual({
      'internal_tool/free': 1080,
      'internal_tool/paying': null,
      'internal_tool/member': null,
      'internal_tool/unknown': null,
      'mvp/free': null,
      'mvp/paying': null,
      'mvp/member': 270,
      'mvp/unknown': 108,
    });
    expect(report.caps.perChange.map((c) => c.value)).toEqual([270, null]);
    for (const cap of [...report.caps.firstBuild, ...report.caps.perChange]) {
      expect(cap.rule).toContain('90th percentile × 1.5');
      expect(cap.rule).toContain(`sample of ${cap.sampleSize}`);
    }
  });

  it('says there is no data, and recommends nothing, once the runs are cleared', async () => {
    await firstBuild(await makeApp('AAA'), 0, 500_000);
    await adminDb.directRunCredit.deleteMany();
    const report = await directRunCreditReportService.buildReport();
    expect(report.totalRuns).toBe(0);
    for (const split of Object.values(report.splits)) {
      for (const entry of split) expect(entry).toMatchObject(NO_DATA);
    }
    for (const cap of [...report.caps.firstBuild, ...report.caps.perChange]) {
      expect(cap).toMatchObject({ value: null, status: 'no_runs' });
    }
  });
});

describe('what a person sees is unchanged', () => {
  it('the app’s own surface still shows the key’s total against its cap, and no run', async () => {
    const app = await makeApp('AAA');
    await firstBuild(app, 0, 500_000);
    gateway.asked = [];
    const surface = await projectAppSurfaceService.readSurface(app.buildId, app.projectId, {
      userId: app.fx.ownerId,
      workspaceId: app.workspaceId,
    });
    expect(Object.keys(surface!).sort()).toEqual([
      'credit',
      'expired',
      'expiresAt',
      'name',
      'starting',
    ]);
    expect(surface).toMatchObject({
      credit: {
        spent: creditsFromAppQuota(gateway.lifetime),
        cap: creditsFromAppQuota(gateway.lifetime + 1_000_000),
        percent: 90,
        band: 'near_limit',
        source: 'free_allowance',
        nearLimitPercent: 80,
      },
    });
    expect(Object.keys((surface as { credit: object }).credit)).toHaveLength(6);
    expect(gateway.asked).toEqual([`/api/motir/app-keys/${app.keyRef}/usage`]);
  });

  it('the build page’s running app is its release and address, with no figure', async () => {
    const app = await makeApp('AAA');
    await firstBuild(app, 0, 500_000);
    const repository = await adminDb.projectRepo.findUniqueOrThrow({
      where: { id: app.repositoryId },
    });
    const address = 'app.acme.motir.site';
    const application = await seedLiveApplication({
      repository,
      slug: 'app',
      address,
      productionAppName: 'motir-app',
    });
    const page = await ProjectBuild({
      projectId: app.projectId,
      workspaceId: app.workspaceId,
      userId: app.fx.ownerId,
    });
    expect((page as { props: { running: unknown } }).props.running).toEqual({
      releaseId: application.currentReleaseId,
      address,
    });
  });
});
