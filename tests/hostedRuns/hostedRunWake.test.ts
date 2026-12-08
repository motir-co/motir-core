import { generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ECSClient } from '@aws-sdk/client-ecs';
import { fakeOrchestrator } from '@motir/orchestrator';
import { db } from '@/lib/db';
import { hostedRunDispatchId } from '@/lib/hostedRuns/ids';
import { hostedRunDeadline } from '@/lib/hostedRuns/limits';
import { HOSTED_RUN_ADMIT_RETRY_MS, type HostedRunAdmitData } from '@/lib/jobs/types';
import { JobRunDefer } from '@/lib/jobs/engine/defer';
import { engineJob } from '@/lib/jobs/engine/registry';
import { jobServices } from '@/lib/jobs/services';
import '@/lib/jobs/definitions/hostedRunAdmit';
import { _resetRunGitBotAuthors } from '@/lib/github/runGitCredential';
import { SEED_SOURCE_PLATFORM_STARTER } from '@/lib/projectRepos/vocabulary';
import { fleetCeilingService } from '@/lib/services/fleetCeilingService';
import {
  HOSTED_RUN_GATEWAY_STARTING_DETAIL,
  HOSTED_RUN_NEVER_ADMITTED_DETAIL,
  HOSTED_RUN_WAITING_REASONS,
  hostedRunService,
} from '@/lib/services/hostedRunService';
import { hostedAgentContainerService } from '@/lib/services/hostedAgentContainerService';
import { resetShardFakes } from '@/lib/orchestrator';
import { fleetShardOrchestratorService } from '@/lib/services/fleetShardOrchestratorService';
import { ServiceStartingError } from '@/lib/serviceWake/errors';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { workItemsService } from '@/lib/services/workItemsService';
import { adminDb } from '../helpers/adminDb';
import { grantPaidAiPlan } from '../helpers/paidAiPlan';
import { truncateAuthTables, truncateJobRuns } from '../helpers/db';

// A HOSTED RUN'S BOOT WAKES THE GATEWAY (MOTIR-12660, story MOTIR-12567) — the
// admission pass wakes the gateway and gateway-run and WAITS for both between
// the run's cancel re-read and the run key mint, and a wake that does not answer
// is a WAIT (the admission job's own retry), never a failed run. Built on
// `hostedRunAdmit.test.ts`'s setup: real services over real Postgres, the fleet on
// the fake orchestrator, motir-ai, the gateway and GitHub stubbed at `fetch`. The
// hold is faked at its module boundary — its own guarantees are its own suite's.
//
// ⚠️ ONE ORDER LIST is the assertion: the fake hold, the mint request and the
// orchestrator's provision each append to it, so "after" means after.

const hold = vi.hoisted(() => ({
  impl: async (_trigger: string, _services: readonly string[]): Promise<void> => {},
  /** The boot's holds, in order: [trigger, services]. */
  boot: [] as [string, readonly string[]][],
}));
// motir-ai's client holds conversation before each call it makes (MOTIR-12662) —
// the start's model and credit reads pass through the same hold. Those holds are
// the client's own suite's; here they answer at once and are not counted, so the
// fake and its record speak only of the BOOT's wake.
vi.mock('@/lib/services/serviceWakeHoldService', () => ({
  wakeAndHold: vi.fn(async (trigger: string, services: readonly string[]) => {
    if (trigger !== 'hosted-run-boot') return;
    hold.boot.push([trigger, services]);
    return hold.impl(trigger, services);
  }),
}));
/** The boot's holds alone, in the shape the assertions read. */
const holdMock = {
  mockClear: () => {
    hold.boot.length = 0;
  },
  get calls() {
    return hold.boot;
  },
};

let order: string[] = [];

const MODEL = 'claude-opus-5-5';
const AI = 'https://ai.test';
const GATEWAY = 'https://gateway.test';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

interface Stub {
  models?: {
    status?: number;
    ids?: string[];
    /** The platform's per-difficulty defaults (MOTIR-6990). Absent reads as all-null. */
    defaultsByDifficulty?: Partial<Record<'trivial' | 'low' | 'medium' | 'high', string | null>>;
  };
  mayRun?: boolean | 'unanswerable';
  /** `GET /repos/{owner}/{name}/installation` status, by `owner/name`. Default 200. */
  installation?: Record<string, number>;
}

