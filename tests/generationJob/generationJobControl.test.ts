// MOTIR-13748 — a run's stop, its pause at 80% of the app's build budget and its check-in
// answer, against real Postgres. GitHub, the container service, the queue send, the
// limits table and the gateway are recorded stubs.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  budget: 1_500_000 as number | null,
  spend: null as null | { usedQuota: number; remainingQuota: number; unlimitedQuota: boolean },
  onSpendRead: null as null | (() => Promise<void>),
}));
vi.mock('@/lib/hosting/buildDirectlyLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hosting/buildDirectlyLimits')>()),
  limitsFor: async () => ({ standing: 'free', perAppCreditBudget: stubs.budget }),
}));
vi.mock('@/lib/gateway/appKeyClient', async (importOriginal) => {
  const { GatewayAppKeyUnavailableError } = await import('@/lib/gateway/errors');
  return {
    ...(await importOriginal<typeof import('@/lib/gateway/appKeyClient')>()),
    readGatewayAppKeyRunDebit: async () => ({ debitedQuota: 0 }),
    readGatewayAppKeySpend: async (keyId: number) => {
      await stubs.onSpendRead?.();
      if (!stubs.spend) throw new GatewayAppKeyUnavailableError('no answer');
      return { keyId, ...stubs.spend };
    },
  };
});
vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: async (name: string, data: Record<string, unknown>) => {
    const { seen, mode } = await import('./jobFixtures');
    if (mode.sendFails) throw new Error('the queue is down');
    seen.events.push({ name, data });
  },
}));
vi.mock('@/lib/github/runGitCredential', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/runGitCredential')>()),
  mintRepositoryCredential: async () => {
    const { seen, WRITE_TOKEN } = await import('./jobFixtures');
    return {
      repository: 'acme/app',
      token: `${WRITE_TOKEN}-${seen.boots.length}`,
      expiresAt: new Date(Date.now() + 3600_000),
      author: { name: 'bot', email: 'bot@example.test' },
    };
  },
  readDefaultBranchHeadSha: async () => {
    const { mode } = await import('./jobFixtures');
    if (mode.head instanceof Error) throw mode.head;
    return mode.head;
  },
  revokeRepositoryCredential: async (token: string) => {
    const { seen } = await import('./jobFixtures');
    seen.revoked.push(token);
    return true;
  },
}));
vi.mock('@/lib/orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestrator')>()),
  hostedAgentFleetConfig: () => ({ image: 'img@sha256:abc', region: 'iad' }),
}));
vi.mock('@/lib/gateway/runKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/runKeyClient')>()),
  gatewayRunUrl: () => 'https://gateway.test',
}));

import { POST } from '@/app/api/generation-jobs/[id]/report/route';
import { PROJECT_APP_NEAR_BUDGET_FRACTION } from '@/lib/appSurface/appBudget';
import { db } from '@/lib/db';
import { BuildControlError } from '@/lib/generationJob/errors';
import {
  GENERATION_ENV,
  GENERATION_JOB_CONTROLS,
  GENERATION_JOB_REASONS,
  GENERATION_JOB_TERMINAL_STATES,
} from '@/lib/generationJob/vocabulary';
import { appGatewayTokenService } from '@/lib/services/appGatewayTokenService';
import { directBuildDeployTriggerService } from '@/lib/services/directBuildDeployTriggerService';
import { fleetCeilingService } from '@/lib/services/fleetCeilingService';
import {
  GENERATION_CHANGE_JOB_ID,
  generationJobService,
} from '@/lib/services/generationJobService';
import {
  hostedAgentContainerService,
  type HostedAgentContainerOutcome,
} from '@/lib/services/hostedAgentContainerService';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  GATEWAY_TOKEN,
  MOVED_SHA,
  WRITE_TOKEN,
  entities,
  installServiceSpies,
  makeChangeApp,
  memoSteps,
  mode,
  resetSeams,
  screens,
  seen,
  startChange,
  startJob,
  type TestRepository,
} from './jobFixtures';

const BUDGET = 1_500_000;
/** The app's spend against its key's own budget. */
const spent = (share: number) => ({
  usedQuota: BUDGET * share,
  remainingQuota: BUDGET * (1 - share),
  unlimitedQuota: false,
});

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

let app: TestRepository;
const deployAsk = vi.fn();

