// MOTIR-13754 — the integration gate of a build's stop, its pause at 80% of the app's own
// budget and its check-in answer, for a first build and for a change, over real Postgres.
//
// Real: the job service, the report, stop, check-in and progress routes, the reading, the
// limits table, the credit record, and both container runtimes writing to a real bare git
// remote. Doubles stand only at the external boundaries, as in the generation gate beside
// this one: the session read, the container port, the network (the gateway and the
// organisation's subscription, one stubbed global fetch), the GitHub credential mint and
// head read, and the event queue.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ userId: '' }));
const remotes = vi.hoisted(() => ({ head: (): string => '' }));

vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: async () => ({ user: { id: session.userId, email: 'r@example.com', name: 'R' } }),
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: async (name: string, data: Record<string, unknown>) => {
    const { seen } = await import('../../generationJob/jobFixtures');
    seen.events.push({ name, data });
  },
}));
vi.mock('@/lib/github/runGitCredential', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/runGitCredential')>()),
  mintRepositoryCredential: async () => ({
    repository: 'acme/app',
    token: 'ghs_gate_token',
    expiresAt: new Date(Date.now() + 3600_000),
    author: { name: 'bot', email: 'bot@example.test' },
  }),
  readDefaultBranchHeadSha: async () => remotes.head(),
  revokeRepositoryCredential: async () => true,
}));
vi.mock('@/lib/orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestrator')>()),
  hostedAgentFleetConfig: () => ({ image: 'img@sha256:abc', region: 'iad' }),
}));

import { POST as checkInRoute } from '@/app/api/generation-jobs/[id]/check-in/route';
import { GET as progressRoute } from '@/app/api/generation-jobs/[id]/progress/route';
import { POST as reportRoute } from '@/app/api/generation-jobs/[id]/report/route';
import { POST as stopRoute } from '@/app/api/generation-jobs/[id]/stop/route';
import { GenerationJobStatus, GenerationStage } from '@/generated/prisma/client';
import { creditsFromAppQuota } from '@/lib/appSurface/appCredits';
import { db } from '@/lib/db';
import type { GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import { ENVIRONMENT_CONFIG_KEY_ENV } from '@/lib/environmentConfig/crypto';
import { BuildControlError } from '@/lib/generationJob/errors';
import {
  CONTAINER_REPORTED_CHANGE_STAGES,
  CONTAINER_REPORTED_STAGES,
  GENERATION_ENV,
  GENERATION_JOB_TERMINAL_STATES,
} from '@/lib/generationJob/vocabulary';
import { BUILD_DIRECTLY_LIMITS } from '@/lib/hosting/buildDirectlyLimits';
import { CHANGE_STAGES, stageEventText } from '@/lib/hosting/changeStageEvents';
import { GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { directChangeRepository } from '@/lib/repositories/directChangeRepository';
import { directRunCreditRepository } from '@/lib/repositories/directRunCreditRepository';
import { generationJobRepository } from '@/lib/repositories/generationJobRepository';
import { generationStageEventRepository } from '@/lib/repositories/generationStageEventRepository';
import { onboardingChoiceRepository } from '@/lib/repositories/onboardingChoiceRepository';
import { userRepository } from '@/lib/repositories/userRepository';
import { directRunCreditService } from '@/lib/services/directRunCreditService';
import { environmentConfigService } from '@/lib/services/environmentConfigService';
import {
  GENERATION_CHANGE_JOB_ID,
  generationJobService,
} from '@/lib/services/generationJobService';
import {
  hostedAgentContainerService,
  type HostedAgentContainerOutcome,
} from '@/lib/services/hostedAgentContainerService';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { _resetOrgPlanCache } from '@/lib/services/orgPlanReader';
import { projectsService } from '@/lib/services/projectsService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { parseDomainPlan } from '../../../packages/cli/src/generation/domainPlan';
import {
  isChangeLaunch,
  readChangeInputs,
  readGeneratorInputs,
} from '../../../packages/cli/src/generation/generatorInputs';
import { createGeneratorReporter } from '../../../packages/cli/src/generation/generatorReporter';
import { runChangeJob } from '../../../packages/cli/src/generation/runChangeJob';
import { runGeneratorJob } from '../../../packages/cli/src/generation/runGeneratorJob';
import { seedJob } from '../../buildDirectly/buildProgressFixtures';
import { addMember } from '../../buildDirectly/changeStartFixtures';
import { asText, validReply } from '../../fixtures/hosting/generatorReplies/domainReplies';
import { validCodeReply } from '../../fixtures/hosting/generatorReplies/writeReplies';
import {
  createStarterRepository,
  git,
  type StarterRepository,
} from '../../fixtures/hosting/starterCopy';
import { createTestProject } from '../../fixtures/projectFixtures';
import { makeWorkItemFixture } from '../../fixtures/workItemFixtures';
import {
  GATEWAY_TOKEN,
  installServiceSpies,
  makeChangeApp,
  memoSteps,
  resetSeams,
  seen,
  startChange,
  startJob,
  type TestRepository,
} from '../../generationJob/jobFixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';

const TEST_TIMEOUT_MS = 90_000;
const BUDGET = BUILD_DIRECTLY_LIMITS.free.perAppCreditBudget;
const KEY_REF = 7;
const SETTLED: HostedAgentContainerOutcome = {
  outcome: 'settled',
  reason: 'job_completed',
  containerId: 'c1',
  exitCode: 0,
  billableSeconds: 1,
  costUsd: '0',
  usage: {} as never,
  failureDetail: null,
};

/** Larger than the 16 KB a machine's start-up data may hold, so it can only come back by report. */
const LARGE_PAGE = `export default function Page() { return 'People'; }\n// ${'x'.repeat(20 * 1024)}\n`;
const PEOPLE_PAGE = 'app/(authed)/(domain)/people/page.tsx';

let app: TestRepository;
let remote: StarterRepository;
const directories: string[] = [];

/** What the gateway answers for the app's one key, in its own quota units. */
const gateway = {
  used: 0,
  unlimited: false,
  debited: 0,
  chats: [] as string[],
  replies: [] as unknown[],
};
const spent = (share: number) => {
  gateway.used = BUDGET * share;
};

/** What happens in the moment before the container's report of a stage reaches the job. */
let before: Partial<Record<string, () => unknown>> = {};
/** The stage reports the containers posted, each with the job's answer. */
let reports: { stage: string; answer: { control?: string; snapshot?: string } }[] = [];
let memos: ReturnType<typeof memoSteps>[] = [];

const network = async (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input));
  if (url.pathname === '/v1/stripe/subscription') {
    return Response.json({ status: null, currentPeriodEnd: null, priceId: null, planTier: null });
  }
  if (url.pathname === `/api/motir/app-keys/${KEY_REF}/usage`) {
    const { used, unlimited } = gateway;
    return Response.json({
      usedQuota: used,
      remainingQuota: BUDGET - used,
      unlimitedQuota: unlimited,
    });
  }
  if (url.pathname === `/api/motir/app-keys/${KEY_REF}/debit`) {
    const [from, to] = ['from', 'to'].map((name) => Number(url.searchParams.get(name)));
    return Response.json({ keyId: KEY_REF, from, to, debitedQuota: gateway.debited });
  }
  if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'test-model' }] });
  if (url.pathname === '/v1/chat/completions') {
    gateway.chats.push(String(init?.body));
    const content = JSON.stringify(gateway.replies.shift());
    return Response.json({ choices: [{ message: { content } }] });
  }
  throw new Error(`nothing answers ${url.href} in this suite`);
};

