import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getJob,
  MOTIR_AI_SUBMIT_BUDGET_MS,
  MOTIR_AI_WAKE_TRIGGER,
  jobSubmitWakeTrigger,
  readCodeGraph,
  submitJob,
  type RequestActor,
} from '@/lib/ai/motirAiClient';
import { MotirAiUnavailableError } from '@/lib/ai/errors';
import type { Tenant } from '@/lib/ai/types';
import { db } from '@/lib/db';
import { ECS_CLUSTER_ENV } from '@/lib/deployment/adapters/ecs/ecsServicesStatus';
import { ServiceStartingError } from '@/lib/serviceWake/errors';
import {
  CODEGRAPH_STARTING_REASON,
  codeGraphReadService,
} from '@/lib/services/codeGraphReadService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { WAKE_BOUND_MS, wakeAndHold } from '@/lib/services/serviceWakeHoldService';
import { WAKE_SERVICE_NAMES, WAKE_SERVICES_ENV } from '@/lib/services/serviceWakeService';
import { linkAllWorkspaceReposIntoProject } from '../../fixtures/codeContextFixtures';
import { makeWorkItemFixture, type WorkItemFixture } from '../../fixtures/workItemFixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';
import { stripComments } from '../../helpers/importGraph';
import {
  asleep,
  awake,
  clearRecords,
  commandsFor,
  drive,
  driveToError,
  ecsNameOf,
  forgetWakeMemory,
  GATE_CLUSTER,
  GATE_ORIGINS,
  GATE_RELAY_WS_URL,
  healthProbesOf,
  installWakeWorld,
  logsOf,
  raisesOf,
  startsAnswering,
  useVirtualTime,
  workRequestsOf,
  world,
} from './_wakeWorld';

// ═══════════════════════════════════════════════════════════════════════════════
// THE WAKE STORY GATE — motir-ai's seam, the job pools and the code-graph read
// (MOTIR-12668, story MOTIR-12567)
// ═══════════════════════════════════════════════════════════════════════════════
//
// Each wake child proved its half with the hold faked. Here NOTHING core decides
// is faked: the real wake service (`serviceWakeService.ts`) over its real ECS leaf,
// the real hold (`serviceWakeHoldService.ts`) and the real callers in
// `lib/ai/motirAiClient.ts` and `codeGraphReadService`, over a real Postgres. What
// leaves the process is the world in `./_wakeWorld.ts`: ECS at the SDK client's
// `send`, every HTTP origin at `fetch` — work refused while its service sleeps —
// and time, virtual. The hand-off, terminal and hosted wake points have their own
// gate files beside this one, over the same world.
//
// The exactly-once claims are claims about ORDER across modules (raise, wait, then
// send), so each is read off the world's records: no work request is recorded
// while its service was asleep, and each send is counted.

const AI = 'https://ai.gate.test';
const SERVICE_TOKEN = 'svc-token-gate-must-never-be-logged';
const OWNER = 'moooon-B-V';

let fx: WorkItemFixture;
let tenant: Tenant;
const actor = (): RequestActor => ({ userId: fx.ownerId });

/** motir-ai as the stub models it: jobs by idempotency key, code-graph reads, job reads. */
const ai = {
  jobs: new Map<string, string>(),
  created: [] as string[],
  posts: 0,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** The file's own `fetch`: motir-ai's work paths. Every other host is refused. */
function stubMotirAi(): void {
  ai.jobs = new Map();
  ai.created = [];
  ai.posts = 0;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const method = init?.method ?? 'GET';
    if (url.origin === AI) {
      if (url.pathname === '/v1/jobs' && method === 'POST') {
        ai.posts += 1;
        const body = JSON.parse(String(init?.body)) as { idempotencyKey?: string };
        const known = body.idempotencyKey ? ai.jobs.get(body.idempotencyKey) : undefined;
        if (known) return json(202, { jobId: known, status: 'queued' });
        const jobId = `job_${ai.created.length + 1}`;
        ai.created.push(jobId);
        if (body.idempotencyKey) ai.jobs.set(body.idempotencyKey, jobId);
        return json(202, { jobId, status: 'queued' });
      }
      const read = /^\/v1\/jobs\/([^/]+)$/.exec(url.pathname);
      if (read && method === 'GET') {
        return json(200, {
          jobId: read[1],
          status: 'succeeded',
          result: { answer: 'from motir-ai' },
        });
      }
      if (url.pathname === '/v1/code-graph/read' && method === 'POST') {
        return json(200, { state: 'ok', text: 'the graph answered' });
      }
    }
    throw new TypeError(`fetch failed: the gate does not answer ${method} ${url.href}`);
  });
}

