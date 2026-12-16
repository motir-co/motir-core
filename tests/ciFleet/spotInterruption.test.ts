import { generateKeyPairSync } from 'node:crypto';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import {
  FLEET_CONTAINER_SIZE,
  createAwsOrchestrator,
  fakeOrchestrator,
  type ContainerHandle,
  type ContainerSpec,
  type ContainerStatus,
  type Ec2Api,
} from '@motir/orchestrator';
import { db } from '@/lib/db';
import {
  ciRunnerBootService,
  INITIAL_POLL_STATE,
  type SupervisionSession,
} from '@/lib/services/ciRunnerBootService';
import { ciRunnerProvisioningService } from '@/lib/services/ciRunnerProvisioningService';
import {
  MAX_SPOT_RERUNS,
  SPOT_RERUN_RETRY_GAP_MS,
  SPOT_RERUN_RETRY_WINDOW_MS,
  planSpotRerun,
  requestSpotRerun,
  retryPendingSpotReruns,
} from '@/lib/services/ciSpotRerunService';
import { ciRunnerProvisioningIntentRepository } from '@/lib/repositories/ciRunnerProvisioningIntentRepository';
import { ciSpotRerunPinRepository } from '@/lib/repositories/ciSpotRerunPinRepository';
import { CI_SPOT_SETTING_SCOPE } from '@/lib/repositories/platformCiSpotSettingRepository';
import { ActionsRunsError, actionsRunsClient } from '@/lib/github/actionsRuns';
import { MOTIR_RUNNER_LABEL } from '@/lib/ciFleet/config';
import { _resetProvisioningInstallationCache } from '@/lib/github/repoProvisioning';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { withSystemContext } from '@/lib/workspaces/context';
import type { NormalizedWorkflowJobEvent } from '@/lib/git/types';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  INSTALLATION_ID,
  MOTIR_ORG,
  PROVIDER_REPO_ID,
  REPO_NAME,
  seedSiblingWorkspaceRepo,
} from '../helpers/siblingWorkspaceRepo';

// A CI RUNNER EC2 RECLAIMED FOR SPOT (MOTIR-11728), against real Postgres: the
// supervisor settles it `spot_interrupted` (intent `completed`), never as a pass
// or a boot failure; the job the runner TOOK is re-run once, a second time with
// the re-run's intent booted on-demand, and never a third time; and a re-run
// GitHub refuses for a reason that may clear is retried on the reconcile pass.
//
// What is real: Postgres, the intake (`recordQueuedJob`, `recordJobProgress`),
// the whole boot service and its settle. What is faked: GitHub — the token and
// JIT endpoints at `fetch`, the re-run at `actionsRunsClient` — and the
// orchestrator (the shipped `fake` adapter, whose `describe` is made to report a
// reclaim).

const RUNNER_GROUP_ID = 5042;
const RUN_ID = '7901';
const JOB_NAME = 'build';
const FAST = { bootDeadlineMs: 60_000, jobTimeoutMs: 600_000, pollIntervalMs: 1 } as const;

let runnerSeq = 9_100;
let jobSeq = 44_900;
let rerunJob: MockInstance<typeof actionsRunsClient.rerunJob>;
let warn: ReturnType<typeof vi.spyOn>;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function seedTenant() {
  const fx = await seedSiblingWorkspaceRepo();
  await adminDb.project.update({
    where: { id: fx.linkProjectId },
    data: {
      runnerGroupId: RUNNER_GROUP_ID,
      runnerGroupName: `motir-project-${fx.linkProjectId}`,
      runnerGroupSyncedAt: new Date(),
    },
  });
  return fx;
}

async function spotSetting(enabled: boolean): Promise<void> {
  await adminDb.platformCiSpotSetting.upsert({
    where: { scope: CI_SPOT_SETTING_SCOPE },
    create: {
      scope: CI_SPOT_SETTING_SCOPE,
      enabled,
      instanceTypes: ['m6i.large'],
      lastReason: 'test',
    },
    update: { enabled, instanceTypes: ['m6i.large'] },
  });
}

/** A `workflow_job.queued` delivery of the job, at `runAttempt`, through the intake. */
async function queue(runAttempt: number, name: string | null = JOB_NAME) {
  jobSeq += 1;
  const event: NormalizedWorkflowJobEvent = {
    providerRepoId: PROVIDER_REPO_ID,
    runId: RUN_ID,
    runAttempt,
    jobId: String(jobSeq),
    jobName: name,
    workflowName: 'CI',
    repoOwner: MOTIR_ORG,
    repoName: REPO_NAME,
    requestedLabels: [MOTIR_RUNNER_LABEL],
    queuedAt: new Date(Date.now() - 5_000),
  };
  const outcome = await ciRunnerProvisioningService.recordQueuedJob(event, INSTALLATION_ID);
  if (outcome.outcome !== 'recorded') throw new Error(`queue: ${outcome.outcome}`);
  return { intentId: outcome.intentId, job: event };
}

/** Boot an intent to a running container and hand back its session. */
async function boot(intentId: string): Promise<SupervisionSession> {
  fakeOrchestrator.setBootBehaviour('start');
  const result = await ciRunnerBootService.bootIntent(intentId, FAST);
  if (result.phase !== 'supervising') {
    throw new Error(`boot: ${JSON.stringify(result.outcome)}`);
  }
  return result.session;
}

/** GitHub reports the session's runner IN PROGRESS on `job`. */
async function takes(session: SupervisionSession, job: NormalizedWorkflowJobEvent) {
  await ciRunnerProvisioningService.recordJobProgress({
    action: 'in_progress',
    runId: job.runId,
    runAttempt: job.runAttempt,
    jobId: job.jobId,
    jobName: job.jobName,
    runnerId: session.githubRunnerId,
    repoOwner: job.repoOwner,
    repoName: job.repoName,
    requestedLabels: job.requestedLabels,
    completedAt: null,
    conclusion: null,
  });
}

/** GitHub reports `job` COMPLETED with `conclusion` on the session's runner. */
async function completes(
  session: SupervisionSession,
  job: NormalizedWorkflowJobEvent,
  conclusion: string | null,
) {
  await ciRunnerProvisioningService.recordJobProgress({
    action: 'completed',
    runId: job.runId,
    runAttempt: job.runAttempt,
    jobId: job.jobId,
    jobName: job.jobName,
    runnerId: session.githubRunnerId,
    repoOwner: job.repoOwner,
    repoName: job.repoName,
    requestedLabels: job.requestedLabels,
    completedAt: new Date(),
    conclusion,
  });
}

/** The provider's next `describe` reports the container ended — reclaimed or not. */
function containerEnds(opts: { reclaimed: boolean; started: boolean }) {
  vi.spyOn(fakeOrchestrator, 'describe').mockImplementation(
    async (handle: ContainerHandle): Promise<ContainerStatus> => ({
      handleId: handle.id,
      exists: false,
      state: 'destroyed',
      terminal: true,
      createdAt: handle.createdAt,
      startedAt: opts.started ? new Date(Date.now() - 1_000) : null,
      stoppedAt: null,
      exitCode: null,
      ...(opts.reclaimed ? { reclaimed: true } : {}),
    }),
  );
}

/** One poll to the terminal verdict, then the settle. */
async function superviseToEnd(session: SupervisionSession) {
  const verdict = await ciRunnerBootService.pollOnce(session, INITIAL_POLL_STATE, FAST);
  if (!verdict.done) throw new Error('expected a terminal verdict');
  const outcome = await ciRunnerBootService.settleSupervision(session, verdict, FAST);
  return { verdict, outcome };
}