beforeEach(async () => {
  await truncateAuthTables();
  resetSeams();
  _resetOrgPlanCache();
  Object.assign(gateway, { used: 0, unlimited: false, debited: 0, chats: [], replies: [] });
  before = {};
  reports = [];
  memos = [];
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_AI_URL', 'https://ai.test');
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'service-token');
  vi.stubEnv('MOTIR_GATEWAY_URL', 'https://gateway.test');
  vi.stubEnv('MOTIR_GATEWAY_RUN_URL', 'https://gateway.test');
  vi.stubEnv('MOTIR_APP_KEY_MINT_SECRET', 'mint-secret');
  vi.stubEnv(ENVIRONMENT_CONFIG_KEY_ENV, 'd'.repeat(64));
  vi.stubGlobal('fetch', vi.fn(network));
  installServiceSpies();
  vi.spyOn(hostedAgentContainerService, 'advance').mockImplementation(async () => {
    await runContainer();
    return SETTLED;
  });
  remote = createStarterRepository();
  remotes.head = () => remote.remoteHead();
  app = await launchedApp();
  await signIn();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  _resetOrgPlanCache();
  remote.cleanup();
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── The app, the person and the two containers ──────────────────────────────

/** A directly built app as its launch leaves it: its idea, its record and its stored key. */
async function launchedApp(): Promise<TestRepository> {
  const launched = await makeChangeApp('CTL', { manifest: false });
  // The builder's own plan decides the budget, so they are no project's member.
  await adminDb.projectMembership.deleteMany({ where: { userId: launched.fx.ownerId } });
  const { workspaceId, repositoryId: projectRepositoryId } = launched;
  const choice = await onboardingChoiceService.createChoice({
    workspaceId,
    userId: launched.fx.ownerId,
    ideaText: 'a team tool to track equipment loans',
    choice: 'build_directly',
  });
  await adminDb.buildRecord.updateMany({
    data: { choiceId: choice.id, gatewayKeyRef: KEY_REF },
  });
  await withWorkspaceServiceContext(workspaceId, (tx) =>
    environmentConfigService.setSystemSecretInTx(tx, {
      workspaceId,
      projectRepositoryId,
      environment: 'production',
      name: GENERATION_ENV.gatewayToken,
      value: GATEWAY_TOKEN,
    }),
  );
  return launched;
}

async function signIn(userId = app.fx.ownerId, projectId = app.projectId) {
  session.userId = userId;
  await projectsService.setActiveProject({ userId, workspaceId: app.workspaceId, projectId });
}

/** The container of the newest boot, run in-process and reporting to the real route. */
async function runContainer(): Promise<void> {
  const boot = seen.boots.at(-1)!;
  const env = { ...(boot.request.env as Record<string, string>), ...boot.admissionEnv };
  const workspace = mkdtempSync(join(tmpdir(), 'control-gate-'));
  directories.push(workspace);
  const post = (async (url: string, init: RequestInit) => {
    const { stage } = JSON.parse(String(init.body)) as { stage?: string };
    const act = stage ? before[stage] : undefined;
    if (stage && act) {
      delete before[stage];
      await act();
    }
    const response = await reportRoute(new Request(url, init), at(jobIdOf(url)));
    if (stage) reports.push({ stage, answer: await response.clone().json() });
    return response;
  }) as typeof fetch;
  const boundaries = {
    workspace,
    clone: (_repository: string, directory: string) => {
      execFileSync('git', ['clone', '--quiet', remote.remote, directory]);
      git(directory, 'config', 'user.name', 'Gate Author');
      git(directory, 'config', 'user.email', 'gate@example.test');
      git(directory, 'config', 'commit.gpgsign', 'false');
    },
    log: () => {},
  };
  if (isChangeLaunch(env)) {
    const inputs = readChangeInputs(env);
    const reporter = createGeneratorReporter({ ...inputs, fetch: post });
    await runChangeJob({ ...boundaries, inputs, reporter });
  } else {
    const inputs = readGeneratorInputs(env);
    const reporter = createGeneratorReporter({ ...inputs, fetch: post });
    await runGeneratorJob({ ...boundaries, inputs, reporter });
  }
}

/** Take the newest queue event: its container runs and its job is settled. */
async function supervise(): Promise<void> {
  const index = seen.events.findLastIndex(({ name }) =>
    [GENERATION_CHANGE_JOB_ID, 'generation/first-build'].includes(name),
  );
  const { name, data } = seen.events[index]!;
  const options = { steps: (memos[index] ??= memoSteps()) };
  await (name === GENERATION_CHANGE_JOB_ID
    ? generationJobService.runChangeGenerationJob(`queue-${index}`, data as never, options)
    : generationJobService.runGenerationJob(`queue-${index}`, data as never, options));
}

const jobIdOf = (url: string) => /generation-jobs\/([^/]+)\//.exec(url)![1]!;
const at = (id: string) => ({ params: Promise.resolve({ id }) });
const send = (body?: unknown) =>
  new Request('https://motir.test/x', {
    method: 'POST',
    body: body && JSON.stringify(body),
  } as never);
const askStop = (id: string) => stopRoute(send(), at(id));
const answer = (id: string, value: unknown) => checkInRoute(send({ answer: value }), at(id));

async function accepted(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toEqual({ accepted: true });
}
async function progress(id: string) {
  const response = await progressRoute(new Request('https://motir.test/x'), at(id));
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  return (await response.json()) as GenerationJobProgressDto;
}

const row = (id: string) => adminDb.generationJob.findUniqueOrThrow({ where: { id } });
const eventsOf = (id: string) =>
  adminDb.generationStageEvent.findMany({
    where: { generationJobId: id },
    orderBy: { sequenceNumber: 'asc' },
  });
const creditRows = () => adminDb.directRunCredit.findMany({ orderBy: { createdAt: 'asc' } });
const deploys = () => adminDb.directDeploy.findMany({ orderBy: { createdAt: 'asc' } });
/** Everything a control may write, for a refusal that must write none of it. */
const stored = async (id: string) => [await row(id), await eventsOf(id), await creditRows()];

const builtPlan = parseDomainPlan(asText(validReply), 'internal_tool');
const firstBuildReplies = () => [validReply, validCodeReply(builtPlan)];
/** The app with a Person entity and its screen added. */
const changeReplies = () => {
  const design = structuredClone(validReply) as unknown as {
    entities: unknown[];
    screens: unknown[];
  };
  design.entities.push({
    name: 'Person',
    fields: [{ name: 'name', kind: 'string', required: true }],
  });
  design.screens.push({ name: 'People', destination: 'People', entities: ['Person'] });
  const code = {
    files: [{ path: PEOPLE_PAGE, content: LARGE_PAGE }],
    messages: { en: { 'domain.people.title': 'People' }, zh: { 'domain.people.title': '人员' } },
  };
  return [design, code];
};

/** The job's clock starts a minute back, so its gateway window holds whole seconds. */
async function started(generationJobId: string): Promise<string> {
  await adminDb.generationJob.update({
    where: { id: generationJobId },
    data: { startedAt: new Date(Date.now() - 60_000) },
  });
  return generationJobId;
}

async function startFirstBuild(): Promise<string> {
  gateway.replies = firstBuildReplies();
  const { generationJobId } = await startJob(app);
  await adminDb.buildRecord.updateMany({ data: { generationJobId } });
  return started(generationJobId);
}

/** Each kind of run: the stages its container reports, in order, and a started job of it. */
const RUNS = {
  'a first build': { stages: CONTAINER_REPORTED_STAGES, start: startFirstBuild },
  'a change': {
    stages: CONTAINER_REPORTED_CHANGE_STAGES,
    /** On an app its own first build made, spent on and put online. */
    async start(): Promise<string> {
      spent(0.3);
      const built = await startFirstBuild();
      await supervise();
      expect(await row(built)).toMatchObject({ status: 'succeeded' });
      await adminDb.directDeploy.deleteMany();
      await adminDb.directDeploy.create({
        data: {
          workspaceId: app.workspaceId,
          projectRepositoryId: app.repositoryId,
          commitSha: remote.remoteHead(),
          state: 'online',
        },
      });
      reports = [];
      gateway.chats = [];
      gateway.replies = changeReplies();
      const { generationJobId } = await startChange(app);
      return started(generationJobId);
    },
  },
} as const;
const each = describe.each(Object.keys(RUNS) as (keyof typeof RUNS)[]);

/** The stages a job's container reached, without the job's own `reading_idea` and `finishing`. */
const reached = async (id: string) =>
  (await eventsOf(id))
    .map(({ stage }) => stage as string)
    .filter((stage) => stage !== 'reading_idea' && stage !== 'finishing');

/** The code a refused control answers with, from the service itself. */
async function refusedWith(act: Promise<unknown>): Promise<string> {
  const error = await act.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(BuildControlError);
  return (error as BuildControlError).code;
}
const control = {
  stop: (id: string, scope = { userId: app.fx.ownerId, workspaceId: app.workspaceId }) =>
    generationJobService.requestStop({ generationJobId: id, projectId: app.projectId }, scope),
  answer: (id: string, scope = { userId: app.fx.ownerId, workspaceId: app.workspaceId }) =>
    generationJobService.answerCheckIn(
      { generationJobId: id, projectId: app.projectId, answer: 'keep_building' },
      scope,
    ),
};

// ── Stop ────────────────────────────────────────────────────────────────────

each('stopping %s', (kind) => {
  const { stages, start } = RUNS[kind];

  it(
    'ends it stopped at its next stage, with its stages, its credits and who asked',
    async () => {
      const id = await start();
      const head = remote.remoteHead();
      const online = await deploys();
      const boots = seen.boots.length;
      gateway.debited = 50_000;
      before[stages[1]] = async () => accepted(await askStop(id));
      await supervise();

      expect(reports.map(({ stage, answer: { control } }) => [stage, control])).toEqual([
        [stages[0], 'continue'],
        [stages[1], 'stop'],
      ]);
      expect(await row(id)).toMatchObject({
        status: 'stopped',
        stopRequestedByUserId: app.fx.ownerId,
        commitSha: null,
        endedAt: expect.any(Date),
      });
      expect(await reached(id)).toEqual([stages[0], stages[1]]);
      expect(remote.remoteHead()).toBe(head);
      // Nothing is put online, and what was online still is.
      expect(await deploys()).toEqual(online);

      const creditsSpent = creditsFromAppQuota(50_000);
      expect(creditsSpent).toBeGreaterThan(0);
      expect((await creditRows()).at(-1)).toMatchObject({
        generationJobId: id,
        creditsSpent,
        outcome: 'stopped',
        isFinal: true,
      });

      const person = await adminDb.user.findUniqueOrThrow({ where: { id: app.fx.ownerId } });
      const first = await progress(id);
      expect(first).toMatchObject({ state: 'stopped', creditsSpent, stoppedByName: person.name });
      expect(first.events.map(({ stage }) => stage)).toEqual(
        kind === 'a change' ? stages.slice(0, 2) : ['reading_idea', ...stages.slice(0, 2)],
      );
      // The reading is the stored row: again, after a fresh sign-in, and for another member.
      expect(await progress(id)).toEqual(first);
      await signIn();
      expect(await progress(id)).toEqual(first);
      await signIn(await addMember({ ...app, ownerId: app.fx.ownerId, ctx: app.fx.ctx }));
      expect(await progress(id)).toMatchObject({
        state: 'stopped',
        creditsSpent,
        stoppedByName: person.name,
      });
      expect(seen.boots).toHaveLength(boots);
      if (kind === 'a change') {
        expect(
          await adminDb.directChange.findUniqueOrThrow({ where: { generationJobId: id } }),
        ).toMatchObject({ outcome: 'stopped', commitSha: null, creditsSpent });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'answers a repeated stop while it still runs and keeps the first request',
    async () => {
      const id = await start();
      await accepted(await askStop(id));
      const asked = await row(id);
      await accepted(await askStop(id));
      expect(await row(id)).toEqual(asked);
      expect(asked).toMatchObject({ status: 'running', stopRequestedByUserId: app.fx.ownerId });
    },
    TEST_TIMEOUT_MS,
  );
});

// ── The pause at 80% ────────────────────────────────────────────────────────

each('the check-in of %s', (kind) => {
  const { stages, start } = RUNS[kind];

  /** A run its container ended at `stage` because the app had spent 80% of its budget. */
  async function pausedAt(stage: string): Promise<string> {
    const id = await start();
    // This run's own debit is far below the budget; only the app's total is near it.
    gateway.debited = 10_000;
    before[stage] = () => spent(0.8);
    await supervise();
    expect(await row(id)).toMatchObject({ status: 'paused', checkInAnswer: null });
    return id;
  }

  it(
    'pauses once the app has spent 80%, and waits without spending or writing anything',
    async () => {
      const id = await start();
      before[stages[1]] = () => spent(0.8);
      // The live app's figure as the credit sweep records it while a run is under way.
      gateway.debited = 10_000;
      await directRunCreditService.tryRecordRunCredit({
        workspaceId: app.workspaceId,
        generationJobId: id,
      });
      await supervise();

      expect(reports.map(({ stage, answer: { control } }) => [stage, control])).toEqual([
        [stages[0], 'continue'],
        [stages[1], 'pause'],
      ]);
      const paused = await stored(id);
      expect(paused[0]).toMatchObject({ status: 'paused', endedAt: null, checkInAnswer: null });
      expect((paused[0] as Awaited<ReturnType<typeof row>>).pausedAt).toBeInstanceOf(Date);
      expect(await reached(id)).toEqual([stages[0], stages[1]]);

      const [boots, queued] = [seen.boots.length, seen.events.length];
      const first = await progress(id);
      expect(first).toMatchObject({
        state: 'paused',
        creditsSpent: creditsFromAppQuota(10_000),
        stoppedByName: null,
        endedAt: null,
      });
      // The app itself goes on spending; the paused run does not.
      spent(0.95);
      for (let read = 0; read < 3; read += 1) expect(await progress(id)).toEqual(first);
      expect(await stored(id)).toEqual(paused);
      expect([seen.boots.length, seen.events.length]).toEqual([boots, queued]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'never pauses an app with no budget of its own, and refuses an answer for it',
    async () => {
      await adminDb.organization.updateMany({ data: { internalBilling: true } });
      const id = await start();
      spent(1);
      let refused: Response | null = null;
      before[stages[1]] = async () => {
        const held = await row(id);
        refused = await answer(id, 'keep_building');
        expect(await row(id)).toEqual(held);
      };
      await supervise();
      expect(reports.map(({ answer: { control } }) => control)).toEqual(
        stages.map(() => 'continue'),
      );
      expect(refused!.status).toBe(409);
      expect(await refused!.json()).toMatchObject({ code: 'check_in_unavailable' });
      expect(await row(id)).toMatchObject({
        status: 'succeeded',
        pausedAt: null,
        checkInAnswer: null,
      });
    },
    TEST_TIMEOUT_MS,
  );

  it.each([stages[1], stages[2]])(
    'keep building starts again at %s and repeats no finished stage',
    async (stage) => {
      const id = await pausedAt(stage);
      const finished = stages.slice(0, stages.indexOf(stage as never));
      const { resumeSnapshot, startedAt } = await row(id);
      const calls = gateway.chats.length;
      reports = [];

      await accepted(await answer(id, 'keep_building'));
      expect(await row(id)).toMatchObject({
        status: 'running',
        checkInAnswer: 'keep_building',
        startedAt,
      });
      expect(await progress(id)).toMatchObject({ state: 'running' });
      expect(seen.boots.at(-1)!.request.env).toMatchObject({ [GENERATION_ENV.resumeStage]: stage });
      expect(JSON.stringify(seen.boots.at(-1))).not.toContain(JSON.stringify(resumeSnapshot));

      await supervise();
      const rest = stages.slice(stages.indexOf(stage as never));
      expect(reports.map(({ stage, answer: { control } }) => [stage, control])).toEqual(
        rest.map((stage) => [stage, 'continue']),
      );
      expect(resumeSnapshot).toBeTruthy();
      expect(reports[0]!.answer.snapshot).toBe(resumeSnapshot);
      if (kind === 'a change') expect(String(resumeSnapshot).length).toBeGreaterThan(16 * 1024);
      // The finished stages were neither reported nor asked of the model again.
      const all = await reached(id);
      for (const done of finished) expect(all.filter((s) => s === done)).toHaveLength(1);
      const unwritten = kind === 'a first build' && stage === stages[1] ? 1 : 0;
      expect(gateway.chats).toHaveLength(calls + unwritten);

      expect(await row(id)).toMatchObject({
        status: 'succeeded',
        commitSha: remote.remoteHead(),
      });
      expect(await progress(id)).toMatchObject({ status: 'succeeded' });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'hands back whole a saved state larger than 16 KB',
    async () => {
      const id = await start();
      const saved = JSON.stringify({ work: 'é'.repeat(64 * 1024) });
      const report = async (snapshot?: string) => {
        const { request, admissionEnv } = seen.boots.at(-1)!;
        const env = { ...(request.env as Record<string, string>), ...admissionEnv };
        const response = await reportRoute(
          new Request(env[GENERATION_ENV.reportUrl]!, {
            method: 'POST',
            headers: { authorization: `Bearer ${env[GENERATION_ENV.reportToken]}` },
            body: JSON.stringify({ kind: 'stage', stage: stages[1], snapshot }),
          }),
          at(id),
        );
        return response.json();
      };
      spent(0.8);
      expect(await report(saved)).toEqual({ accepted: true, control: 'pause' });
      await accepted(await answer(id, 'keep_building'));
      expect(await report()).toEqual({ accepted: true, control: 'continue', snapshot: saved });
    },
    TEST_TIMEOUT_MS,
  );

  it.each([stages[1], stages[2]])(
    'finish up at %s begins no further stage and ends with what exists',
    async (stage) => {
      const base = kind === 'a first build' ? remote.remoteHead() : null;
      const id = await pausedAt(stage);
      const held = remote.remoteHead();
      const calls = gateway.chats.length;
      reports = [];
      const terminal = vi.spyOn(generationJobRepository, 'markTerminal');

      await accepted(await answer(id, 'finish_up'));
      await supervise();
      expect(reports.map(({ stage, answer: { control } }) => [stage, control])).toEqual([
        [stage, 'finish_up'],
      ]);
      expect(gateway.chats).toHaveLength(calls);
      expect(terminal).toHaveBeenCalledOnce();
      expect(await row(id)).toMatchObject({
        status: 'succeeded',
        checkInAnswer: 'finish_up',
        commitSha: remote.remoteHead(),
      });
      const all = await reached(id);
      const later = stages.slice(stages.indexOf(stage as never) + 1);
      for (const skipped of later) expect(all).not.toContain(skipped);

      if (kind === 'a change') {
        // The whole change was rendered before the pause, so the whole change lands, once.
        expect(git(remote.remote, 'rev-list', '--count', `${held}..main`)).toBe('1');
        expect(git(remote.remote, 'show', `main:${PEOPLE_PAGE}`)).toBe(LARGE_PAGE.trim());
        expect(
          await adminDb.directChange.findUniqueOrThrow({ where: { generationJobId: id } }),
        ).toMatchObject({ outcome: 'live', commitSha: remote.remoteHead() });
      } else {
        // Before its write a first build has only the starter; after it, the commit it made.
        expect(remote.remoteHead()).toBe(held);
        expect(held === base).toBe(stage === stages[1]);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'takes one answer to one pause',
    async () => {
      const id = await pausedAt(stages[1]);
      await accepted(await answer(id, 'finish_up'));
      const answered = await stored(id);
      expect(await refusedWith(control.answer(id))).toBe('job_not_paused');
      expect((await answer(id, 'keep_building')).status).toBe(409);
      expect(await stored(id)).toEqual(answered);
      expect(await row(id)).toMatchObject({ checkInAnswer: 'finish_up' });

      await supervise();
      const ended = await stored(id);
      expect(await refusedWith(control.answer(id))).toBe('job_not_paused');
      expect(await stored(id)).toEqual(ended);
    },
    TEST_TIMEOUT_MS,
  );
});

// ── What is refused, by the service and by both routes ──────────────────────

describe('a refused control', () => {
  const MODES = ['first_build', 'change'] as const;
  const ENDED = ['succeeded', 'failed', 'stopped'] as const;
  const owner = () => ({ ...app, ownerId: app.fx.ownerId, ctx: app.fx.ctx });
  const seedRun = (status: GenerationJobStatus, mode: (typeof MODES)[number] = 'first_build') =>
    seedJob(owner(), {
      status,
      mode,
      repositoryId: app.repositoryId,
      startedAt: new Date(),
      ...((ENDED as readonly string[]).includes(status) ? { endedAt: new Date() } : {}),
      ...(status === 'paused' ? { pausedAt: new Date() } : {}),
    });
  const DOORS = [
    ['stop', (id: string) => askStop(id)],
    ['check-in', (id: string) => answer(id, 'keep_building')],
  ] as const;
  async function refused(response: Response, status: number, body: object) {
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toMatchObject({ error: expect.any(String), ...body });
  }

  describe.each(MODES)('on a %s', (mode) => {
    it.each(ENDED)('a job that is %s is never stopped or answered', async (status) => {
      const id = await seedRun(status, mode);
      const held = await stored(id);
      expect(await refusedWith(control.stop(id))).toBe('job_not_running');
      expect(await refusedWith(control.answer(id))).toBe('job_not_paused');
      await refused(await askStop(id), 409, { code: 'job_not_running' });
      await refused(await answer(id, 'finish_up'), 409, { code: 'job_not_paused' });
      expect(await stored(id)).toEqual(held);
      expect(seen.boots).toEqual([]);
    });

    it.each(['queued', 'running'] as const)('a %s job has no pause to answer', async (status) => {
      const id = await seedRun(status, mode);
      const held = await stored(id);
      expect(await refusedWith(control.answer(id))).toBe('job_not_paused');
      await refused(await answer(id, 'keep_building'), 409, { code: 'job_not_paused' });
      expect(await stored(id)).toEqual(held);
    });

    it('a person without app:deploy changes nothing', async () => {
      const member = await addMember(owner());
      const scope = { userId: member, workspaceId: app.workspaceId };
      const running = await seedRun('running', mode);
      const paused = await seedRun('paused', mode);
      const held = [await stored(running), await stored(paused)];
      expect(await refusedWith(control.stop(running, scope))).toBe('not_permitted');
      expect(await refusedWith(control.answer(paused, scope))).toBe('not_permitted');
      await signIn(member);
      const body = { code: 'not_permitted', permission: 'app:deploy' };
      await refused(await askStop(running), 403, body);
      await refused(await answer(paused, 'keep_building'), 403, body);
      expect([await stored(running), await stored(paused)]).toEqual(held);
    });
  });

  it.each(DOORS)(
    '%s answers one 404 for another project’s and workspace’s job',
    async (_n, ask) => {
      const sibling = await createTestProject({
        workspaceId: app.workspaceId,
        actorUserId: app.fx.ownerId,
        identifier: 'SIB',
      });
      const elsewhere = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
      for (const other of [{ ...owner(), projectId: sibling.id }, elsewhere]) {
        const id = await seedJob(other, { status: 'paused', startedAt: new Date() });
        const held = await stored(id);
        expect(await refusedWith(control.stop(id))).toBe('job_not_found');
        expect(await refusedWith(control.answer(id))).toBe('job_not_found');
        await refused(await ask(id), 404, { code: 'job_not_found' });
        expect(await stored(id)).toEqual(held);
      }
    },
  );

  it.each([undefined, null, 'stop', 'continue', ['keep_building']])(
    'the check-in door refuses the answer %j with 400 and reaches no job',
    async (value) => {
      const id = await seedRun('paused');
      const held = await stored(id);
      await refused(await answer(id, value), 400, { code: 'BAD_REQUEST' });
      expect(await stored(id)).toEqual(held);
      expect(seen.boots).toEqual([]);
    },
  );
});

// ── The contracts no unit sees ──────────────────────────────────────────────

describe('the contracts of the control', () => {
  it.each(['stop', 'check-in'])('the %s route reaches the service and nothing below it', (door) => {
    const folder = 'app/api/generation-jobs/[id]';
    const files = [`${folder}/${door}/route.ts`, `${folder}/_controlRoute.ts`];
    const imports = files.map((file) =>
      [...readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*'([^']+)'/g)].map(([, m]) => m!),
    );
    expect(imports[0]).toEqual(['@/lib/services/generationJobService', '../_controlRoute']);
    for (const path of imports.flat()) {
      expect(path).not.toMatch(/prisma|repositories|^@\/lib\/db$/i);
    }
  });

  it('every stored status has a place, stopped as an end and paused as none', async () => {
    const live = ['queued', 'running', 'paused'];
    expect([...GENERATION_JOB_TERMINAL_STATES, ...live].sort()).toEqual(
      Object.values(GenerationJobStatus).sort(),
    );
    expect(GENERATION_JOB_TERMINAL_STATES).toContain('stopped');
    expect(GENERATION_JOB_TERMINAL_STATES).not.toContain('paused');
    // The reading answers each one by its own name, for both kinds of run.
    for (const mode of ['first_build', 'change'] as const) {
      for (const status of Object.values(GenerationJobStatus)) {
        const id = await seedJob(
          { ...app, ownerId: app.fx.ownerId, ctx: app.fx.ctx },
          { status, mode, repositoryId: app.repositoryId, startedAt: new Date() },
        );
        const { state } = await progress(id);
        // A finished change reads by its deploy, and this one never asked for any.
        if (!(mode === 'change' && status === 'succeeded')) expect(state).toBe(status);
      }
    }
  });

  it('both stage vocabularies make up the stored stages, each with its sentence', () => {
    expect([...GENERATION_STAGES, ...CHANGE_STAGES].sort()).toEqual(
      Object.values(GenerationStage).sort(),
    );
    expect(CONTAINER_REPORTED_CHANGE_STAGES).toEqual(CHANGE_STAGES);
    expect(GENERATION_STAGES).toEqual(expect.arrayContaining([...CONTAINER_REPORTED_STAGES]));
    for (const stage of Object.values(GenerationStage)) expect(stageEventText(stage)).toBeTruthy();
  });

  it.each(Object.keys(RUNS) as (keyof typeof RUNS)[])(
    'every row %s’s stop, pause and answer read or write is bound to its workspace',
    async (kind) => {
      const { stages, start } = RUNS[kind];
      const id = await start();
      const bound: [string, unknown][] = [];
      /** Ask the transaction each call was handed which workspace it is bound to. */
      const watch = <T extends object>(repository: T, methods: (keyof T & string)[]) => {
        const calls = repository as Record<string, (...args: unknown[]) => unknown>;
        for (const method of methods) {
          const shipped = calls[method]!.bind(repository);
          vi.spyOn(calls, method).mockImplementation(async (...args) => {
            const tx = args.at(-1) as typeof adminDb | undefined;
            const [setting] = tx?.$queryRaw
              ? await tx.$queryRaw<{ workspace: string }[]>`
                  SELECT current_setting('app.workspace_id', true) AS workspace`
              : [];
            bound.push([method, setting?.workspace ?? 'no transaction']);
            return shipped(...args);
          });
        }
      };
      watch(generationJobRepository, [
        'findById',
        'requestStop',
        'markPaused',
        'resume',
        'recordReport',
        'markTerminal',
      ]);
      watch(generationStageEventRepository, ['findLast', 'create', 'listSince']);
      watch(buildRecordRepository, ['findByGenerationJobId', 'findByRepositoryId']);
      watch(directChangeRepository, ['findByGenerationJobId']);
      watch(directRunCreditRepository, ['findByGenerationJobId', 'listByBuildRecord']);
      watch(onboardingChoiceRepository, ['findById']);
      watch(userRepository, ['findByIds']);

      before[stages[1]] = () => {
        // The app's recorded runs stand in for a gateway that does not answer.
        gateway.used = Number.NaN;
      };
      await adminDb.directRunCredit.updateMany({ data: { creditsSpent: 5_000 } });
      await supervise();
      expect(await row(id)).toMatchObject({ status: 'paused' });
      await accepted(await answer(id, 'keep_building'));
      await accepted(await askStop(id));
      await supervise();
      expect(await progress(id)).toMatchObject({ state: 'stopped' });

      expect(new Set(bound.map(([, workspace]) => workspace))).toEqual(new Set([app.workspaceId]));
      const called = new Set(bound.map(([method]) => method));
      for (const method of [
        'requestStop',
        'markPaused',
        'resume',
        'recordReport',
        'markTerminal',
        'findLast',
        'listByBuildRecord',
        'findByIds',
      ]) {
        expect(called).toContain(method);
      }
    },
    TEST_TIMEOUT_MS,
  );
});