let calls: Call[] = [];

function stub(s: Stub = {}): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      calls.push({ url, method, body });
      const json = (status: number, payload: unknown) =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { 'content-type': 'application/json' },
        });

      if (url === `${AI}/v1/agent-models`) {
        const status = s.models?.status ?? 200;
        if (status !== 200) return json(status, { code: 'internal_error' });
        const ids = s.models?.ids ?? [MODEL];
        return json(200, {
          models: ids.map((id) => ({
            id,
            provider: id.startsWith('deepseek') ? 'deepseek' : 'anthropic',
          })),
          default: ids[0] ?? null,
          ...(s.models?.defaultsByDifficulty
            ? {
                defaultsByDifficulty: {
                  trivial: null,
                  low: null,
                  medium: null,
                  high: null,
                  ...s.models.defaultsByDifficulty,
                },
              }
            : {}),
        });
      }
      if (url === `${AI}/v1/credits/agent-run-check`) {
        if (s.mayRun === 'unanswerable') return json(503, { code: 'internal_error' });
        const mayRun = s.mayRun ?? true;
        return json(200, {
          coreOrganizationId: body?.coreOrganizationId,
          balanceCredits: mayRun ? 250 : 0,
          hasCredits: mayRun,
          mayRun,
        });
      }
      if (url === `${GATEWAY}/api/motir/run-keys` && method === 'POST') {
        order.push('mint');
        return json(201, {
          key: 'sk-run-key-secret',
          runRef: body?.runRef,
          coreOrganizationId: body?.coreOrganizationId,
          expiresAt: body?.expiresAt,
          lane: 'agent',
        });
      }
      if (url.startsWith(`${GATEWAY}/api/motir/run-keys/`) && method === 'DELETE') {
        return json(200, { runRef: url.split('/').pop(), revoked: 1 });
      }
      const inst = /\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url);
      if (inst && method === 'GET') {
        const repo = inst[1] ?? '';
        const status = s.installation?.[repo] ?? 200;
        if (status !== 200) return json(status, {});
        const owner = repo.split('/')[0];
        return json(200, {
          id: 42,
          account: { login: owner },
          permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
          suspended_at: null,
          html_url: `https://github.com/organizations/${owner}/settings/installations/42`,
        });
      }
      throw new Error(`unexpected fetch in test: ${method} ${url}`);
    }),
  );
}

const mintCalls = () =>
  calls.filter((c) => c.url === `${GATEWAY}/api/motir/run-keys` && c.method === 'POST');

let repoSeq = 0;

/** A project repository with a realized GitHub repository behind it. */
async function seedRepo(opts: {
  state: 'created' | 'connected';
  owner: string;
  name: string;
}): Promise<string> {
  repoSeq += 1;
  const organizationId = fx.workspace.organizationId;
  const inst = await adminDb.githubInstallation.upsert({
    where: { installationId: `inst-${fx.workspaceId}-${opts.owner}` },
    create: {
      installationId: `inst-${fx.workspaceId}-${opts.owner}`,
      workspaceId: fx.workspaceId,
      organizationId,
      accountLogin: opts.owner,
      accountType: 'Organization',
      provider: 'github',
    },
    update: {},
  });
  const mirror = await adminDb.githubRepo.create({
    data: {
      installationId: inst.id,
      workspaceId: fx.workspaceId,
      organizationId,
      repoId: String(800_000 + repoSeq),
      owner: opts.owner,
      name: opts.name,
      defaultBranch: 'main',
      archived: false,
      provider: 'github',
    },
  });
  const row = await adminDb.projectRepo.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      role: 'web',
      name: opts.name,
      seedSource: SEED_SOURCE_PLATFORM_STARTER,
      state: opts.state,
      position: `a${String(repoSeq).padStart(3, '0')}`,
      githubRepoId: mirror.id,
    },
  });
  return row.id;
}

let fx: WorkItemFixture;

/** A card created the way the product creates one — in its workflow's initial status. */
function newCard(title: string) {
  return workItemsService.createWorkItem({ projectId: fx.projectId, kind: 'task', title }, fx.ctx);
}