/** Two realized repositories in the fixture's project, for the code-graph read. */
async function seedRepoSet(): Promise<void> {
  await githubInstallationService.persistInstallation({
    workspaceId: fx.workspaceId,
    installation: {
      installationId: `inst-${fx.workspaceId}`,
      accountLogin: OWNER,
      accountType: 'Organization',
    },
    repos: ['motir-core', 'motir-ai'].map((name) => ({
      providerRepoId: `repo-${name}-${fx.workspaceId}`,
      owner: OWNER,
      name,
      defaultBranch: 'main',
      archived: false,
    })),
  });
  await linkAllWorkspaceReposIntoProject({ ...fx.ctx, projectId: fx.projectId });
}

const readGraph = () =>
  readCodeGraph({
    coreWorkspaceId: fx.workspaceId,
    coreProjectId: fx.projectId,
    tool: 'code_explore',
    repoRefs: [`${OWNER}/motir-core`],
    args: { query: 'wakeAndHold' },
  });

const jobPosts = () =>
  world.requests.filter((r) => r.url === `${AI}/v1/jobs` && r.method === 'POST');

beforeEach(async () => {
  await truncateAuthTables();
  fx = await makeWorkItemFixture();
  tenant = {
    organizationId: fx.workspace.organizationId,
    isMeta: false,
    workspaceId: fx.workspaceId,
    projectId: fx.projectId,
    projectKey: fx.projectIdentifier,
  };
  vi.stubEnv('MOTIR_AI_URL', AI);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', SERVICE_TOKEN);
  vi.stubEnv('MOTIR_GATEWAY_URL', GATE_ORIGINS.gateway);
  vi.stubEnv('MOTIR_GATEWAY_RUN_URL', GATE_ORIGINS['gateway-run']);
  vi.stubEnv('MOTIR_RELAY_URL', GATE_RELAY_WS_URL);
  stubMotirAi();
  installWakeWorld({ conversation: AI, ...GATE_ORIGINS });
  useVirtualTime();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A drive slow enough in real time that no open transaction meets its faked timeout. */
const UNHURRIED = { realPauseMs: 10 } as const;

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── one raise for twenty callers ─────────────────────────────────────────────

describe('twenty callers through the motir-ai seam to a sleeping conversation', () => {
  it('all twenty get the answer, after ONE raise of conversation and ONE of the gateway, and every work request found conversation awake', async () => {
    asleep('conversation', { answersAfterMs: 8_000 });
    asleep('gateway', { answersAfterMs: 3_000 });
    const start = Date.now();

    const callers = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0 ? getJob(`job_${i}`, fx.projectId) : readGraph(),
    );
    const answers = await drive(Promise.all(callers));

    expect(answers.filter((a) => 'status' in a && a.status === 'succeeded')).toHaveLength(10);
    expect(answers.filter((a) => 'text' in a && a.text === 'the graph answered')).toHaveLength(10);
    expect(raisesOf('conversation')).toEqual([
      {
        name: 'UpdateServiceCommand',
        input: { cluster: GATE_CLUSTER, service: ecsNameOf('conversation'), desiredCount: 1 },
      },
    ]);
    expect(raisesOf('gateway')).toHaveLength(1);
    // The code graph was awake: read, never raised.
    expect(raisesOf('codegraph-api')).toEqual([]);

    const work = workRequestsOf('conversation');
    expect(work).toHaveLength(20);
    expect(work.every((r) => r.awake.has('conversation'))).toBe(true);
    expect(work.every((r) => r.at - start >= 8_000)).toBe(true);

    // One probe loop for the twenty: one line, its wait the start time set on the fake.
    expect(logsOf('conversation')).toEqual([
      {
        event: 'service_wake',
        service: 'conversation',
        trigger: MOTIR_AI_WAKE_TRIGGER,
        outcome: 'answered',
        waitedMs: expect.any(Number),
      },
    ]);
    expect(Math.abs(logsOf('conversation')[0]!.waitedMs! - 8_000)).toBeLessThanOrEqual(1_000);
  });

  it('a raise ECS refuses fails none of the twenty: they share the one failed raise, it is not cached, and the NEXT call raises once more and wakes them all', async () => {
    asleep('conversation', { answersAfterMs: 8_000, failRaises: 1 });
    asleep('gateway');

    const callers = Array.from({ length: 20 }, (_, i) => getJob(`job_${i}`, fx.projectId));
    const all = Promise.all(callers);
    all.catch(() => undefined);
    // Let the twenty reach the wake: ONE describe and ONE (refused) raise for them all.
    await drive(new Promise((resolve) => setTimeout(resolve, 1_000)));
    expect(raisesOf('conversation')).toHaveLength(1);
    expect(
      commandsFor('conversation').filter((c) => c.name === 'DescribeServicesCommand'),
    ).toHaveLength(1);
    expect(workRequestsOf('conversation')).toEqual([]);

    // The failed raise was not remembered: the next call describes and raises again.
    const next = getJob('job_next', fx.projectId);
    const answers = await drive(Promise.all([all, next]));

    expect(answers[0]).toHaveLength(20);
    expect(answers[1]).toMatchObject({ status: 'succeeded' });
    expect(raisesOf('conversation')).toHaveLength(2);
    expect(
      commandsFor('conversation').filter((c) => c.name === 'DescribeServicesCommand'),
    ).toHaveLength(2);
    const work = workRequestsOf('conversation');
    expect(work).toHaveLength(21);
    expect(work.every((r) => r.awake.has('conversation'))).toBe(true);
  });
});

// ── 0 → 1 only ───────────────────────────────────────────────────────────────

describe('a raise is only ever 0 → 1', () => {
  it.each([1, 2])(
    'a service ECS reads at desired %i is read and never written',
    async (desired) => {
      awake('conversation', desired);
      awake('gateway', desired);

      await expect(drive(getJob('job_1', fx.projectId))).resolves.toMatchObject({
        status: 'succeeded',
      });

      expect(world.commands.filter((c) => c.name === 'UpdateServiceCommand')).toEqual([]);
      expect(
        commandsFor('conversation').filter((c) => c.name === 'DescribeServicesCommand'),
      ).toHaveLength(1);
    },
  );

  it('a wake of all nine sends only describes, the code-graph API’s task reads and one desired-count-1 raise per service on the map', async () => {
    for (const service of WAKE_SERVICE_NAMES) asleep(service, { answersAfterMs: 3_000 });

    await drive(wakeAndHold('story-gate:all-nine', WAKE_SERVICE_NAMES));

    const names = new Set(WAKE_SERVICE_NAMES.map(ecsNameOf));
    for (const command of world.commands) {
      expect([
        'DescribeServicesCommand',
        'UpdateServiceCommand',
        'ListTasksCommand',
        'DescribeTasksCommand',
      ]).toContain(command.name);
      expect(command.input['cluster']).toBe(GATE_CLUSTER);
    }
    for (const service of WAKE_SERVICE_NAMES) {
      expect(raisesOf(service).map((c) => c.input)).toEqual([
        { cluster: GATE_CLUSTER, service: ecsNameOf(service), desiredCount: 1 },
      ]);
    }
    const named = world.commands.flatMap((c) =>
      [
        c.input['service'],
        c.input['serviceName'],
        ...((c.input['services'] as unknown[]) ?? []),
      ].filter((n): n is string => typeof n === 'string'),
    );
    expect(named.every((n) => names.has(n))).toBe(true);
    expect(named.some((n) => /(^|-)(web|worker|operator)$/.test(n) && !names.has(n))).toBe(false);
    // Only the code-graph API is waited on through ECS.
    const taskReads = world.commands.filter((c) => c.name === 'ListTasksCommand');
    expect(taskReads.length).toBeGreaterThan(0);
    expect(taskReads.every((c) => c.input['serviceName'] === ecsNameOf('codegraph-api'))).toBe(
      true,
    );

    // ONE line per service: the waited ones answered after the fake's 3 s, the
    // ones nothing waits on were raised.
    for (const service of WAKE_SERVICE_NAMES) {
      const lines = logsOf(service);
      expect(lines, service).toHaveLength(1);
      expect(lines[0]!.trigger).toBe('story-gate:all-nine');
    }
    for (const service of [
      'conversation',
      'gateway',
      'gateway-run',
      'relay',
      'codegraph-api',
    ] as const) {
      expect(logsOf(service)[0]!.outcome).toBe('answered');
      expect(Math.abs(logsOf(service)[0]!.waitedMs! - 3_000)).toBeLessThanOrEqual(1_000);
    }
    for (const service of [
      'planning',
      'codegraph-worker',
      'precise-worker',
      'gateway-app',
    ] as const) {
      expect(logsOf(service)[0]).toEqual({
        event: 'service_wake',
        service,
        trigger: 'story-gate:all-nine',
        outcome: 'raised',
      });
    }
    // No line carries a credential.
    expect(world.rawLines.some((l) => l.includes(SERVICE_TOKEN) || /bearer/i.test(l))).toBe(false);
  });
});

// ── known awake ─────────────────────────────────────────────────────────────

describe('a service known awake', () => {
  it('costs no ECS command, no health probe and no log line: the call goes straight to the work path', async () => {
    asleep('conversation', { answersAfterMs: 2_000 });
    asleep('gateway');
    await drive(getJob('job_1', fx.projectId));
    expect(logsOf('conversation')).toHaveLength(1);
    clearRecords();

    await drive(getJob('job_2', fx.projectId));

    expect(world.commands).toEqual([]);
    expect(healthProbesOf('conversation')).toEqual([]);
    expect(world.logs).toEqual([]);
    expect(workRequestsOf('conversation')).toHaveLength(1);
  });
});

// ── exactly once ────────────────────────────────────────────────────────────

describe('a keyed job submit while conversation sleeps', () => {
  it('posts nothing while it sleeps, then ONE post, one job, and the caller gets that job', async () => {
    asleep('conversation', { answersAfterMs: 5_000 });
    asleep('gateway');

    const { jobId } = await drive(
      submitJob('ask_project', tenant, {}, actor(), { idempotencyKey: 'gate-key-1' }),
    );

    expect(jobPosts()).toHaveLength(1);
    expect(jobPosts().every((r) => r.awake.has('conversation'))).toBe(true);
    expect(ai.created).toEqual([jobId]);
    expect(ai.posts).toBe(1);
  });
});

describe('the job pools', () => {
  it('a plan job raises planning, the gateway and the code-graph API, waits only for the API’s task; a second plan submit sends no command; another kind raises only conversation and the gateway', async () => {
    asleep('planning', { answersAfterMs: 4_000 });
    asleep('gateway', { answersAfterMs: 4_000 });
    asleep('codegraph-api', { answersAfterMs: 4_000 });

    const first = await drive(submitJob('plan', tenant, {}, actor()));
    expect(first.jobId).toBe('job_1');
    expect(
      world.commands
        .filter((c) => c.name === 'UpdateServiceCommand')
        .map((c) => c.input['service']),
    ).toEqual(
      expect.arrayContaining([
        ecsNameOf('planning'),
        ecsNameOf('gateway'),
        ecsNameOf('codegraph-api'),
      ]),
    );
    expect(world.commands.filter((c) => c.name === 'UpdateServiceCommand')).toHaveLength(3);
    // The API is waited on through ECS and answered after its start; planning is
    // raised and not waited on; the gateway is a companion, raised and not waited on.
    expect(logsOf('codegraph-api')).toMatchObject([
      { trigger: jobSubmitWakeTrigger('plan'), outcome: 'answered' },
    ]);
    expect(Math.abs(logsOf('codegraph-api')[0]!.waitedMs! - 4_000)).toBeLessThanOrEqual(1_000);
    expect(logsOf('planning')).toEqual([
      expect.objectContaining({ trigger: jobSubmitWakeTrigger('plan'), outcome: 'raised' }),
    ]);
    expect(healthProbesOf('gateway')).toEqual([]);
    // The companion's raise is in the log too, read from the raise's report.
    expect(logsOf('gateway')).toEqual([
      expect.objectContaining({ trigger: jobSubmitWakeTrigger('plan'), outcome: 'raised' }),
    ]);
    expect(jobPosts()).toHaveLength(1);
    expect(jobPosts()[0]!.awake.has('codegraph-api')).toBe(true);

    clearRecords();
    await drive(submitJob('plan', tenant, {}, actor()));
    expect(world.commands.filter((c) => c.name === 'UpdateServiceCommand')).toEqual([]);

    forgetWakeMemory();
    for (const service of WAKE_SERVICE_NAMES) awake(service);
    asleep('conversation', { answersAfterMs: 1_000 });
    asleep('gateway');
    clearRecords();
    await drive(submitJob('ask_project', tenant, {}, actor()));
    expect(
      world.commands
        .filter((c) => c.name === 'UpdateServiceCommand')
        .map((c) => c.input['service']),
    ).toEqual([ecsNameOf('conversation'), ecsNameOf('gateway')]);
    expect(commandsFor('planning')).toEqual([]);
    expect(commandsFor('codegraph-api')).toEqual([]);
  });
});

// ── the bound ───────────────────────────────────────────────────────────────

describe('a wake that does not answer within the bound', () => {
  it('reads the bound off the export: the hold’s is the submit budget', () => {
    expect(WAKE_BOUND_MS).toBe(MOTIR_AI_SUBMIT_BUDGET_MS);
  });

  it('a motir-ai call throws MotirAiUnavailableError, sent nothing, and a retry once conversation answers is sent once', async () => {
    asleep('conversation', { neverAnswers: true });
    const start = Date.now();

    const err = await driveToError(getJob('job_1', fx.projectId));

    expect(err).toBeInstanceOf(MotirAiUnavailableError);
    expect(err).toBeInstanceOf(ServiceStartingError);
    expect(Date.now() - start).toBeGreaterThanOrEqual(MOTIR_AI_SUBMIT_BUDGET_MS);
    expect(workRequestsOf('conversation')).toEqual([]);
    expect(logsOf('conversation')).toMatchObject([{ outcome: 'timed_out' }]);

    startsAnswering('conversation');
    await expect(drive(getJob('job_1', fx.projectId))).resolves.toMatchObject({
      status: 'succeeded',
    });
    expect(workRequestsOf('conversation')).toHaveLength(1);
  });

  it('a plan-job submit throws MotirAiUnavailableError with no job posted, and a retry posts one job', async () => {
    asleep('codegraph-api', { neverAnswers: true });

    const err = await driveToError(submitJob('plan', tenant, {}, actor()));

    expect(err).toBeInstanceOf(MotirAiUnavailableError);
    expect(jobPosts()).toEqual([]);
    expect(ai.created).toEqual([]);

    startsAnswering('codegraph-api');
    await expect(drive(submitJob('plan', tenant, {}, actor()))).resolves.toEqual({
      jobId: 'job_1',
    });
    expect(jobPosts()).toHaveLength(1);
  });

  it('a code-graph read answers the retryable graph-starting reason with nothing read, and the retry reads the graph', async () => {
    await seedRepoSet();
    asleep('codegraph-api', { neverAnswers: true });
    const graphReads = () =>
      workRequestsOf('conversation').filter((r) => r.url.endsWith('/v1/code-graph/read'));

    // The read opens a project transaction before it wakes anything, and Prisma's
    // transaction timeout runs on the faked clock: a slow CI query must not let
    // virtual time outrun it, so this case advances 50 ms per 10 ms real.
    const first = await drive(
      codeGraphReadService.read('code_explore', fx.projectIdentifier, { query: 'x' }, fx.ctx),
      UNHURRIED,
    );
    expect(first).toEqual({ state: 'graph_unavailable', reason: CODEGRAPH_STARTING_REASON });
    expect(graphReads()).toEqual([]);

    startsAnswering('codegraph-api');
    const second = await drive(
      codeGraphReadService.read('code_explore', fx.projectIdentifier, { query: 'x' }, fx.ctx),
      UNHURRIED,
    );
    expect(second).toMatchObject({ state: 'ok' });
    expect(graphReads()).toHaveLength(1);
  }, 120_000);
});

// ── an install that does not map a service ──────────────────────────────────

describe('a name map that omits a service, or no map at all', () => {
  it('an omitted gateway gets no command; conversation is still woken and the call answers', async () => {
    vi.stubEnv(
      WAKE_SERVICES_ENV,
      JSON.stringify(
        Object.fromEntries(
          WAKE_SERVICE_NAMES.filter((s) => s !== 'gateway').map((s) => [s, ecsNameOf(s)]),
        ),
      ),
    );
    asleep('conversation', { answersAfterMs: 2_000 });
    asleep('gateway');

    await expect(drive(getJob('job_1', fx.projectId))).resolves.toMatchObject({
      status: 'succeeded',
    });
    expect(commandsFor('gateway')).toEqual([]);
    expect(raisesOf('conversation')).toHaveLength(1);
  });

  it.each([
    ['no map and no cluster', { [WAKE_SERVICES_ENV]: '', [ECS_CLUSTER_ENV]: '' }],
    ['a cluster but no map', { [WAKE_SERVICES_ENV]: '' }],
  ] as const)('%s: no ECS command, no probe, and the request goes straight out', async (_, env) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);

    await expect(drive(getJob('job_1', fx.projectId))).resolves.toMatchObject({
      status: 'succeeded',
    });
    expect(world.commands).toEqual([]);
    expect(healthProbesOf('conversation')).toEqual([]);
    expect(world.logs).toEqual([]);
    expect(workRequestsOf('conversation')).toHaveLength(1);
  });
});