const read = (id: string) =>
  adminDb.ciRunnerProvisioningIntent.findUniqueOrThrow({ where: { id } });

/** Every warn line, as one string — what a log reader would see. */
function logged(): string {
  return JSON.stringify(warn.mock.calls);
}

beforeEach(async () => {
  await truncateAuthTables();
  await adminDb.platformCiSpotSetting.deleteMany();
  fakeOrchestrator.reset();
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  vi.stubEnv('GITHUB_FALLBACK_ORG', MOTIR_ORG);
  vi.stubEnv('GITHUB_STUDIO_APP_ID', '4242');
  vi.stubEnv('GITHUB_STUDIO_APP_PRIVATE_KEY', privateKey);
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  _resetInstallationTokenCache();
  _resetProvisioningInstallationCache();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string): Promise<Response> => {
      const href = String(url);
      if (href.endsWith(`/orgs/${MOTIR_ORG}/installation`)) {
        return json(200, { id: Number(INSTALLATION_ID) });
      }
      if (href.includes('/access_tokens')) {
        return json(200, {
          token: 'ghs_provisioning',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      if (href.includes('generate-jitconfig')) {
        runnerSeq += 1;
        return json(201, {
          runner: { id: runnerSeq, name: `motir-runner-${runnerSeq}`, status: 'offline' },
          encoded_jit_config: 'ZW5jb2RlZC1qaXQ=',
        });
      }
      // The re-run (MOTIR-12266) reaches here only where a test restores the
      // real client; GitHub answers an accepted re-run 201.
      if (href.endsWith('/rerun')) return new Response(null, { status: 201 });
      return new Response(null, { status: 204 });
    }),
  );
  // The latest-attempt resolution (MOTIR-12788) answers the taken job itself —
  // the run has ended and no later attempt exists — unless a test says otherwise.
  vi.spyOn(actionsRunsClient, 'resolveRerunJob').mockImplementation(async (_ref, job) => ({
    kind: 'rerun',
    jobId: job.jobId,
    runAttempt: job.runAttempt,
  }));
  rerunJob = vi.spyOn(actionsRunsClient, 'rerunJob').mockResolvedValue(true);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await adminDb.platformCiSpotSetting.deleteMany();
});

afterAll(async () => {
  await truncateAuthTables();
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a reclaimed runner settles spot_interrupted — never a pass or a boot failure', () => {
  it('seen starting, with a taken job: spot_interrupted, completed, and the job is re-run once', async () => {
    await seedTenant();
    const { intentId, job } = await queue(1);
    const session = await boot(intentId);
    await takes(session, job);
    containerEnds({ reclaimed: true, started: true });

    const { verdict, outcome } = await superviseToEnd(session);

    expect(verdict).toMatchObject({ done: true, reason: 'spot_interrupted' });
    expect(outcome).toMatchObject({ outcome: 'settled', reason: 'spot_interrupted' });
    const row = await read(intentId);
    expect(row).toMatchObject({
      status: 'completed',
      teardownReason: 'spot_interrupted',
      takenRunId: RUN_ID,
      takenRunAttempt: 1,
      takenJobId: job.jobId,
      takenJobName: JOB_NAME,
      takenJobSpotInterruptions: 1,
      rerunState: 'requested',
    });
    expect(rerunJob).toHaveBeenCalledTimes(1);
    expect(rerunJob).toHaveBeenCalledWith(
      { owner: MOTIR_ORG, repo: REPO_NAME, target: undefined },
      job.jobId,
      RUN_ID,
    );
  });

  it('never seen starting, with no taken job: spot_interrupted, completed, and no re-run', async () => {
    await seedTenant();
    const { intentId } = await queue(1);
    const session = await boot(intentId);
    containerEnds({ reclaimed: true, started: false });

    const { verdict } = await superviseToEnd(session);

    expect(verdict).toMatchObject({ done: true, reason: 'spot_interrupted' });
    const row = await read(intentId);
    expect(row).toMatchObject({
      status: 'completed',
      teardownReason: 'spot_interrupted',
      takenJobId: null,
      takenJobSpotInterruptions: null,
      rerunState: null,
    });
    expect(rerunJob).not.toHaveBeenCalled();
  });

  it('a terminal status without reclaimed still settles job_completed / provision_failed', async () => {
    await seedTenant();
    const started = await queue(1);
    const neverStarted = await queue(1);
    const s1 = await boot(started.intentId);
    const s2 = await boot(neverStarted.intentId);
    await takes(s1, started.job);

    containerEnds({ reclaimed: false, started: true });
    expect((await superviseToEnd(s1)).verdict).toMatchObject({ reason: 'job_completed' });
    vi.mocked(fakeOrchestrator.describe).mockRestore();
    containerEnds({ reclaimed: false, started: false });
    expect((await superviseToEnd(s2)).verdict).toMatchObject({ reason: 'provision_failed' });

    expect(await read(started.intentId)).toMatchObject({
      status: 'completed',
      teardownReason: 'job_completed',
      rerunState: null,
    });
    expect(await read(neverStarted.intentId)).toMatchObject({
      status: 'failed',
      teardownReason: 'provision_failed',
    });
    expect(rerunJob).not.toHaveBeenCalled();
  });
});

describe('one settle, one re-run', () => {
  it('a replayed settle step requests nothing further', async () => {
    await seedTenant();
    const { intentId, job } = await queue(1);
    const session = await boot(intentId);
    await takes(session, job);
    containerEnds({ reclaimed: true, started: true });

    const verdict = await ciRunnerBootService.pollOnce(session, INITIAL_POLL_STATE, FAST);
    if (!verdict.done) throw new Error('expected a terminal verdict');
    await ciRunnerBootService.settleSupervision(session, verdict, FAST);
    await ciRunnerBootService.settleSupervision(session, verdict, FAST);

    expect(rerunJob).toHaveBeenCalledTimes(1);
    expect((await read(intentId)).rerunState).toBe('requested');
  });

  it('an intent an org stop settled first gets no re-run', async () => {
    await seedTenant();
    const { intentId, job } = await queue(1);
    const session = await boot(intentId);
    await takes(session, job);
    await withSystemContext((tx) =>
      ciRunnerProvisioningIntentRepository.settle(
        intentId,
        {
          status: 'failed',
          teardownReason: 'gate_revoked',
          settledAt: new Date(),
          failureDetail: 'admin_stop',
        },
        tx,
      ),
    );
    containerEnds({ reclaimed: true, started: true });

    await superviseToEnd(session);

    expect(rerunJob).not.toHaveBeenCalled();
    expect(await read(intentId)).toMatchObject({
      teardownReason: 'gate_revoked',
      rerunState: null,
      takenJobSpotInterruptions: null,
    });
  });
});