let seq = 0;
const start = (key: string) =>
  hostedRunService.start(
    { workItemKey: key, model: MODEL, idempotencyKey: `idem-${++seq}` },
    fx.ctx,
  );

const runRow = (id: string) => adminDb.dispatchRun.findUniqueOrThrow({ where: { id } });

/** The admission job's payload, exactly as the start path stored it. */
async function admitPayload(dispatchRunId: string): Promise<HostedRunAdmitData> {
  const events = await adminDb.jobEvent.findMany({ where: { name: 'hosted-run/admit' } });
  const event = events.find(
    (e) => (e.data as unknown as HostedRunAdmitData).dispatchRunId === dispatchRunId,
  );
  if (!event) throw new Error(`no admission event for ${dispatchRunId}`);
  return event.data as unknown as HostedRunAdmitData;
}

/** Free the slot the first run's container holds — as its settle would. */
const releaseSlotOf = (dispatchRunId: string) =>
  fleetCeilingService.release('hosted_agent', hostedRunDispatchId(dispatchRunId), dispatchRunId);

const waitingLines = async (dispatchRunId: string) =>
  (await adminDb.dispatchRunEvent.findMany({ where: { dispatchRunId, kind: 'log' } }))
    .map((e) => e.body ?? '')
    .filter((body) => body.startsWith('[motir] waiting for room'));

/** A Standard org (one agent run at once) with one run already booted. */
async function oneRunningAndOneHeld(): Promise<{ first: string; held: string; heldKey: string }> {
  await seedRepo({ state: 'created', owner: 'motir-projects', name: 'site' });
  const a = await newCard('the first card');
  const b = await newCard('the second card');
  const first = await start(a.identifier);
  expect(fakeOrchestrator.provisioned).toHaveLength(1);
  const held = await start(b.identifier);
  return { first: first.dispatchRunId, held: held.dispatchRunId, heldKey: b.identifier };
}

grantPaidAiPlan('standard');

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
  await adminDb.fleetInFlightSlot.deleteMany({});
  await adminDb.fleetShard.deleteMany({});
  fakeOrchestrator.reset();
  resetShardFakes();
  fleetShardOrchestratorService.resetCache();
  _resetRunGitBotAuthors();
  fx = await makeWorkItemFixture();
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv('MOTIR_AI_URL', `${AI}/`);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
  vi.stubEnv('MOTIR_GATEWAY_URL', GATEWAY);
  vi.stubEnv('MOTIR_GATEWAY_RUN_URL', GATEWAY);
  vi.stubEnv('MOTIR_RUN_KEY_MINT_SECRET', 'mint-secret');
  vi.stubEnv('MOTIR_BASE_URL', 'https://app.test/');
  vi.stubEnv('GITHUB_STUDIO_APP_ID', '111');
  vi.stubEnv('GITHUB_STUDIO_APP_PRIVATE_KEY', PEM);
  vi.stubEnv('GITHUB_APP_ID', '222');
  vi.stubEnv('GITHUB_APP_PRIVATE_KEY', PEM);
  stub();
  order = [];
  holdMock.mockClear();
  hold.impl = async () => {
    order.push('hold');
  };
  const provision = fakeOrchestrator.provision.bind(fakeOrchestrator);
  vi.spyOn(fakeOrchestrator, 'provision').mockImplementation(async (spec) => {
    order.push('provision');
    return provision(spec);
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await adminDb.fleetInFlightSlot.deleteMany({});
  await adminDb.fleetShard.deleteMany({});
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});
const gatewayStartingError = () => new ServiceStartingError('gateway', 'hosted-run-boot', 90_000);

/** One open run on an exempt-at-boot org: the Standard plan's first run boots. */
async function oneCard(title = 'a card') {
  await seedRepo({ state: 'created', owner: 'motir-projects', name: 'site' });
  return newCard(title);
}

const waitingReasons = async (dispatchRunId: string) =>
  (await adminDb.dispatchRunEvent.findMany({ where: { dispatchRunId, kind: 'log' } }))
    .map((e) => (e.data as { reason?: unknown } | null)?.reason)
    .filter((r) => r !== undefined);

const runCredentials = (dispatchRunId: string) =>
  adminDb.apiToken.count({ where: { dispatchRunId } });