// ── the SDK stays in its leaf ───────────────────────────────────────────────

describe('the raise is sent from ONE place', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.(ts|tsx)$/.test(name) ? [path] : [];
    });
  }

  it('UpdateServiceCommand appears in lib/ and app/ only inside lib/awsServices/, in the wake leaf', () => {
    const root = process.cwd();
    const users = [...sources(join(root, 'lib')), ...sources(join(root, 'app'))]
      .filter((path) => {
        // The cheap test first: only a file that names the command at all is
        // stripped of its comments, so the walk stays fast on a loaded runner.
        const text = readFileSync(path, 'utf8');
        return (
          text.includes('UpdateServiceCommand') &&
          stripComments(text).includes('UpdateServiceCommand')
        );
      })
      .map((path) => relative(root, path).split(sep).join('/'));

    expect(users).toEqual(['lib/awsServices/ecsServiceWakeRepository.ts']);
    // And no wake point holds the ECS SDK itself.
    for (const point of [
      'lib/services/serviceWakeService.ts',
      'lib/services/serviceWakeHoldService.ts',
      'lib/ai/motirAiClient.ts',
      'lib/services/agentTerminalService.ts',
      'lib/services/hostedRunService.ts',
      'lib/services/productionReleaseService.ts',
      'lib/services/tenantAppKeyService.ts',
      'lib/jobs/indexHandoffWake.ts',
    ]) {
      expect(readFileSync(join(root, point), 'utf8'), point).not.toContain('@aws-sdk/');
    }
  }, 60_000);
});