describe('the count crosses the re-run, then forces on-demand, then stops', () => {
  it('count 1 → re-run; count 2 → re-run booted on-demand; a third reclaim → no re-run, warned', async () => {
    await seedTenant();
    await spotSetting(true);

    // Attempt 1: booted Spot, reclaimed mid-job.
    const first = await queue(1);
    const s1 = await boot(first.intentId);
    expect(fakeOrchestrator.specs.at(-1)?.capacity).toBe('spot');
    await takes(s1, first.job);
    containerEnds({ reclaimed: true, started: true });
    await superviseToEnd(s1);
    vi.mocked(fakeOrchestrator.describe).mockRestore();
    expect(rerunJob).toHaveBeenCalledTimes(1);

    // Attempt 2: the re-run's queued delivery carries count 1 — still Spot.
    const second = await queue(2);
    expect((await read(second.intentId)).spotInterruptionCount).toBe(1);
    const s2 = await boot(second.intentId);
    expect(fakeOrchestrator.specs.at(-1)?.capacity).toBe('spot');
    await takes(s2, second.job);
    containerEnds({ reclaimed: true, started: true });
    await superviseToEnd(s2);
    vi.mocked(fakeOrchestrator.describe).mockRestore();
    expect(await read(second.intentId)).toMatchObject({
      takenJobSpotInterruptions: 2,
      rerunState: 'requested',
    });
    expect(rerunJob).toHaveBeenCalledTimes(2);
    expect(rerunJob).toHaveBeenLastCalledWith(expect.anything(), second.job.jobId, RUN_ID);

    // Attempt 3: count 2 — booted on-demand although the Spot setting is on.
    const third = await queue(3);
    expect((await read(third.intentId)).spotInterruptionCount).toBe(2);
    const s3 = await boot(third.intentId);
    expect(fakeOrchestrator.specs.at(-1)).not.toHaveProperty('capacity');
    expect((await read(third.intentId)).capacity).toBe('on_demand');

    // A third interruption of the same job (a Spot runner took it): recorded, not re-run.
    await takes(s3, third.job);
    containerEnds({ reclaimed: true, started: true });
    await superviseToEnd(s3);

    expect(rerunJob).toHaveBeenCalledTimes(MAX_SPOT_RERUNS);
    expect(await read(third.intentId)).toMatchObject({
      teardownReason: 'spot_interrupted',
      takenJobSpotInterruptions: 3,
      rerunState: 'capped',
    });
    expect(logged()).toContain('a third time');
    expect(logged()).toContain(third.job.jobId);
    expect(logged()).toContain(JOB_NAME);
  });

  it('a later attempt of a job whose re-run was never asked carries nothing', async () => {
    await seedTenant();
    const first = await queue(1);
    const s1 = await boot(first.intentId);
    containerEnds({ reclaimed: true, started: true }); // took no job
    await superviseToEnd(s1);

    const second = await queue(2);
    expect((await read(second.intentId)).spotInterruptionCount).toBe(0);
  });
});

// A CROSS-REPOSITORY TAKE (MOTIR-12266). Fleet runners are org-level, so the
// runner an intent was booted for in repository A may take a queued job of
// repository B. A Spot reclaim then re-runs job B IN B — the re-run's URL, the
// count carried to B's next attempt and the on-demand pin all name B. Here the
// re-run goes through the REAL `actionsRunsClient` to the stubbed `fetch`, so
// the assertion is on the URL GitHub would have been sent.
describe('a runner booted for one repository that took another’s job', () => {
  const B_REPO = 'sibling-api';
  const B_PROVIDER_REPO_ID = '99903';
  const B_RUN_ID = '8802';
  const B_JOB_NAME = 'Coverage (group c)';

  /** Connect repository B beside A — same installation, same org, same project. */
  async function seedRepoB(fx: Awaited<ReturnType<typeof seedTenant>>) {
    const a = await adminDb.githubRepo.findUniqueOrThrow({ where: { id: fx.githubRepoId } });
    const b = await adminDb.githubRepo.create({
      data: {
        installationId: a.installationId,
        workspaceId: a.workspaceId,
        organizationId: a.organizationId,
        repoId: B_PROVIDER_REPO_ID,
        owner: MOTIR_ORG,
        name: B_REPO,
        defaultBranch: 'main',
      },
    });
    const link = await adminDb.projectRepo.findUniqueOrThrow({ where: { id: fx.projectRepoId } });
    await adminDb.projectRepo.create({
      data: {
        workspaceId: link.workspaceId,
        projectId: link.projectId,
        role: 'api',
        name: B_REPO,
        seedSource: link.seedSource,
        position: 'a1',
        githubRepoId: b.id,
      },
    });
  }

  /** A `workflow_job.queued` delivery of B's job, at `runAttempt`. */
  async function queueB(runAttempt: number) {
    jobSeq += 1;
    const event: NormalizedWorkflowJobEvent = {
      providerRepoId: B_PROVIDER_REPO_ID,
      runId: B_RUN_ID,
      runAttempt,
      jobId: String(jobSeq),
      jobName: B_JOB_NAME,
      workflowName: 'CI',
      repoOwner: MOTIR_ORG,
      repoName: B_REPO,
      requestedLabels: [MOTIR_RUNNER_LABEL],
      queuedAt: new Date(Date.now() - 5_000),
    };
    const outcome = await ciRunnerProvisioningService.recordQueuedJob(event, INSTALLATION_ID);
    if (outcome.outcome !== 'recorded') throw new Error(`queueB: ${outcome.outcome}`);
    return { intentId: outcome.intentId, job: event };
  }

  /** Every re-run POST the real client sent, by URL. */
  function rerunUrls(): string[] {
    return vi
      .mocked(fetch)
      .mock.calls.map(([url]) => String(url))
      .filter((href) => href.endsWith('/rerun'));
  }

  /** A's runner takes B's job, and Spot reclaims it mid-job. */
  async function aTakesBAndIsReclaimed(bJob: NormalizedWorkflowJobEvent) {
    const a = await queue(1);
    const session = await boot(a.intentId);
    await takes(session, bJob);
    containerEnds({ reclaimed: true, started: true });
    await superviseToEnd(session);
    vi.mocked(fakeOrchestrator.describe).mockRestore();
    return a;
  }

  it('records the taken job’s repository and re-runs job B in repository B', async () => {
    const fx = await seedTenant();
    await seedRepoB(fx);
    rerunJob.mockRestore();

    const b = await queueB(1);
    const a = await aTakesBAndIsReclaimed(b.job);

    expect(await read(a.intentId)).toMatchObject({
      repoName: REPO_NAME,
      takenRepoOwner: MOTIR_ORG,
      takenRepoName: B_REPO,
      takenRunId: B_RUN_ID,
      takenJobId: b.job.jobId,
      teardownReason: 'spot_interrupted',
      takenJobSpotInterruptions: 1,
      rerunState: 'requested',
    });
    expect(rerunUrls()).toEqual([
      `https://api.github.com/repos/${MOTIR_ORG}/${B_REPO}/actions/jobs/${b.job.jobId}/rerun`,
    ]);
    expect(logged()).toContain(`${MOTIR_ORG}/${B_REPO}`);
  });

  it('carries the count to B’s next attempt and pins B’s second re-run to on-demand', async () => {
    const fx = await seedTenant();
    await seedRepoB(fx);
    await spotSetting(true);

    // Attempt 1 of B's job, taken by A's runner and reclaimed.
    const b1 = await queueB(1);
    await aTakesBAndIsReclaimed(b1.job);
    expect(rerunJob).toHaveBeenLastCalledWith(
      expect.objectContaining({ owner: MOTIR_ORG, repo: B_REPO }),
      b1.job.jobId,
      B_RUN_ID,
    );

    // Attempt 2's queued delivery — from B — carries the count A's row holds.
    const b2 = await queueB(2);
    expect((await read(b2.intentId)).spotInterruptionCount).toBe(1);

    // A runner booted for A takes attempt 2 and is reclaimed too: the second
    // re-run is counted 2 and pinned on B's job.
    const a2 = await aTakesBAndIsReclaimed(b2.job);
    expect(await read(a2.intentId)).toMatchObject({
      takenRepoName: B_REPO,
      takenJobSpotInterruptions: 2,
      rerunState: 'requested',
    });
    expect(rerunJob).toHaveBeenLastCalledWith(
      expect.objectContaining({ owner: MOTIR_ORG, repo: B_REPO }),
      b2.job.jobId,
      B_RUN_ID,
    );
    const pin = await adminDb.ciSpotRerunPin.findFirstOrThrow({
      where: { sourceIntentId: a2.intentId },
    });
    expect(pin).toMatchObject({ repoName: B_REPO, runId: B_RUN_ID, jobName: B_JOB_NAME });

    // Attempt 3 from B boots on-demand, and B's in-progress delivery closes the pin.
    const b3 = await queueB(3);
    expect((await read(b3.intentId)).spotInterruptionCount).toBe(2);
    const s3 = await boot(b3.intentId);
    expect((await read(b3.intentId)).capacity).toBe('on_demand');
    await takes(s3, b3.job);
    expect(
      (await adminDb.ciSpotRerunPin.findUniqueOrThrow({ where: { id: pin.id } })).closedAt,
    ).not.toBeNull();
  });

  it('a row written before the taken repository existed is re-run in its own repository', async () => {
    await seedTenant();
    const a = await queue(1);
    await adminDb.ciRunnerProvisioningIntent.update({
      where: { id: a.intentId },
      data: {
        takenRunId: RUN_ID,
        takenRunAttempt: 1,
        takenJobId: a.job.jobId,
        takenJobName: JOB_NAME,
      },
    });
    const row = await read(a.intentId);
    expect(row.takenRepoName).toBeNull();
    expect(await requestSpotRerun(row)).toBe('requested');
    expect(rerunJob).toHaveBeenCalledWith(
      expect.objectContaining({ owner: MOTIR_ORG, repo: REPO_NAME }),
      a.job.jobId,
      RUN_ID,
    );
  });
});