describe('the boot wakes the gateway and gateway-run, then mints once', () => {
  it('wakes once, with both names and the label, after the cancel check and before the one mint and the provision', async () => {
    const card = await oneCard();
    const started = await start(card.identifier);

    expect(holdMock.calls).toHaveLength(1);
    expect(holdMock.calls).toEqual([['hosted-run-boot', ['gateway', 'gateway-run']]]);
    expect(order).toEqual(['hold', 'mint', 'provision']);
    expect(mintCalls()).toHaveLength(1);
    expect(fakeOrchestrator.specs[0]!.env).toMatchObject({
      MOTIR_RUN_KEY: 'sk-run-key-secret',
      MOTIR_GATEWAY_URL: GATEWAY,
    });
    expect(await runRow(started.dispatchRunId)).toMatchObject({ status: 'running' });
    const supervise = await adminDb.jobEvent.findMany({ where: { name: 'hosted-run/supervise' } });
    expect(supervise.map((e) => (e.data as { dispatchRunId: string }).dispatchRunId)).toEqual([
      started.dispatchRunId,
    ]);
  });

  it('AWAITS the hold: a hold that answers late still comes before the mint and the provision', async () => {
    hold.impl = async () => {
      order.push('hold:start');
      await new Promise((resolve) => setTimeout(resolve, 25));
      order.push('hold:answered');
    };
    const card = await oneCard();
    await start(card.identifier);
    expect(order).toEqual(['hold:start', 'hold:answered', 'mint', 'provision']);
  });
});

describe('a cancelled run wakes nothing', () => {
  it('cancelled before the pass: no hold, no mint, no ECS command', async () => {
    const send = vi.spyOn(ECSClient.prototype, 'send');
    const { first, held } = await oneRunningAndOneHeld();
    // The first run's boot woke once; the held run's pass never reached its builder.
    expect(holdMock.calls).toHaveLength(1);
    await hostedRunService.cancel(held, fx.ctx);
    await releaseSlotOf(first);

    expect(await hostedRunService.admit(await admitPayload(held))).toEqual({ kind: 'closed' });
    expect(holdMock.calls).toHaveLength(1);
    expect(mintCalls()).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    expect(await runCredentials(held)).toBe(0);
  });

  it('cancelled while the pass waited for its slot: closed, the slot back, nothing woken or minted', async () => {
    const send = vi.spyOn(ECSClient.prototype, 'send');
    const { first, held } = await oneRunningAndOneHeld();
    await releaseSlotOf(first);
    holdMock.mockClear();
    const boot = hostedAgentContainerService.boot.bind(hostedAgentContainerService);
    vi.spyOn(hostedAgentContainerService, 'boot').mockImplementation(async (request, options) => {
      // The cancel lands after the pass's own read, while it asks for its slot.
      await hostedRunService.cancel(held, fx.ctx);
      return boot(request, options);
    });

    expect(await hostedRunService.admit(await admitPayload(held))).toEqual({ kind: 'closed' });
    expect(holdMock.calls).toEqual([]);
    expect(mintCalls()).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    expect(fakeOrchestrator.provisioned).toHaveLength(1);
    expect(
      await adminDb.fleetInFlightSlot.count({ where: { ref: hostedRunDispatchId(held) } }),
    ).toBe(0);
  });
});