beforeEach(async () => {
  await truncateAuthTables();
  resetSeams();
  installServiceSpies();
  stubs.budget = BUDGET;
  stubs.spend = spent(0.1);
  stubs.onSpendRead = null;
  memos = [];
  vi.stubEnv('ENVIRONMENT_CONFIG_ENCRYPTION_KEY', 'cd'.repeat(32));
  vi.spyOn(appGatewayTokenService, 'readForChange').mockResolvedValue(GATEWAY_TOKEN);
  vi.spyOn(directBuildDeployTriggerService, 'requestDeployForFinishedChange').mockImplementation(
    deployAsk.mockReset(),
  );
  vi.spyOn(hostedAgentContainerService, 'advance').mockResolvedValue(SETTLED);
  app = await makeChangeApp();
  await adminDb.buildRecord.updateMany({ data: { gatewayKeyRef: 7 } });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

interface Run {
  id: string;
  token: string;
}
const row = (id: string) => adminDb.generationJob.findUniqueOrThrow({ where: { id } });
const credit = (id: string) =>
  adminDb.directRunCredit.findUniqueOrThrow({ where: { generationJobId: id } });
const changeOf = (id: string) =>
  adminDb.directChange.findUniqueOrThrow({ where: { generationJobId: id } });
const stagesOf = async (id: string) =>
  (
    await adminDb.generationStageEvent.findMany({
      where: { generationJobId: id },
      orderBy: { sequenceNumber: 'asc' },
    })
  ).map((event) => event.stage);

/** One stage report through the route, as the container sends it. */
async function report(run: Run, stage: string, snapshot?: unknown) {
  const response = await POST(
    new Request(`https://motir.test/api/generation-jobs/${run.id}/report`, {
      method: 'POST',
      headers: { authorization: `Bearer ${run.token}` },
      body: JSON.stringify({
        kind: 'stage',
        stage,
        ...(snapshot === undefined ? {} : { snapshot }),
      }),
    }),
    { params: Promise.resolve({ id: run.id }) },
  );
  return { status: response.status, body: await response.json() };
}

/** The steps each queue run has already taken, by its event. */
let memos: ReturnType<typeof memoSteps>[] = [];

/** Run the queue handler for the newest event, with its container already settled. */
async function settleLatest(run: Run, index = seen.events.length - 1) {
  const { name, data } = seen.events[index]!;
  const handler =
    name === GENERATION_CHANGE_JOB_ID
      ? generationJobService.runChangeGenerationJob
      : generationJobService.runGenerationJob;
  await handler.call(generationJobService, `queue-${index}`, data as never, {
    steps: (memos[index] ??= memoSteps()),
  });
  return row(run.id);
}

const owner = () => ({ userId: app.fx.ownerId, workspaceId: app.workspaceId });
const target = (run: Run, projectId = app.projectId) => ({ generationJobId: run.id, projectId });
const stop = (run: Run) => generationJobService.requestStop(target(run), owner());
const answer = (run: Run, value: 'keep_building' | 'finish_up') =>
  generationJobService.answerCheckIn({ ...target(run), answer: value }, owner());
const latestRun = (run: Run): Run => ({
  id: run.id,
  token: seen.boots.at(-1)!.admissionEnv!.MOTIR_GENERATION_REPORT_TOKEN!,
});
async function codeOf(act: Promise<unknown>): Promise<string> {
  const error = await act.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(BuildControlError);
  expect((error as BuildControlError).reason).toMatch(/\.$/);
  return (error as BuildControlError).code;
}

/** Each mode's start and the two stages a test walks. */
const MODES = {
  'a first build': {
    first: 'designing_domain',
    second: 'writing_schema',
    env: { [GENERATION_ENV.idea]: 'a loan tracker' },
    async start(): Promise<Run> {
      await adminDb.generationManifest.deleteMany();
      const choice = await onboardingChoiceService.createChoice({
        workspaceId: app.workspaceId,
        userId: app.fx.ownerId,
        ideaText: 'a loan tracker',
        choice: 'build_directly',
      });
      const { generationJobId, reportToken } = await startJob(app);
      await adminDb.buildRecord.updateMany({ data: { choiceId: choice.id, generationJobId } });
      return { id: generationJobId, token: reportToken };
    },
  },
  'a change': {
    first: 'change_entities_schema',
    second: 'change_screens',
    env: {
      [GENERATION_ENV.changeText]: 'Add a due date to loans.',
      [GENERATION_ENV.changeManifest]: JSON.stringify({
        hostingUseCase: 'internal_tool',
        entities,
        screens,
      }),
    },
    async start(): Promise<Run> {
      const { generationJobId, reportToken } = await startChange(app);
      return { id: generationJobId, token: reportToken };
    },
  },
} as const;
const each = describe.each(Object.keys(MODES) as (keyof typeof MODES)[]);

it('names the states, the controls and the resume env once', () => {
  expect([...GENERATION_JOB_TERMINAL_STATES]).toEqual([
    'succeeded',
    'failed',
    'stopped_for_no_credit',
    'stopped',
  ]);
  expect([...GENERATION_JOB_CONTROLS]).toEqual(['continue', 'stop', 'pause', 'finish_up']);
  expect(GENERATION_ENV.resumeStage).toBe('MOTIR_GENERATION_RESUME_STAGE');
});

each('stopping %s', (name) => {
  const { first, second, start } = MODES[name];

  it('records who asked, answers the next stage report stop and ends the job stopped', async () => {
    const run = await start();
    expect(await report(run, first)).toEqual({
      status: 200,
      body: { accepted: true, control: 'continue' },
    });
    await stop(run);
    const asked = await row(run.id);
    expect(asked).toMatchObject({ status: 'running', stopRequestedByUserId: app.fx.ownerId });
    expect(asked.stopRequestedAt).not.toBeNull();
    // A stop outranks a check-in that is due.
    stubs.spend = spent(0.9);
    expect((await report(run, second)).body).toEqual({ accepted: true, control: 'stop' });

    mode.head = MOVED_SHA;
    expect(await settleLatest(run)).toMatchObject({
      status: 'stopped',
      reason: GENERATION_JOB_REASONS.stopped,
      repositoryState: 'moved',
      repositoryHeadSha: MOVED_SHA,
      pausedAt: null,
    });
    expect(await stagesOf(run.id)).toEqual(expect.arrayContaining([first, second]));
    expect(await credit(run.id)).toMatchObject({ outcome: 'stopped', isFinal: true });
    expect(deployAsk).not.toHaveBeenCalled();

    // Terminal: nothing moves it again.
    expect((await report(run, second)).body.code).toBe('job_not_running');
    expect(await codeOf(stop(run))).toBe('job_not_running');
    expect(await codeOf(answer(run, 'keep_building'))).toBe('job_not_paused');
  });

  it('keeps the first request when asked twice', async () => {
    const run = await start();
    await stop(run);
    const { stopRequestedAt } = await row(run.id);
    await stop(run);
    expect((await row(run.id)).stopRequestedAt).toEqual(stopRequestedAt);
  });

  it('leaves what the container reported first', async () => {
    const run = await start();
    await stop(run);
    await adminDb.generationJob.update({ where: { id: run.id }, data: { noCredit: true } });
    expect(await settleLatest(run)).toMatchObject({ status: 'stopped_for_no_credit' });

    const failed = await start();
    await stop(failed);
    await adminDb.generationJob.update({ where: { id: failed.id }, data: { reason: 'It broke.' } });
    expect(await settleLatest(failed)).toMatchObject({ status: 'failed', reason: 'It broke.' });

    await adminDb.generationJob.updateMany({ data: { repositoryState: 'unchanged' } });
    const done = await start();
    await stop(done);
    await adminDb.generationJob.update({ where: { id: done.id }, data: { commitSha: MOVED_SHA } });
    expect(await settleLatest(done)).toMatchObject({ status: 'succeeded' });
  });
});

each('the check-in of %s', (name) => {
  const { first, second, env, start } = MODES[name];

  /** A run paused at its second stage with its work saved. */
  async function pausedRun(snapshot: unknown = '{"v":1}'): Promise<Run> {
    const run = await start();
    expect((await report(run, first)).body.control).toBe('continue');
    stubs.spend = spent(PROJECT_APP_NEAR_BUDGET_FRACTION);
    expect((await report(run, second, snapshot)).body).toEqual({
      accepted: true,
      control: 'pause',
    });
    return run;
  }

  it('pauses at 80% of the app budget, and stays paused with nothing written for its end', async () => {
    const run = await pausedRun();
    const paused = await row(run.id);
    expect(paused).toMatchObject({
      status: 'paused',
      checkInAnswer: null,
      endedAt: null,
      resumeSnapshot: '{"v":1}',
    });
    expect(paused.pausedAt).not.toBeNull();
    const events = await stagesOf(run.id);

    // The container that ended at the boundary, a second pass, and a dead queue run.
    await settleLatest(run);
    await settleLatest(run);
    await generationJobService.settleDeadChangeRun(
      { jobId: GENERATION_CHANGE_JOB_ID },
      seen.events[0]!.data,
    );
    expect(await row(run.id)).toEqual(paused);
    expect((await stagesOf(run.id)).filter((s) => s !== 'reading_idea')).toEqual(events);
    expect(await credit(run.id)).toMatchObject({ outcome: null, isFinal: false });
    expect((await report(run, second)).body.code).toBe('job_not_running');
    expect(await codeOf(stop(run))).toBe('job_not_running');
  });

  it('goes on below 80%', async () => {
    const run = await start();
    stubs.spend = spent(PROJECT_APP_NEAR_BUDGET_FRACTION - 0.0001);
    expect((await report(run, first)).body.control).toBe('continue');
  });

  it('keep building boots the job again at the paused stage and never pauses it twice', async () => {
    const big = 'x'.repeat(64 * 1024);
    const run = await pausedRun(big);
    const before = await row(run.id);
    await settleLatest(run);
    await answer(run, 'keep_building');

    const resumed = await row(run.id);
    expect(resumed).toMatchObject({ status: 'running', checkInAnswer: 'keep_building' });
    expect(resumed.startedAt).toEqual(before.startedAt);
    expect(resumed.pausedAt).toEqual(before.pausedAt);
    expect(resumed.reportTokenHash).not.toBe(before.reportTokenHash);

    const boot = seen.boots.at(-1)!;
    expect(boot.request).toMatchObject({ dispatchId: `generation-job:${run.id}` });
    expect(boot.request.env).toMatchObject({ ...env, [GENERATION_ENV.resumeStage]: second });
    expect(JSON.stringify(boot)).not.toContain(big);
    expect(boot.admissionEnv).toMatchObject({ LLM_GATEWAY_TOKEN: GATEWAY_TOKEN });
    // The paused container's write credential is of no use to anybody now.
    expect(seen.revoked).toEqual([`${WRITE_TOKEN}-0`]);

    expect(seen.events).toHaveLength(2);
    expect(seen.events[1]!.name).toBe(seen.events[0]!.name);
    expect(seen.events[1]!.data.idempotencyKey).toBe(
      `generation-job:${run.id}:resume:${before.pausedAt!.getTime()}`,
    );

    // The old token is dead; the resumed run gets its work back, twice if it asks twice.
    expect((await report(run, second)).status).toBe(401);
    const again = latestRun(run);
    for (let i = 0; i < 2; i += 1) {
      expect((await report(again, second)).body).toEqual({
        accepted: true,
        control: 'continue',
        snapshot: big,
      });
    }
    // Any other stage goes on without it, still over 80%.
    const third = name === 'a change' ? 'change_domain_logic' : 'writing_screens';
    expect((await report(again, third)).body).toEqual({ accepted: true, control: 'continue' });

    // The paused run's own supervision, arriving late, does not end the resumed one.
    expect(await settleLatest(run, 0)).toMatchObject({ status: 'running' });
    const ended = await settleLatest(run, 1);
    expect(ended.status).toBe('failed');
    expect((await stagesOf(run.id)).filter((s) => s === 'reading_idea')).toHaveLength(
      name === 'a change' ? 0 : 1,
    );
    expect(await codeOf(answer(run, 'finish_up'))).toBe('job_not_paused');
  });

  it('finish up is the answer to every later stage report, unless a stop was asked for', async () => {
    const run = await pausedRun();
    await answer(run, 'finish_up');
    const again = latestRun(run);
    expect((await report(again, second)).body).toEqual({
      accepted: true,
      control: 'finish_up',
      snapshot: '{"v":1}',
    });
    await stop(again);
    expect((await report(again, second)).body).toMatchObject({ control: 'stop' });
    expect(await settleLatest(run)).toMatchObject({
      status: 'stopped',
      checkInAnswer: 'finish_up',
    });
  });

  it('a pause that saved nothing hands nothing back', async () => {
    const run = await start();
    stubs.spend = spent(1);
    expect((await report(run, first, null)).body).toEqual({ accepted: true, control: 'pause' });
    await answer(run, 'keep_building');
    expect((await report(latestRun(run), first)).body).toEqual({
      accepted: true,
      control: 'continue',
    });
  });

  it.each([
    [
      'the gateway key is not readable',
      () => {
        vi.mocked(appGatewayTokenService.readForChange).mockResolvedValue(null);
      },
    ],
    [
      'the gateway key cannot be read at all',
      () => {
        vi.mocked(appGatewayTokenService.readForChange).mockRejectedValue(new Error('bad cipher'));
      },
    ],
    [
      'its own inputs are gone',
      async () => {
        await adminDb.onboardingChoice.deleteMany();
        await adminDb.generationManifest.deleteMany();
      },
    ],
    [
      'the app was taken down',
      async () => {
        await adminDb.buildRecord.updateMany({ data: { expiredAt: new Date() } });
      },
    ],
    [
      'the paused container still holds its place',
      () => {
        mode.boot = 'already_booting';
      },
    ],
    [
      'the fleet is full',
      () => {
        mode.boot = 'admission_deferred';
      },
    ],
    [
      'the boot throws',
      () => {
        mode.boot = 'throws';
      },
    ],
    [
      'its supervision cannot be enqueued',
      () => {
        mode.sendFails = true;
      },
    ],
  ] as const)('stays paused and can be answered again when %s', async (_n, breakIt) => {
    const run = await pausedRun();
    const before = await row(run.id);
    await breakIt();
    expect(await codeOf(answer(run, 'keep_building'))).toBe('check_in_unavailable');
    expect(await row(run.id)).toMatchObject({
      status: 'paused',
      checkInAnswer: null,
      pausedAt: before.pausedAt,
      startedAt: before.startedAt,
      resumeSnapshot: '{"v":1}',
    });
    expect(seen.events).toHaveLength(1);
    // Whatever was minted for the boot is revoked with it.
    const minted = seen.boots.slice(1).map((_, i) => `${WRITE_TOKEN}-${i + 1}`);
    expect(seen.revoked).toEqual(minted);
    if (mode.sendFails) {
      expect(seen.settled).toHaveLength(1);
      mode.sendFails = false;
      await answer(run, 'keep_building');
      expect(await row(run.id)).toMatchObject({ status: 'running' });
    }
  });
});

describe('two answers to one pause', () => {
  async function paused(): Promise<Run> {
    const run = await MODES['a change'].start();
    stubs.spend = spent(0.8);
    await report(run, 'change_entities_schema');
    return run;
  }

  it('the second is told the pause was answered, while the first still boots', async () => {
    const run = await paused();
    const { pausedAt } = await row(run.id);
    mode.boot = 'already_booting';
    vi.spyOn(fleetCeilingService, 'holderOf').mockResolvedValue(
      `generation-job:${run.id}:resume:${pausedAt!.getTime()}`,
    );
    expect(await codeOf(answer(run, 'finish_up'))).toBe('job_not_paused');
    expect(await row(run.id)).toMatchObject({ status: 'paused', checkInAnswer: null });
  });

  it('the one that lost the write tears its container down', async () => {
    const run = await paused();
    const boot = vi.mocked(hostedAgentContainerService.boot);
    const shipped = boot.getMockImplementation()!;
    boot.mockImplementationOnce(async (...args) => {
      const booted = await shipped(...args);
      await adminDb.generationJob.update({
        where: { id: run.id },
        data: { status: 'running', checkInAnswer: 'keep_building' },
      });
      return booted;
    });
    expect(await codeOf(answer(run, 'finish_up'))).toBe('job_not_paused');
    expect(seen.settled).toHaveLength(1);
    expect(seen.events).toHaveLength(1);
    expect(await row(run.id)).toMatchObject({ checkInAnswer: 'keep_building' });
  });
});

describe('what the 80% is measured on', () => {
  const start = MODES['a change'].start;

  it('counts everything the app spent, however little this change did, and only against its own key', async () => {
    const run = await start();
    // Its own run credit row says nothing was spent; the key says the app is at 85%.
    stubs.spend = spent(0.85);
    expect((await report(run, 'change_entities_schema')).body.control).toBe('pause');
  });

  it.each([
    ['its organisation holds a plan', null, spent(1)],
    ['its key has no ceiling', BUDGET, { ...spent(1), unlimitedQuota: true }],
  ])('never pauses when %s, and its check-in is unavailable', async (_n, budget, spend) => {
    stubs.budget = budget;
    stubs.spend = spend;
    const run = await start();
    for (const stage of ['change_entities_schema', 'change_screens', 'change_domain_logic']) {
      expect((await report(run, stage)).body.control).toBe('continue');
    }
    expect(await codeOf(answer(run, 'keep_building'))).toBe('check_in_unavailable');
    expect(await row(run.id)).toMatchObject({ status: 'running', checkInAnswer: null });
  });

  it('refuses an answer to a running job that is not paused yet', async () => {
    const run = await start();
    expect(await codeOf(answer(run, 'keep_building'))).toBe('job_not_paused');
  });

  it('an app with no key yet, or no build record, goes on', async () => {
    const run = await start();
    stubs.spend = spent(1);
    await adminDb.buildRecord.updateMany({ data: { gatewayKeyRef: null } });
    expect((await report(run, 'change_entities_schema')).body.control).toBe('continue');
    await adminDb.directRunCredit.deleteMany();
    await adminDb.buildRecord.deleteMany();
    expect((await report(run, 'change_screens')).body.control).toBe('continue');
  });

  it.each([
    [863, 'continue'],
    [864, 'pause'],
  ])('with the gateway silent, %i recorded credits of 1,080 answer %s', async (total, control) => {
    const run = await start();
    stubs.spend = null;
    const own = await credit(run.id);
    await adminDb.directRunCredit.update({ where: { id: own.id }, data: { creditsSpent: 3 } });
    await adminDb.directRunCredit.create({
      data: {
        workspaceId: own.workspaceId,
        buildRecordId: own.buildRecordId,
        hostingUseCase: own.hostingUseCase,
        segment: own.segment,
        gatewayKeyRef: own.gatewayKeyRef,
        runKind: 'first_build',
        generationJobId: 'earlier-run',
        creditsSpent: total - 3,
        isFinal: true,
        outcome: 'succeeded',
      },
    });
    expect((await report(run, 'change_entities_schema')).body.control).toBe(control);
  });

  it('a stop that lands while the spend is read wins over the pause', async () => {
    const run = await start();
    stubs.spend = spent(1);
    stubs.onSpendRead = () => stop(run);
    expect((await report(run, 'change_entities_schema')).body.control).toBe('stop');
    expect(await row(run.id)).toMatchObject({ status: 'running', pausedAt: null });
  });
});

describe('a change in flight', () => {
  const start = MODES['a change'].start;

  it('a paused change keeps the app; a stopped one gives it back with its change record stopped', async () => {
    const run = await start();
    stubs.spend = spent(1);
    await report(run, 'change_entities_schema');
    await expect(startChange(app)).rejects.toMatchObject({ code: 'change_already_running' });

    await answer(run, 'keep_building');
    await stop(run);
    await settleLatest(run);
    expect(await changeOf(run.id)).toMatchObject({ outcome: 'stopped', commitSha: null });
    stubs.spend = spent(0.1);
    await expect(startChange(app)).resolves.toBeTruthy();
  });

  it('a job asked to stop before its container booted ends stopped, not failed', async () => {
    const boot = vi.mocked(hostedAgentContainerService.boot);
    boot.mockImplementationOnce(async (request) => {
      await stop({ id: String(request.runId), token: '' });
      throw new Error('the fleet exploded');
    });
    await expect(startChange(app)).rejects.toThrow('the fleet exploded');
    const job = await adminDb.generationJob.findFirstOrThrow();
    expect(job).toMatchObject({ status: 'stopped', reason: GENERATION_JOB_REASONS.stopped });
    expect(await changeOf(job.id)).toMatchObject({ outcome: 'stopped' });
  });
});

describe('who may, and on what', () => {
  it('refuses a person who may not deploy, another project’s job and no job, writing nothing', async () => {
    const run = await MODES['a change'].start();
    const before = await row(run.id);
    const viewer = await createTestUser();
    await adminDb.workspaceMembership.create({
      data: { userId: viewer.id, workspaceId: app.workspaceId, workspaceRole: 'member' },
    });
    const cannot = { userId: viewer.id, workspaceId: app.workspaceId };
    const check = async (
      at: { generationJobId: string; projectId: string },
      scope: { userId: string; workspaceId: string },
      code: string,
    ) => {
      expect(await codeOf(generationJobService.requestStop(at, scope))).toBe(code);
      expect(
        await codeOf(generationJobService.answerCheckIn({ ...at, answer: 'finish_up' }, scope)),
      ).toBe(code);
    };
    await check(target(run), cannot, 'not_permitted');
    await check(target(run, 'another-project'), owner(), 'job_not_found');
    await check(target({ id: 'no-such-job', token: '' }), owner(), 'job_not_found');
    expect(await row(run.id)).toEqual(before);
  });
});