describe('a re-run GitHub refuses', () => {
  async function reclaimedWith(
    answer: Awaited<ReturnType<typeof actionsRunsClient.rerunJob>> | Error,
  ) {
    await seedTenant();
    if (answer instanceof Error) rerunJob.mockRejectedValueOnce(answer);
    else rerunJob.mockResolvedValueOnce(answer);
    const { intentId, job } = await queue(1);
    const session = await boot(intentId);
    await takes(session, job);
    containerEnds({ reclaimed: true, started: true });
    await superviseToEnd(session);
    return read(intentId);
  }

  it('a refusal that may clear stays pending; the reconcile pass retries it after the gap and records requested', async () => {
    const row = await reclaimedWith({ refused: true, status: 409, mayClear: true });
    expect(row.rerunState).toBe('pending');
    const settledAt = row.settledAt!;

    const tooSoon = await retryPendingSpotReruns(new Date(settledAt.getTime() + 60_000));
    expect(tooSoon).toEqual({
      requested: 0,
      refused: 0,
      superseded: 0,
      expired: 0,
      pending: 0,
    });
    expect(rerunJob).toHaveBeenCalledTimes(1);

    rerunJob.mockResolvedValueOnce({ refused: true, status: 403, mayClear: true });
    const later = new Date(settledAt.getTime() + SPOT_RERUN_RETRY_GAP_MS + 1_000);
    expect(await retryPendingSpotReruns(later)).toMatchObject({ pending: 1 });
    expect((await read(row.id)).rerunAttemptedAt).toEqual(later);

    const accepted = await retryPendingSpotReruns(
      new Date(later.getTime() + SPOT_RERUN_RETRY_GAP_MS + 1_000),
    );
    expect(accepted).toMatchObject({ requested: 1 });
    expect(rerunJob).toHaveBeenCalledTimes(3);
    expect((await read(row.id)).rerunState).toBe('requested');
  });

  it('gives up as expired 24 hours after the interruption, without asking', async () => {
    const row = await reclaimedWith({ refused: true, status: 409, mayClear: true });

    const outcome = await retryPendingSpotReruns(
      new Date(row.settledAt!.getTime() + SPOT_RERUN_RETRY_WINDOW_MS),
    );

    expect(outcome).toMatchObject({ expired: 1 });
    expect(rerunJob).toHaveBeenCalledTimes(1);
    expect((await read(row.id)).rerunState).toBe('expired');
  });

  it.each([403, 404, 422] as const)(
    'a %s refused for good is recorded refused and never retried',
    async (status) => {
      const row = await reclaimedWith({ refused: true, status, mayClear: false });

      expect(row.rerunState).toBe('refused');
      await retryPendingSpotReruns(new Date(row.settledAt!.getTime() + 3_600_000));
      expect(rerunJob).toHaveBeenCalledTimes(1);
      expect(logged()).toContain(String(status));
    },
  );

  it('a call that fails leaves it pending, throws nowhere, and logs no GitHub body', async () => {
    const MARKER = 'GITHUB-BODY-MARKER';
    const row = await reclaimedWith(new ActionsRunsError(502, MARKER));

    expect(row).toMatchObject({ status: 'completed', rerunState: 'pending' });
    expect(logged()).toContain('502');
    expect(logged()).not.toContain(MARKER);
    expect(JSON.stringify(row)).not.toContain(MARKER);

    rerunJob.mockRejectedValueOnce(new Error(MARKER));
    const retried = await retryPendingSpotReruns(
      new Date(row.settledAt!.getTime() + SPOT_RERUN_RETRY_GAP_MS + 1_000),
    );
    expect(retried).toMatchObject({ pending: 1 });
    expect(logged()).not.toContain(MARKER);
  });

  it('two passes that listed the same re-run cannot both claim it', async () => {
    const row = await reclaimedWith({ refused: true, status: 409, mayClear: true });
    const at = new Date();

    const claims = await withSystemContext(async (tx) => [
      await ciRunnerProvisioningIntentRepository.claimRerunAttempt(
        row.id,
        row.rerunAttemptedAt,
        at,
        tx,
      ),
      await ciRunnerProvisioningIntentRepository.claimRerunAttempt(
        row.id,
        row.rerunAttemptedAt,
        at,
        tx,
      ),
    ]);

    expect(claims).toEqual([true, false]);
  });
});