describe('a wake that does not answer is a WAIT, never a failed run', () => {
  it('the start leaves the run open and waiting: no container, no key, no credential, the slot back, one line, the admit event', async () => {
    hold.impl = async () => {
      throw gatewayStartingError();
    };
    const card = await oneCard();
    const started = await start(card.identifier);
    const id = started.dispatchRunId;

    expect(await runRow(id)).toMatchObject({ status: 'running', stopReason: null });
    expect(fakeOrchestrator.provisioned).toEqual([]);
    expect(mintCalls()).toEqual([]);
    expect(await runCredentials(id)).toBe(0);
    expect(await adminDb.fleetInFlightSlot.count()).toBe(0);
    expect(await waitingReasons(id)).toEqual(['gateway_starting']);
    const lines = await waitingLines(id);
    expect(lines).toEqual([`[motir] waiting for room: ${HOSTED_RUN_GATEWAY_STARTING_DETAIL}\n`]);
    expect(lines[0]).toContain('gateway is starting up');
    const card2 = await adminDb.workItem.findFirstOrThrow({
      where: { identifier: card.identifier },
    });
    expect(card2.status).toBe('in_progress');
    expect(await admitPayload(id)).toMatchObject({ dispatchRunId: id });

    // A second pass still unanswered writes no second identical line.
    expect(await hostedRunService.admit(await admitPayload(id))).toEqual({
      kind: 'waiting',
      detail: HOSTED_RUN_GATEWAY_STARTING_DETAIL,
    });
    expect(await waitingReasons(id)).toEqual(['gateway_starting']);
    expect(await adminDb.fleetInFlightSlot.count()).toBe(0);
  });

  it('through the admission job: defers by the retry interval, then boots ONCE when the gateway answers, and times out at the backstop', async () => {
    hold.impl = async () => {
      throw gatewayStartingError();
    };
    const card = await oneCard();
    const id = (await start(card.identifier)).dispatchRunId;
    const data = await admitPayload(id);
    const job = engineJob('hosted-run/admit')!;
    const runJob = (): Promise<unknown> =>
      Promise.resolve(job.handler({ event: { data } } as never, jobServices as never));

    const before = Date.now();
    const deferred = await runJob().then(
      () => null,
      (err: unknown) => err,
    );
    expect(deferred).toBeInstanceOf(JobRunDefer);
    const resumeAt = (deferred as JobRunDefer).resumeAt.getTime();
    expect(resumeAt).toBeGreaterThanOrEqual(before + HOSTED_RUN_ADMIT_RETRY_MS);
    expect(resumeAt).toBeLessThanOrEqual(Date.now() + HOSTED_RUN_ADMIT_RETRY_MS);
    expect(await runRow(id)).toMatchObject({ status: 'running' });

    hold.impl = async () => {
      order.push('hold');
    };
    expect(await runJob()).toEqual({ kind: 'booted' });
    expect(fakeOrchestrator.provisioned).toHaveLength(1);
    expect(mintCalls()).toHaveLength(1);
    expect(await runCredentials(id)).toBe(1);
  });

  it('a pass reached after the backstop ends the run timed out, as before', async () => {
    hold.impl = async () => {
      throw gatewayStartingError();
    };
    const card = await oneCard();
    const id = (await start(card.identifier)).dispatchRunId;
    const startedAt = (await runRow(id)).startedAt;
    expect(
      await hostedRunService.admit(await admitPayload(id), {
        now: () => hostedRunDeadline(startedAt),
      }),
    ).toEqual({ kind: 'failed', detail: HOSTED_RUN_NEVER_ADMITTED_DETAIL });
    expect(await runRow(id)).toMatchObject({ status: 'timed_out' });
  });
});

describe('any other wake failure does not change the mint', () => {
  it('is logged and swallowed: the mint runs and the run boots', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    hold.impl = async () => {
      throw new Error('ECS said no');
    };
    const card = await oneCard();
    const id = (await start(card.identifier)).dispatchRunId;
    expect(fakeOrchestrator.provisioned).toHaveLength(1);
    expect(mintCalls()).toHaveLength(1);
    expect(await runRow(id)).toMatchObject({ status: 'running' });
    expect(error).toHaveBeenCalledWith(
      '[hostedRunService] the gateway wake failed; minting the run key anyway',
      expect.objectContaining({
        dispatchRunId: id,
        detail: expect.stringContaining('ECS said no'),
      }),
    );
  });

  it('with the gateway origin unset, the mint’s own failure ends the run — never a wait', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    hold.impl = async () => {
      throw new Error('no gateway origin');
    };
    vi.stubEnv('MOTIR_GATEWAY_URL', '');
    const card = await oneCard();
    await expect(start(card.identifier)).rejects.toThrow();
    const run = await adminDb.dispatchRun.findFirstOrThrow({});
    expect(run.status).toBe('failed');
    expect(await waitingReasons(run.id)).toEqual([]);
    expect(fakeOrchestrator.provisioned).toEqual([]);
  });
});

it('HOSTED_RUN_WAITING_REASONS is unchanged: gateway_starting is not a container deferral', () => {
  expect([...HOSTED_RUN_WAITING_REASONS].sort()).toEqual([
    'plan_cap',
    'plan_unknown',
    'shard_capacity',
  ]);
});