describe('the retry pass throws nowhere', () => {
  it('a list that fails answers nothing done', async () => {
    vi.spyOn(ciRunnerProvisioningIntentRepository, 'listPendingReruns').mockRejectedValueOnce(
      new Error('db down'),
    );

    expect(await retryPendingSpotReruns(new Date())).toEqual({
      requested: 0,
      refused: 0,
      superseded: 0,
      expired: 0,
      pending: 0,
    });
  });

  it('a listed row with no settle instant is aged from now, and a lost claim asks nothing', async () => {
    const row = { id: 'gone', settledAt: null, rerunAttemptedAt: null } as never;
    vi.spyOn(ciRunnerProvisioningIntentRepository, 'listPendingReruns').mockResolvedValueOnce([
      row,
    ]);

    expect(await retryPendingSpotReruns(new Date())).toMatchObject({ expired: 0, pending: 0 });
    expect(rerunJob).not.toHaveBeenCalled();
  });

  it('a claim that fails, or is lost, skips the re-run without asking', async () => {
    await seedTenant();
    rerunJob.mockResolvedValueOnce({ refused: true, status: 409, mayClear: true });
    const { intentId, job } = await queue(1);
    const session = await boot(intentId);
    await takes(session, job);
    containerEnds({ reclaimed: true, started: true });
    await superviseToEnd(session);
    const later = new Date(Date.now() + SPOT_RERUN_RETRY_GAP_MS * 2);

    const claim = vi.spyOn(ciRunnerProvisioningIntentRepository, 'claimRerunAttempt');
    claim.mockRejectedValueOnce('db down');
    expect(await retryPendingSpotReruns(later)).toMatchObject({ requested: 0, pending: 0 });
    claim.mockResolvedValueOnce(false);
    expect(await retryPendingSpotReruns(later)).toMatchObject({ requested: 0, pending: 0 });

    expect(rerunJob).toHaveBeenCalledTimes(1);
  });

  it('an outcome that cannot be recorded is logged; an expiry another pass already wrote is not counted', async () => {
    await seedTenant();
    rerunJob.mockResolvedValueOnce({ refused: true, status: 409, mayClear: true });
    const { intentId, job } = await queue(1);
    const session = await boot(intentId);
    await takes(session, job);
    containerEnds({ reclaimed: true, started: true });
    await superviseToEnd(session);
    const row = await read(intentId);
    const record = vi.spyOn(ciRunnerProvisioningIntentRepository, 'recordRerunOutcome');

    record.mockResolvedValueOnce(false);
    expect(
      await retryPendingSpotReruns(new Date(row.settledAt!.getTime() + SPOT_RERUN_RETRY_WINDOW_MS)),
    ).toMatchObject({ expired: 0 });

    record.mockRejectedValueOnce(new Error('db down'));
    expect(
      await retryPendingSpotReruns(
        new Date(row.settledAt!.getTime() + SPOT_RERUN_RETRY_GAP_MS * 2),
      ),
    ).toMatchObject({ requested: 1 });
    expect((await read(intentId)).rerunState).toBe('pending');
  });
});

describe('what the plan reads', () => {
  it.each(['success', 'skipped'])(
    'a taken job GitHub already reported %s is not re-run',
    async (conclusion) => {
      await seedTenant();
      const { intentId, job } = await queue(1);
      const session = await boot(intentId);
      await takes(session, job);
      await completes(session, job, conclusion);
      containerEnds({ reclaimed: true, started: true });

      await superviseToEnd(session);

      expect(rerunJob).not.toHaveBeenCalled();
      expect(await read(intentId)).toMatchObject({
        teardownReason: 'spot_interrupted',
        rerunState: null,
      });
      expect(logged()).toContain('already passed');
    },
  );

  // The usual order of a reclaim: the runner gets its shutdown signal, GitHub
  // fails the job and its `completed` delivery lands BEFORE the supervisor's
  // next poll sees the instance gone. The job is still re-run, once.
  it.each(['failure', 'cancelled', null])(
    'a taken job GitHub reported completed as %s before the settle is still re-run once',
    async (conclusion) => {
      await seedTenant();
      const { intentId, job } = await queue(1);
      const session = await boot(intentId);
      await takes(session, job);
      await completes(session, job, conclusion);
      containerEnds({ reclaimed: true, started: true });

      await superviseToEnd(session);

      expect(rerunJob).toHaveBeenCalledTimes(1);
      expect(rerunJob.mock.calls[0]![1]).toBe(job.jobId);
      expect(await read(intentId)).toMatchObject({
        teardownReason: 'spot_interrupted',
        takenJobSpotInterruptions: 1,
        rerunState: 'requested',
      });
    },
  );

  it('a job with no name is re-run with count 1, and its missing name is logged', async () => {
    await seedTenant();
    const { intentId, job } = await queue(1, null);
    const session = await boot(intentId);
    await takes(session, job);

    const plan = await withSystemContext((tx) => planSpotRerun(intentId, new Date(), tx));

    expect(plan).toMatchObject({ takenJobSpotInterruptions: 1, rerunState: 'pending' });
    expect(logged()).toContain('no name');
  });

  it('an unknown intent plans nothing', async () => {
    expect(
      await withSystemContext((tx) => planSpotRerun('missing', new Date(), tx)),
    ).toBeUndefined();
  });
});

describe('the re-run asks through the runner’s installation', () => {
  it('a job of another org is re-run through the installation its delivery arrived on', async () => {
    const answer = await requestSpotRerun({
      id: 'not-stored',
      repoOwner: 'acme',
      repoName: 'web',
      installationId: '313',
      takenRepoOwner: null,
      takenRepoName: null,
      takenRunId: '1',
      takenRunAttempt: 1,
      takenJobId: '2',
      takenJobName: 'test',
      takenJobSpotInterruptions: 1,
      runnerName: null,
    });

    expect(answer).toBe('requested');
    expect(rerunJob).toHaveBeenCalledWith(
      {
        owner: 'acme',
        repo: 'web',
        target: { org: 'acme', installationId: '313', role: 'provisioning' },
      },
      '2',
      '1',
    );
  });

  it('an intent with no taken job asks nothing', async () => {
    const answer = await requestSpotRerun({
      id: 'x',
      repoOwner: 'acme',
      repoName: 'web',
      installationId: '313',
      takenRepoOwner: null,
      takenRepoName: null,
      takenRunId: null,
      takenRunAttempt: null,
      takenJobId: null,
      takenJobName: null,
      takenJobSpotInterruptions: null,
      runnerName: null,
    });

    expect(answer).toBe('refused');
    expect(rerunJob).not.toHaveBeenCalled();
  });
});

// MOTIR-12751: the same settle, driven by the REAL AWS adapter's `describe` over
// the in-memory EC2, for the reclaim the adapter used to miss — EC2 issued the
// Spot interruption notice, and the VM powered itself off before EC2 terminated
// it, so the instance's state reason reads `Client.InstanceInitiatedShutdown`.
// On 2026-12-09 that was 16 of 26 reclaims, each settled `job_completed` and
// never re-run.
describe('a reclaimed Spot runner whose VM powered itself off first', () => {
  const ec2FakePath = '../../packages/orchestrator/test/contract/awsEc2Fake';
  type Ec2Fake = Ec2Api & {
    seedShardNetwork(tag: string, zones?: readonly string[]): unknown;
    noticeSpotInterruption(instanceId: string): void;
    powerOff(instanceId: string): void;
    instances: Map<string, { stateReasonCode?: string }>;
  };
  const SHARD = 'ci-spot-self-power-off';
  const RUNNER_SPEC: ContainerSpec = {
    orgId: 'org-spot',
    workspaceId: 'ws-spot',
    projectId: 'proj-spot',
    repoFullName: `${MOTIR_ORG}/${REPO_NAME}`,
    workload: 'ci_runner',
    workflowJobId: 61_001,
    image: 'unused-on-aws',
    size: FLEET_CONTAINER_SIZE,
    env: {
      ACTIONS_RUNNER_INPUT_JITCONFIG: 'jit',
      MOTIR_RUNNER_LABEL: 'motir-spot',
      MOTIR_INTENT_ID: 'intent-spot',
      MOTIR_WORKFLOW_JOB_ID: '61001',
    },
    timeoutSeconds: 3600,
    region: 'us-east-1',
    capacity: 'spot',
  };
  let ec2: Ec2Fake;

  beforeAll(async () => {
    const { AwsEc2Fake } = (await import(/* @vite-ignore */ ec2FakePath)) as {
      AwsEc2Fake: new () => Ec2Fake;
    };
    ec2 = new AwsEc2Fake();
    ec2.seedShardNetwork(SHARD, ['us-east-1a']);
  });

  /**
   * The boot's container ends as an EC2 instance does: a Spot runner on the AWS
   * adapter, ended `how`, and the supervisor's describe answered by that
   * adapter — what a CI pool account's composition root wires.
   */
  async function containerEndsOnAws(how: 'reclaimed_after_self_power_off' | 'job_finished') {
    const aws = createAwsOrchestrator({
      ec2,
      region: 'us-east-1',
      shardTag: SHARD,
      amiId: 'ami-0123456789abcdef0',
      spotInstanceTypes: ['m6i.large'],
    });
    const instance = await aws.provision(RUNNER_SPEC);
    expect(instance.capacity).toBe('spot');
    if (how === 'reclaimed_after_self_power_off') ec2.noticeSpotInterruption(instance.id);
    ec2.powerOff(instance.id);
    expect(ec2.instances.get(instance.id)?.stateReasonCode).toBe(
      'Client.InstanceInitiatedShutdown',
    );
    vi.spyOn(fakeOrchestrator, 'describe').mockImplementation(
      async (handle: ContainerHandle): Promise<ContainerStatus> => ({
        ...(await aws.describe(instance)),
        handleId: handle.id,
        startedAt: new Date(Date.now() - 1_000),
      }),
    );
  }

  it('settles spot_interrupted and re-runs the job it took, once on Spot', async () => {
    await seedTenant();
    await spotSetting(true);
    const { intentId, job } = await queue(1);
    const session = await boot(intentId);
    await takes(session, job);
    await containerEndsOnAws('reclaimed_after_self_power_off');

    const { verdict, outcome } = await superviseToEnd(session);

    expect(verdict).toMatchObject({ done: true, reason: 'spot_interrupted' });
    expect(outcome).toMatchObject({ outcome: 'settled', reason: 'spot_interrupted' });
    expect(await read(intentId)).toMatchObject({
      status: 'completed',
      teardownReason: 'spot_interrupted',
      takenJobSpotInterruptions: 1,
      rerunState: 'requested',
    });
    expect(rerunJob).toHaveBeenCalledTimes(1);
    expect(rerunJob).toHaveBeenCalledWith(
      { owner: MOTIR_ORG, repo: REPO_NAME, target: undefined },
      job.jobId,
      RUN_ID,
    );

    // The re-run's attempt is still Spot; interrupted the same way again, its
    // re-run boots on-demand (MOTIR-11732).
    vi.mocked(fakeOrchestrator.describe).mockRestore();
    const second = await queue(2);
    const s2 = await boot(second.intentId);
    expect(fakeOrchestrator.specs.at(-1)?.capacity).toBe('spot');
    await takes(s2, second.job);
    await containerEndsOnAws('reclaimed_after_self_power_off');
    await superviseToEnd(s2);
    vi.mocked(fakeOrchestrator.describe).mockRestore();
    expect(rerunJob).toHaveBeenCalledTimes(2);

    const third = await queue(3);
    await boot(third.intentId);
    expect(fakeOrchestrator.specs.at(-1)).not.toHaveProperty('capacity');
    expect((await read(third.intentId)).capacity).toBe('on_demand');
  });

  it('a Spot runner whose job finished and that powered off normally settles job_completed, with no re-run', async () => {
    await seedTenant();
    await spotSetting(true);
    const { intentId, job } = await queue(1);
    const session = await boot(intentId);
    await takes(session, job);
    await completes(session, job, 'success');
    await containerEndsOnAws('job_finished');

    const { verdict } = await superviseToEnd(session);

    expect(verdict).toMatchObject({ done: true, reason: 'job_completed' });
    expect(await read(intentId)).toMatchObject({
      teardownReason: 'job_completed',
      takenJobSpotInterruptions: null,
      rerunState: null,
    });
    expect(rerunJob).not.toHaveBeenCalled();
  });
});

// ONE RECLAIM, TWO JOBS OF ONE RUN (MOTIR-12788). EC2 reclaims Spot capacity in
// batches, so two shards of one run are cut off in the same second. GitHub
// re-runs a job as a NEW attempt with new job ids and re-runs nothing in a run
// that is still going: the first re-run is accepted, and the second can only be
// asked for once that attempt has ended — by its copy's id in the new attempt.
// Before the fix the second was asked by its old id and the job was never
// re-run (codegraph run 48881033850, attempt 3 re-ran shard 2/4 and not 1/4).
//
// GitHub is modelled at `fetch` — the run, its attempts and their jobs — and
// both clients are the REAL ones, so the assertions are on what GitHub was asked.
describe('a reclaim that cuts off two jobs of one run re-runs both', () => {
  const SHARD_1 = 'Tests (Postgres, shard 1/4)';
  const SHARD_2 = 'Tests (Postgres, shard 2/4)';

  interface FakeJob {
    id: number;
    name: string;
    runner_name: string | null;
    conclusion: string | null;
  }

  /** The run as GitHub holds it: its status and every attempt's jobs. */
  let ghRun: { status: string; attempts: FakeJob[][]; stale?: boolean };
  let nextGithubJobId: number;
  let rerunPosts: string[];
  /** How often GitHub was asked to re-run every failed job of the run. */
  let failedJobsPosts: number;
  /** A status GitHub refuses that call with; `null` while it accepts. */
  let failedJobsAnswer: number | null;

  /** GitHub's answer to the run, attempt-jobs and re-run calls; `undefined` for
   *  any other URL, which the suite's own stub answers. */
  function githubRun(href: string, method: string): Response | undefined {
    const base = `/repos/${MOTIR_ORG}/${REPO_NAME}/actions`;
    if (href.endsWith(`${base}/runs/${RUN_ID}`)) {
      // A `stale` run is of a commit the branch has moved past (MOTIR-12861).
      return json(
        200,
        ghRun.stale
          ? {
              status: ghRun.status,
              run_attempt: ghRun.attempts.length,
              head_sha: 'old-sha',
              head_branch: 'feature',
              event: 'push',
              pull_requests: [],
            }
          : { status: ghRun.status, run_attempt: ghRun.attempts.length },
      );
    }
    if (ghRun?.stale && href.endsWith('/git/ref/heads/feature')) {
      return json(200, { object: { sha: 'new-sha' } });
    }
    const listed = href.match(new RegExp(`${base}/runs/${RUN_ID}/attempts/(\\d+)/jobs`));
    if (listed) return json(200, { jobs: ghRun.attempts[Number(listed[1]) - 1] ?? [] });
    if (href.endsWith(`${base}/runs/${RUN_ID}/rerun-failed-jobs`) && method === 'POST') {
      failedJobsPosts += 1;
      if (failedJobsAnswer !== null)
        return json(failedJobsAnswer, { message: 'GITHUB-BODY-MARKER' });
      if (ghRun.status !== 'completed') return json(403, { message: 'cannot be re-run' });
      // One new attempt: every FAILED job starts afresh, the rest are carried over.
      ghRun.attempts.push(
        ghRun.attempts
          .at(-1)!
          .map((j) =>
            j.conclusion === 'failure'
              ? { id: (nextGithubJobId += 1), name: j.name, runner_name: null, conclusion: null }
              : { ...j, id: (nextGithubJobId += 1) },
          ),
      );
      ghRun.status = 'in_progress';
      return new Response(null, { status: 201 });
    }
    const rerun = href.match(new RegExp(`${base}/jobs/(\\d+)/rerun$`));
    if (rerun && method === 'POST') {
      rerunPosts.push(rerun[1]!);
      const latest = ghRun.attempts.at(-1)!;
      // GitHub re-runs only a job of the latest attempt, of a run that has ended.
      if (ghRun.status !== 'completed' || !latest.some((j) => String(j.id) === rerun[1])) {
        return json(403, { message: 'cannot be re-run' });
      }
      // The new attempt: every job a new id; the re-run one starts afresh, the
      // rest carried over as they were, on the runner that ran them.
      ghRun.attempts.push(
        latest.map((j) =>
          String(j.id) === rerun[1]
            ? { id: (nextGithubJobId += 1), name: j.name, runner_name: null, conclusion: null }
            : { ...j, id: (nextGithubJobId += 1) },
        ),
      );
      ghRun.status = 'in_progress';
      return new Response(null, { status: 201 });
    }
    return undefined;
  }

  /** The latest attempt ends: every job it re-ran passes on a new runner. */
  function latestAttemptEnds() {
    for (const job of ghRun.attempts.at(-1)!) {
      if (job.runner_name === null) {
        job.runner_name = `motir-rerun-${job.id}`;
        job.conclusion = 'success';
      }
    }
    ghRun.status = 'completed';
  }

  /** Two shards of attempt 2, each taken by its own runner, both reclaimed. */
  async function twoShardsReclaimed(runStatus: 'completed' | 'in_progress' = 'completed') {
    await seedTenant();
    const shards = [await queue(2, SHARD_1), await queue(2, SHARD_2)];
    const sessions = [];
    for (const shard of shards) {
      const session = await boot(shard.intentId);
      await takes(session, shard.job);
      sessions.push(session);
    }
    const rows = await Promise.all(shards.map((s) => read(s.intentId)));
    // Attempt 2 as GitHub shows it once the reclaim has cut both shards off.
    ghRun = {
      status: runStatus,
      attempts: [
        [],
        rows.map((row) => ({
          id: Number(row.takenJobId),
          name: row.takenJobName!,
          runner_name: row.runnerName,
          conclusion: 'failure',
        })),
      ],
    };
    containerEnds({ reclaimed: true, started: true });
    for (const session of sessions) await superviseToEnd(session);
    return Promise.all(shards.map((s) => read(s.intentId)));
  }

  beforeEach(() => {
    nextGithubJobId = 150_338_000_000;
    rerunPosts = [];
    failedJobsPosts = 0;
    failedJobsAnswer = null;
    rerunJob.mockRestore();
    vi.mocked(actionsRunsClient.resolveRerunJob).mockRestore();
    const suiteFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const answer = githubRun(String(url), init?.method ?? 'GET');
      return answer ?? suiteFetch(url as string, init);
    });
  });

  it('re-runs the second job once the first re-run’s attempt has ended, by its copy in that attempt', async () => {
    const [shard1, shard2] = await twoShardsReclaimed();

    // The first settle's re-run started attempt 3; the second waits for it,
    // asking GitHub nothing while the run is going.
    expect([shard1!.rerunState, shard2!.rerunState]).toEqual(['requested', 'pending']);
    expect(rerunPosts).toEqual([shard1!.takenJobId]);
    expect(ghRun.attempts).toHaveLength(3);

    const whileGoing = await retryPendingSpotReruns(
      new Date(shard2!.settledAt!.getTime() + SPOT_RERUN_RETRY_GAP_MS + 1_000),
    );
    expect(whileGoing).toMatchObject({ pending: 1, requested: 0 });
    expect(rerunPosts).toHaveLength(1);

    // Attempt 3 ends: shard 1 passed on its new runner, shard 2 is still the
    // copy carried from attempt 2 — and it is that copy that is re-run.
    latestAttemptEnds();
    const carried = ghRun.attempts[2]!.find((j) => j.name === SHARD_2)!;
    expect(carried.runner_name).toBe(shard2!.runnerName);
    const after = await retryPendingSpotReruns(
      new Date(shard2!.settledAt!.getTime() + 2 * SPOT_RERUN_RETRY_GAP_MS + 2_000),
    );

    expect(after).toMatchObject({ requested: 1, pending: 0 });
    expect(rerunPosts).toEqual([shard1!.takenJobId, String(carried.id)]);
    expect((await read(shard2!.id)).rerunState).toBe('requested');
    expect(ghRun.attempts).toHaveLength(4);
    // Attempt 4 re-runs shard 2 and carries shard 1's pass: every job the
    // reclaim cut off has run again.
    expect(ghRun.attempts[3]!.find((j) => j.name === SHARD_2)!.runner_name).toBeNull();
    expect(logged()).toContain('the run is still going');
  });

  // THE INCIDENT'S ORDER (MOTIR-12887): both shards are cut off while the run's
  // other jobs are still going, so both re-runs wait for the run to end. One job
  // asked for at a time, each is a whole attempt of its own, one after another —
  // codegraph run 49562179015 took attempts 2 to 5, 14:55 to 16:39, for four jobs.
  describe('both owed when the run ends: one attempt re-runs them together', () => {
    const passAt = (row: { settledAt: Date | null }, n = 1) =>
      new Date(row.settledAt!.getTime() + n * (SPOT_RERUN_RETRY_GAP_MS + 1_000));

    async function bothOwedAtTheEnd() {
      const rows = await twoShardsReclaimed('in_progress');
      expect(rows.map((r) => r.rerunState)).toEqual(['pending', 'pending']);
      expect(rerunPosts).toEqual([]);
      ghRun.status = 'completed';
      return rows as [(typeof rows)[number], (typeof rows)[number]];
    }

    it('asks GitHub once, and both jobs run again in the same attempt', async () => {
      const [shard1, shard2] = await bothOwedAtTheEnd();

      const outcome = await retryPendingSpotReruns(passAt(shard2));

      expect(outcome).toMatchObject({ requested: 2, pending: 0 });
      expect(failedJobsPosts).toBe(1);
      expect(rerunPosts).toEqual([]);
      expect(ghRun.attempts).toHaveLength(3);
      expect(ghRun.attempts[2]!.map((j) => [j.name, j.runner_name])).toEqual([
        [SHARD_1, null],
        [SHARD_2, null],
      ]);
      for (const row of [shard1, shard2]) {
        expect((await read(row.id)).rerunState).toBe('requested');
      }
      // Nothing is left to ask for once that attempt has ended.
      latestAttemptEnds();
      await retryPendingSpotReruns(passAt(shard2, 2));
      expect(ghRun.attempts).toHaveLength(3);
    });

    it('a job GitHub shows cancelled is not counted on: it is asked for by itself', async () => {
      const [shard1, shard2] = await bothOwedAtTheEnd();
      ghRun.attempts[1]!.find((j) => j.name === SHARD_2)!.conclusion = 'cancelled';

      await retryPendingSpotReruns(passAt(shard2));

      expect(failedJobsPosts).toBe(0);
      expect(rerunPosts).toEqual([shard1.takenJobId]);
      expect((await read(shard2.id)).rerunState).toBe('pending');
    });

    it('a job that may not run again keeps the jobs one at a time, and stays capped', async () => {
      const [shard1, shard2] = await bothOwedAtTheEnd();
      const CAPPED = 'Tests (Postgres, shard 3/4)';
      const third = await queue(2, CAPPED);
      await adminDb.ciRunnerProvisioningIntent.update({
        where: { id: third.intentId },
        data: {
          status: 'completed',
          settledAt: shard2.settledAt,
          takenRepoOwner: MOTIR_ORG,
          takenRepoName: REPO_NAME,
          takenRunId: RUN_ID,
          takenRunAttempt: 2,
          takenJobId: third.job.jobId,
          takenJobName: CAPPED,
          runnerName: 'motir-capped',
          takenJobSpotInterruptions: MAX_SPOT_RERUNS + 1,
          rerunState: 'capped',
        },
      });
      ghRun.attempts[1]!.push({
        id: Number(third.job.jobId),
        name: CAPPED,
        runner_name: 'motir-capped',
        conclusion: 'failure',
      });

      await retryPendingSpotReruns(passAt(shard2));

      expect(failedJobsPosts).toBe(0);
      expect(rerunPosts).toEqual([shard1.takenJobId]);
      expect((await read(shard2.id)).rerunState).toBe('pending');
      expect((await read(third.intentId)).rerunState).toBe('capped');
    });

    it('a job on its second re-run is pinned to on-demand before the one ask', async () => {
      const [shard1, shard2] = await bothOwedAtTheEnd();
      await adminDb.ciRunnerProvisioningIntent.update({
        where: { id: shard2.id },
        data: { takenJobSpotInterruptions: MAX_SPOT_RERUNS },
      });
      await spotSetting(true);
      const open = vi
        .spyOn(ciSpotRerunPinRepository, 'open')
        .mockRejectedValueOnce(new Error('db down'))
        .mockRejectedValueOnce(new Error('db down'));

      // A pin that cannot be written holds the whole ask back.
      expect(await retryPendingSpotReruns(passAt(shard2))).toMatchObject({ requested: 0 });
      expect(failedJobsPosts).toBe(0);
      expect((await read(shard1.id)).rerunState).toBe('pending');

      expect(await retryPendingSpotReruns(passAt(shard2, 2))).toMatchObject({ requested: 2 });
      expect(failedJobsPosts).toBe(1);
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({ sourceIntentId: shard2.id, jobName: SHARD_2 }),
        expect.anything(),
        expect.anything(),
      );
    });

    it('a job a later attempt already ran again is left out of it', async () => {
      const [shard1, shard2] = await bothOwedAtTheEnd();
      // A person re-ran shard 2 alone: attempt 3 carries shard 1 and fails shard 2.
      ghRun.attempts.push(
        ghRun.attempts[1]!.map((j) => ({
          ...j,
          id: (nextGithubJobId += 1),
          ...(j.name === SHARD_2 ? { runner_name: 'motir-by-hand' } : {}),
        })),
      );
      const carried = ghRun.attempts[2]!.find((j) => j.name === SHARD_1)!;

      await retryPendingSpotReruns(passAt(shard2));

      expect(failedJobsPosts).toBe(0);
      expect(rerunPosts).toEqual([String(carried.id)]);
      expect((await read(shard1.id)).rerunState).toBe('requested');
    });

    it('a refusal that may clear leaves both pending for the next pass', async () => {
      const [shard1, shard2] = await bothOwedAtTheEnd();
      failedJobsAnswer = 409;

      const outcome = await retryPendingSpotReruns(passAt(shard2));

      expect(outcome).toMatchObject({ requested: 0, pending: 2 });
      expect(rerunPosts).toEqual([]);

      failedJobsAnswer = null;
      expect(await retryPendingSpotReruns(passAt(shard2, 2))).toMatchObject({ requested: 2 });
      for (const row of [shard1, shard2]) {
        expect((await read(row.id)).rerunState).toBe('requested');
      }
    });

    it('a refusal for good falls back to asking for the one job', async () => {
      const [shard1, shard2] = await bothOwedAtTheEnd();
      failedJobsAnswer = 422;

      const outcome = await retryPendingSpotReruns(passAt(shard2));

      expect(outcome).toMatchObject({ requested: 1, pending: 1 });
      expect(rerunPosts).toEqual([shard1.takenJobId]);
      expect((await read(shard2.id)).rerunState).toBe('pending');
    });

    it('a call that fails leaves both pending and logs no GitHub body', async () => {
      const [, shard2] = await bothOwedAtTheEnd();
      failedJobsAnswer = 502;

      const outcome = await retryPendingSpotReruns(passAt(shard2));

      expect(outcome).toMatchObject({ requested: 0, pending: 2 });
      expect(logged()).toContain('could not be asked for');
      expect(logged()).not.toContain('GITHUB-BODY-MARKER');
    });

    it('when the other owed jobs cannot be read, the one job is still re-run', async () => {
      const [shard1, shard2] = await bothOwedAtTheEnd();
      vi.spyOn(
        ciRunnerProvisioningIntentRepository,
        'listUnaskedRerunsOfRun',
      ).mockRejectedValueOnce(new Error('db down'));

      await retryPendingSpotReruns(passAt(shard2));

      expect(failedJobsPosts).toBe(0);
      expect(rerunPosts).toEqual([shard1.takenJobId]);
    });
  });

  it('is superseded — and asks nothing — when a person re-ran the job before it was its turn', async () => {
    const [, shard2] = await twoShardsReclaimed();
    latestAttemptEnds();
    // A person re-runs the failed jobs: attempt 4 runs shard 2 again on a new runner.
    const latest = ghRun.attempts.at(-1)!;
    ghRun.attempts.push(
      latest.map((j) =>
        j.name === SHARD_2
          ? {
              id: (nextGithubJobId += 1),
              name: j.name,
              runner_name: 'motir-by-hand',
              conclusion: 'success',
            }
          : { ...j, id: (nextGithubJobId += 1) },
      ),
    );

    const outcome = await retryPendingSpotReruns(
      new Date(shard2!.settledAt!.getTime() + SPOT_RERUN_RETRY_GAP_MS + 1_000),
    );

    expect(outcome).toMatchObject({ superseded: 1, requested: 0, pending: 0 });
    expect(rerunPosts).toHaveLength(1);
    expect((await read(shard2!.id)).rerunState).toBe('superseded');
    expect(logged()).toContain('already ran the job again');
  });

  it('is superseded — and asks nothing — when the run is of a commit that is no longer the head', async () => {
    const [, shard2] = await twoShardsReclaimed();
    latestAttemptEnds();
    ghRun.stale = true;

    const outcome = await retryPendingSpotReruns(
      new Date(shard2!.settledAt!.getTime() + SPOT_RERUN_RETRY_GAP_MS + 1_000),
    );

    expect(outcome).toMatchObject({ superseded: 1, requested: 0, pending: 0 });
    expect(rerunPosts).toHaveLength(1);
    expect((await read(shard2!.id)).rerunState).toBe('superseded');
    expect(logged()).toContain('no longer the head');
  });

  it('a run GitHub no longer has is refused, and its pin closed', async () => {
    const [, shard2] = await twoShardsReclaimed();
    vi.mocked(fetch).mockImplementation(async () => new Response(null, { status: 404 }));

    const outcome = await retryPendingSpotReruns(
      new Date(shard2!.settledAt!.getTime() + SPOT_RERUN_RETRY_GAP_MS + 1_000),
    );

    expect(outcome).toMatchObject({ refused: 1 });
    expect((await read(shard2!.id)).rerunState).toBe('refused');
  });

  it('a run that cannot be read leaves the re-run pending, and logs no GitHub body', async () => {
    const [, shard2] = await twoShardsReclaimed();
    const MARKER = 'GITHUB-BODY-MARKER';
    vi.mocked(fetch).mockImplementation(
      async () => new Response(JSON.stringify({ message: MARKER }), { status: 502 }),
    );

    const outcome = await retryPendingSpotReruns(
      new Date(shard2!.settledAt!.getTime() + SPOT_RERUN_RETRY_GAP_MS + 1_000),
    );

    expect(outcome).toMatchObject({ pending: 1 });
    expect((await read(shard2!.id)).rerunState).toBe('pending');
    expect(logged()).toContain('the run could not be read');
    expect(logged()).not.toContain(MARKER);
  });
});
