// MOTIR-13580 — a change job against real Postgres: the start and its refusals, the
// one-running guard under concurrency, the report acceptance by mode, the three terminal
// states with the change record's outcome, the deploy ask, and the dead-run settle.
// GitHub, the container service, the queue send and the deploy ask are recorded stubs.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
    const { WRITE_TOKEN } = await import('./jobFixtures');
    return {
      repository: 'acme/app',
      token: WRITE_TOKEN,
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

import { DirectChangeError } from '@/lib/buildDirectly/errors';
import { db } from '@/lib/db';
import {
  GenerationJobRefusedError,
  GenerationReportRejectedError,
} from '@/lib/generationJob/errors';
import { GENERATION_JOB_REASONS, GENERATION_REFUSAL_CODES } from '@/lib/generationJob/vocabulary';
import { CHANGE_STAGES, stageEventText } from '@/lib/hosting/changeStageEvents';
import { generationChange } from '@/lib/jobs/definitions/generationChange';
import { directBuildDeployTriggerService } from '@/lib/services/directBuildDeployTriggerService';
import { directChangeService } from '@/lib/services/directChangeService';
import {
  GENERATION_CHANGE_JOB_ID,
  generationJobService,
} from '@/lib/services/generationJobService';
import { listGenerationStageEvents } from '@/lib/services/generationStageEventService';
import {
  hostedAgentContainerService,
  type HostedAgentContainerOutcome,
} from '@/lib/services/hostedAgentContainerService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  BASE_SHA,
  GATEWAY_TOKEN,
  MOVED_SHA,
  WRITE_TOKEN,
  confirmChange,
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
  makeRepository,
  type TestRepository,
} from './jobFixtures';

let app: TestRepository;
const deployAsk = vi.fn();

beforeEach(async () => {
  await truncateAuthTables();
  resetSeams();
  installServiceSpies();
  vi.stubEnv('ENVIRONMENT_CONFIG_ENCRYPTION_KEY', 'cd'.repeat(32));
  deployAsk.mockReset().mockResolvedValue({ id: 'deploy_1' });
  vi.spyOn(directBuildDeployTriggerService, 'requestDeployForFinishedChange').mockImplementation(
    deployAsk,
  );
  app = await makeChangeApp();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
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

type Report = Parameters<typeof generationJobService.acceptReport>[1];
const report = async (id: string, token: string, body: Report, r = app) => {
  const job = await generationJobService.authenticateReport(id, r.workspaceId, token);
  await generationJobService.acceptReport(job, body);
};
const SUCCESS: Report = {
  kind: 'result',
  outcome: 'succeeded',
  useCase: 'internal_tool',
  commitSha: MOVED_SHA,
  entities: [
    { id: 'reported-loan', name: 'Loan', filePath: 'prisma/schema/domain.prisma' },
    { id: 'entity-borrower', name: 'Borrower', filePath: 'prisma/schema/domain.prisma' },
  ],
  screens,
  hasMultipleDestinations: false,
};

const jobs = () => adminDb.generationJob.findMany({ orderBy: { createdAt: 'asc' } });
const jobRow = (id: string) => adminDb.generationJob.findUniqueOrThrow({ where: { id } });
const change = (id: string) => adminDb.directChange.findUniqueOrThrow({ where: { id } });
const stages = async (jobId: string) =>
  (
    await withWorkspaceServiceContext(app.workspaceId, (tx) =>
      listGenerationStageEvents(jobId, {}, tx),
    )
  ).map((e) => e.stage);

/** Start a change, then run its handler with a container that ends as `outcome`, after
 *  `during` has played the container's reports. */
async function runChange(
  during: (ctx: { id: string; token: string }) => Promise<void> = async () => {},
  outcome: HostedAgentContainerOutcome = SETTLED,
) {
  const started = await startChange(app);
  vi.spyOn(hostedAgentContainerService, 'advance').mockImplementation(async () => {
    await during({ id: started.generationJobId, token: started.reportToken });
    return outcome;
  });
  const steps = memoSteps();
  const data = seen.events[seen.events.length - 1]!.data as never;
  await generationJobService.runChangeGenerationJob('queue-run', data, { steps });
  return { ...started, steps, data, job: await jobRow(started.generationJobId) };
}

describe('starting a change', () => {
  it('creates one change job under the manifest’s use case, attaches it to the record, boots with the change inputs and enqueues one event', async () => {
    const { generationJobId, changeRecordId, boot, reportToken } = await startChange(app);

    const job = await jobRow(generationJobId);
    expect(job).toMatchObject({
      mode: 'change',
      status: 'running',
      hostingUseCase: 'internal_tool',
      baseCommitSha: BASE_SHA,
      projectRepositoryId: app.repositoryId,
    });
    expect(job.startedAt).not.toBeNull();
    expect(await change(changeRecordId)).toMatchObject({ generationJobId, outcome: null });

    const env = boot!.request.env as Record<string, string>;
    expect(env).toEqual({
      MOTIR_GENERATION_CHANGE_TEXT: 'Add a due date to loans.',
      MOTIR_GENERATION_CHANGE_MANIFEST: JSON.stringify({
        hostingUseCase: 'internal_tool',
        entities,
        screens,
      }),
      MOTIR_GENERATION_USE_CASE: 'internal_tool',
      MOTIR_GENERATION_REPOSITORY: 'acme/app',
      MOTIR_GENERATION_REPORT_URL: expect.stringMatching(
        new RegExp(`/api/generation-jobs/${generationJobId}/report$`),
      ),
      LLM_GATEWAY_BASE_URL: 'https://gateway.test',
    });
    expect(boot!.request).toMatchObject({ runId: generationJobId, directBuild: true });
    // The three secrets at admission only.
    expect(boot!.admissionEnv).toEqual({
      LLM_GATEWAY_TOKEN: GATEWAY_TOKEN,
      MOTIR_GENERATION_REPORT_TOKEN: reportToken,
      MOTIR_GENERATION_REPO_TOKEN: WRITE_TOKEN,
    });
    expect(reportToken.startsWith(`${app.workspaceId}.`)).toBe(true);

    expect(seen.events).toHaveLength(1);
    expect(seen.events[0]!.name).toBe('generation/change');
    expect(Object.keys(seen.events[0]!.data).sort()).toEqual([
      'generationJobId',
      'idempotencyKey',
      'session',
      'workspaceId',
    ]);
    expect(seen.events[0]!.data.idempotencyKey).toBe(`generation-job:${generationJobId}`);

    // No key value on either row, in the event or in the non-secret env.
    const stored = JSON.stringify([job, await change(changeRecordId), seen.events, env]);
    for (const secret of [GATEWAY_TOKEN, WRITE_TOKEN, reportToken]) {
      expect(stored).not.toContain(secret);
    }
    expect(job.reportTokenHash).toMatch(/^[0-9a-f]{64}$/);
    // No plan and no work item.
    expect(await adminDb.workItem.count()).toBe(0);
  });

  it('names its two refusal codes in the vocabulary', () => {
    expect(GENERATION_REFUSAL_CODES).toEqual(
      expect.arrayContaining(['no_manifest', 'change_already_running']),
    );
    expect(GENERATION_CHANGE_JOB_ID).toBe('generation/change');
  });

  it.each([
    ['holds no manifest', { manifest: false }, 'no_manifest'],
    [
      'has a use case the generator does not serve',
      { useCase: 'planned_product' },
      'use_case_not_served',
    ],
  ] as const)(
    'refuses an app that %s, writing, booting and enqueuing nothing',
    async (_n, options, code) => {
      const other = await makeChangeApp('OTH', options);
      const recordId = await confirmChange(other);
      const refusal = await startChange(other, recordId).catch((e) => e);
      expect(refusal).toBeInstanceOf(GenerationJobRefusedError);
      expect(refusal.code).toBe(code);
      expect(await jobs()).toEqual([]);
      expect([seen.boots, seen.events]).toEqual([[], []]);
      expect(
        await adminDb.directChange.findUniqueOrThrow({ where: { id: recordId } }),
      ).toMatchObject({ generationJobId: null, outcome: null });
    },
  );

  it('refuses a repository that is not in the workspace', async () => {
    await expect(
      generationJobService.startChangeGeneration({
        workspaceId: app.workspaceId,
        projectId: app.projectId,
        projectRepositoryId: 'nope',
        changeRecordId: 'nope',
        gatewayToken: GATEWAY_TOKEN,
      }),
    ).rejects.toMatchObject({ code: 'run_git_credential_unavailable' });
  });

  it('refuses a change record that is missing or another app’s, and creates no job', async () => {
    const other = await makeChangeApp('OTH');
    const foreign = await confirmChange(other);
    for (const recordId of ['nope', foreign]) {
      const refusal = await startChange(app, recordId).catch((e) => e);
      expect(refusal).toBeInstanceOf(DirectChangeError);
      expect(refusal.code).toBe('change_not_found');
    }
    expect(await jobs()).toEqual([]);
    expect(seen.boots).toEqual([]);
  });

  it('refuses a second change while one is running, leaving its record unattached', async () => {
    const first = await startChange(app);
    const second = await confirmChange(app, 'Another change.');
    const refusal = await startChange(app, second).catch((e) => e);
    expect(refusal).toBeInstanceOf(GenerationJobRefusedError);
    expect(refusal.code).toBe('change_already_running');
    expect(await jobs()).toHaveLength(1);
    expect(seen.boots).toHaveLength(1);
    expect(seen.events).toHaveLength(1);
    expect(await change(second)).toMatchObject({ generationJobId: null });
    expect(await change(first.changeRecordId)).toMatchObject({
      generationJobId: first.generationJobId,
    });
  });

  it('makes one job and one refusal of two concurrent starts', async () => {
    const [a, b] = [await confirmChange(app, 'One.'), await confirmChange(app, 'Two.')];
    const results = await Promise.allSettled([startChange(app, a), startChange(app, b)]);
    const refused = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.reason).toMatchObject({ code: 'change_already_running' });
    const made = await jobs();
    expect(made).toHaveLength(1);
    expect(seen.boots).toHaveLength(1);
    const attached = (await adminDb.directChange.findMany()).filter((c) => c.generationJobId);
    expect(attached.map((c) => c.generationJobId)).toEqual([made[0]!.id]);
  });

  it('does not count a first build that is still running as a running change', async () => {
    const fresh = await makeRepository('FRS');
    await startJob(fresh);
    await adminDb.generationJob.updateMany({
      where: { projectRepositoryId: fresh.repositoryId },
      data: { projectRepositoryId: app.repositoryId },
    });
    await expect(startChange(app)).resolves.toMatchObject({ generationJobId: expect.any(String) });
  });

  it.each(['throws', 'admission_deferred', 'already_booting'] as const)(
    'ends the job failed, with its record, when the boot %s',
    async (boot) => {
      mode.boot = boot;
      const recordId = await confirmChange(app);
      const started = await startChange(app, recordId).catch((e) => e);
      if (boot === 'throws') expect(started).toBeInstanceOf(Error);
      const [job] = await jobs();
      expect(job).toMatchObject({
        mode: 'change',
        status: 'failed',
        repositoryState: 'unchanged',
        repositoryHeadSha: BASE_SHA,
        writeCredentialCiphertext: null,
      });
      expect(job!.reason).toContain('The build could not start');
      expect(seen.revoked).toEqual([WRITE_TOKEN]);
      expect(seen.events).toEqual([]);
      expect(await change(recordId)).toMatchObject({
        generationJobId: job!.id,
        outcome: 'failed',
        commitSha: null,
      });
      // The guard is released: the next change starts.
      mode.boot = 'supervising';
      await expect(startChange(app)).resolves.toBeDefined();
    },
  );

  it('ends the job failed and settles the container when the event cannot be enqueued', async () => {
    mode.sendFails = true;
    const recordId = await confirmChange(app);
    await expect(startChange(app, recordId)).rejects.toThrow('the queue is down');
    const [job] = await jobs();
    expect(job).toMatchObject({ status: 'failed', repositoryState: 'unchanged' });
    expect(job!.reason).toBe(GENERATION_JOB_REASONS.notBooted('the queue is down'));
    expect(seen.revoked).toEqual([WRITE_TOKEN]);
    expect(seen.settled).toHaveLength(1);
    expect(seen.events).toEqual([]);
    expect(await change(recordId)).toMatchObject({ outcome: 'failed', commitSha: null });
  });
});

describe('a change job’s reports', () => {
  it('records each change stage with its sentence, and round-trips it through the stage-event read', async () => {
    const { generationJobId, reportToken } = await startChange(app);
    for (const stage of CHANGE_STAGES) {
      await report(generationJobId, reportToken, { kind: 'stage', stage });
    }
    const events = await withWorkspaceServiceContext(app.workspaceId, (tx) =>
      listGenerationStageEvents(generationJobId, {}, tx),
    );
    expect(events.map((e) => [e.sequenceNumber, e.stage, e.text])).toEqual(
      CHANGE_STAGES.map((stage, i) => [i + 1, stage, stageEventText(stage)]),
    );
  });

  it.each(['designing_domain', 'reading_idea', 'finishing', 'nonsense'])(
    'refuses the stage %s from a change job',
    async (stage) => {
      const { generationJobId, reportToken } = await startChange(app);
      const refusal = await report(generationJobId, reportToken, { kind: 'stage', stage }).catch(
        (e) => e,
      );
      expect(refusal).toBeInstanceOf(GenerationReportRejectedError);
      expect(refusal.code).toBe('report_invalid');
      expect(await stages(generationJobId)).toEqual([]);
    },
  );

  it('refuses a change stage from a first-build job', async () => {
    const fresh = await makeRepository('FRS');
    const { generationJobId, reportToken } = await startJob(fresh);
    await expect(
      report(generationJobId, reportToken, { kind: 'stage', stage: 'change_screens' }, fresh),
    ).rejects.toMatchObject({ code: 'report_invalid' });
  });

  it('writes a succeeded result’s manifest in place, before the report columns', async () => {
    const { generationJobId, reportToken } = await startChange(app);
    const before = await adminDb.generationManifest.findFirstOrThrow();
    await report(generationJobId, reportToken, SUCCESS);

    const manifests = await adminDb.generationManifest.findMany();
    expect(manifests).toHaveLength(1);
    expect(manifests[0]!.id).toBe(before.id);
    // The kept entity holds its stored id; the new one the reported id.
    expect(manifests[0]!.entities).toEqual([
      { id: 'entity-loan', name: 'Loan', filePath: 'prisma/schema/domain.prisma' },
      { id: 'entity-borrower', name: 'Borrower', filePath: 'prisma/schema/domain.prisma' },
    ]);
    expect(await jobRow(generationJobId)).toMatchObject({
      status: 'running',
      commitSha: MOVED_SHA,
      hasMultipleDestinations: false,
    });
  });

  it.each([
    [
      'a manifest that is missing',
      async () => void (await adminDb.generationManifest.deleteMany()),
      SUCCESS,
    ],
    ['an invalid manifest', async () => {}, { ...SUCCESS, entities: [{ id: '', name: 'x' }] }],
    ['another use case', async () => {}, { ...SUCCESS, useCase: 'mvp' }],
    ['no commit', async () => {}, { ...SUCCESS, commitSha: '' }],
  ] as [string, () => Promise<void>, Report][])(
    'refuses a succeeded result with %s and leaves the job row as it was',
    async (_name, arrange, body) => {
      const { generationJobId, reportToken } = await startChange(app);
      await arrange();
      await expect(report(generationJobId, reportToken, body)).rejects.toMatchObject({
        code: 'report_invalid',
      });
      expect((await jobRow(generationJobId)).commitSha).toBeNull();
    },
  );
});

describe('a change job’s settle', () => {
  it('ends succeeded at the reported commit, writes the record’s outcome and asks for the deploy once', async () => {
    const { job, changeRecordId, generationJobId, steps, data } = await runChange(
      async ({ id, token }) => {
        await report(id, token, { kind: 'stage', stage: 'change_entities_schema' });
        await report(id, token, SUCCESS);
      },
    );
    expect(job).toMatchObject({
      status: 'succeeded',
      reason: null,
      repositoryState: 'moved',
      repositoryHeadSha: MOVED_SHA,
      writeCredentialCiphertext: null,
    });
    // No first-build stage is appended to a change's stream.
    expect(await stages(generationJobId)).toEqual(['change_entities_schema']);
    expect(await change(changeRecordId)).toMatchObject({
      outcome: 'live',
      commitSha: MOVED_SHA,
      // The fixture app holds no gateway key, so its run cost nothing.
      creditsSpent: 0,
    });
    expect(seen.revoked).toEqual([WRITE_TOKEN]);
    expect(deployAsk).toHaveBeenCalledTimes(1);
    expect(deployAsk).toHaveBeenCalledWith({
      workspaceId: app.workspaceId,
      projectRepositoryId: app.repositoryId,
      commitSha: MOVED_SHA,
      requestedByUserId: app.fx.ownerId,
    });
    expect([...steps.memo.keys()]).toContain(`generation-job:${generationJobId}:settle`);
    expect([...steps.memo.keys()].some((k) => k.includes('reading-idea'))).toBe(false);

    // A second delivery of the event, and a settle called again, write nothing more.
    vi.mocked(hostedAgentContainerService.advance).mockResolvedValue(SETTLED);
    await generationJobService.runChangeGenerationJob('queue-run', data, { steps: memoSteps() });
    expect(await generationJobService.settleJob(app.workspaceId, generationJobId, 'again')).toBe(
      'succeeded',
    );
    expect(deployAsk).toHaveBeenCalledTimes(1);
    expect(seen.revoked).toEqual([WRITE_TOKEN]);
    expect((await jobRow(generationJobId)).endedAt).toEqual(job.endedAt);
  });

  it.each([
    [
      'a person who may no longer deploy',
      () =>
        deployAsk.mockRejectedValue(
          Object.assign(new Error('x'), { code: 'WORKSPACE_PERMISSION_DENIED' }),
        ),
      'WORKSPACE_PERMISSION_DENIED',
    ],
    [
      'a project with no build record',
      () =>
        deployAsk.mockRejectedValue(
          Object.assign(new Error('x'), { code: 'direct_deploy_no_build_record' }),
        ),
      'direct_deploy_no_build_record',
    ],
    [
      'a fault with no code',
      () => deployAsk.mockRejectedValue(new TypeError('secret detail')),
      'TypeError',
    ],
    [
      'a project that is not build-directly',
      () => deployAsk.mockResolvedValue(null),
      'not_build_directly',
    ],
  ] as [string, () => void, string][])(
    'stays succeeded when the deploy ask meets %s, logging ids and a code only',
    async (_name, arrange, code) => {
      arrange();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { job, generationJobId, changeRecordId } = await runChange(async ({ id, token }) =>
        report(id, token, SUCCESS),
      );
      expect(job.status).toBe('succeeded');
      expect(await change(changeRecordId)).toMatchObject({ outcome: 'live' });
      const logged = [...error.mock.calls, ...warn.mock.calls].filter((c) =>
        String(c[0]).includes('finished change'),
      );
      expect(logged).toHaveLength(1);
      expect(logged[0]![1]).toEqual({
        generationJobId,
        projectRepositoryId: app.repositoryId,
        code,
      });
      expect(JSON.stringify(logged)).not.toContain('secret detail');
    },
  );

  it('logs and stays succeeded when no change record names the job', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { job } = await runChange(async ({ id, token }) => {
      await adminDb.directChange.updateMany({ data: { generationJobId: null } });
      await report(id, token, SUCCESS);
    });
    expect(job.status).toBe('succeeded');
    expect(deployAsk).not.toHaveBeenCalled();
    expect(error.mock.calls[0]![1]).toMatchObject({ code: 'change_not_found' });
  });

  it('stops for no credit', async () => {
    const { job, changeRecordId } = await runChange(async ({ id, token }) =>
      report(id, token, { kind: 'result', outcome: 'no_credit', reason: 'empty' }),
    );
    expect(job).toMatchObject({
      status: 'stopped_for_no_credit',
      reason: GENERATION_JOB_REASONS.stoppedForNoCredit,
      repositoryState: 'unchanged',
    });
    expect(await change(changeRecordId)).toMatchObject({
      outcome: 'stopped_for_no_credit',
      commitSha: null,
    });
    expect(deployAsk).not.toHaveBeenCalled();
  });

  it('fails on refused paths with the repository unchanged', async () => {
    const { job, changeRecordId } = await runChange(async ({ id, token }) =>
      report(id, token, { kind: 'refused_paths', paths: ['lib/auth/x.ts'] }),
    );
    expect(job).toMatchObject({
      status: 'failed',
      reason: GENERATION_JOB_REASONS.refusedPaths(['lib/auth/x.ts']),
      repositoryState: 'unchanged',
      repositoryHeadSha: BASE_SHA,
    });
    expect(await change(changeRecordId)).toMatchObject({ outcome: 'failed', commitSha: null });
    expect(deployAsk).not.toHaveBeenCalled();
  });

  it('fails with the container’s own reason', async () => {
    const { job } = await runChange(async ({ id, token }) =>
      report(id, token, { kind: 'result', outcome: 'failed', reason: 'The checks did not pass.' }),
    );
    expect(job).toMatchObject({ status: 'failed', reason: 'The checks did not pass.' });
  });

  it.each([
    ['unchanged', () => {}, 'unchanged', BASE_SHA],
    ['moved', () => (mode.head = MOVED_SHA), 'moved', MOVED_SHA],
    ['unverified', () => (mode.head = new Error('github down')), 'unverified', null],
  ] as [string, () => void, string, string | null][])(
    'with nothing reported, fails and records the repository as %s, never asking for a deploy',
    async (_name, arrange, repositoryState, repositoryHeadSha) => {
      const { job, changeRecordId, generationJobId } = await runChange(async () => arrange());
      expect(job).toMatchObject({ status: 'failed', repositoryState, repositoryHeadSha });
      expect(job.reason).toContain('The build ended without a result');
      expect(job.commitSha).toBeNull();
      expect(await change(changeRecordId)).toMatchObject({ outcome: 'failed', commitSha: null });
      expect(await stages(generationJobId)).toEqual([]);
      expect(deployAsk).not.toHaveBeenCalled();
    },
  );

  it('answers null for a job that does not exist', async () => {
    expect(await generationJobService.settleJob(app.workspaceId, 'nope', 'x')).toBeNull();
  });
});

describe('a change run that died', () => {
  const dead = (jobId: string, data: unknown) =>
    generationJobService.settleDeadChangeRun({ jobId }, data);

  it('ends the job failed, settles its record, revokes the credential and lets the next change start', async () => {
    const { generationJobId, changeRecordId } = await startChange(app);
    const data = seen.events[0]!.data;
    await dead('generation/change', data);

    const job = await jobRow(generationJobId);
    expect(job).toMatchObject({
      status: 'failed',
      reason: GENERATION_JOB_REASONS.noResult('the run that was carrying it ended'),
      repositoryState: 'unchanged',
      writeCredentialCiphertext: null,
    });
    expect(await change(changeRecordId)).toMatchObject({ outcome: 'failed', commitSha: null });
    expect(seen.revoked).toEqual([WRITE_TOKEN]);

    // A second invocation writes nothing.
    await dead('generation/change', data);
    expect((await jobRow(generationJobId)).endedAt).toEqual(job.endedAt);
    expect(seen.revoked).toEqual([WRITE_TOKEN]);

    const next = await startChange(app);
    expect(next.generationJobId).not.toBe(generationJobId);
    expect(await jobRow(next.generationJobId)).toMatchObject({ status: 'running' });
  });

  it('leaves every other event alone', async () => {
    const { generationJobId } = await startChange(app);
    await dead('generation/first-build', seen.events[0]!.data);
    await dead('hosting/direct-deploy', { workspaceId: app.workspaceId, deployId: 'x' });
    expect(await jobRow(generationJobId)).toMatchObject({ status: 'running' });
  });
});

describe('the job definition', () => {
  it('is the generation/change job, with no retry and one supervision per job', () => {
    expect(generationChange).toMatchObject({
      id: 'generation/change',
      retryPolicy: 'none',
      idempotency: 'event.data.idempotencyKey',
    });
  });

  it('hands the event to the change handler through the step seam', async () => {
    const run = vi.fn(async (_id: string, fn: () => unknown) => fn());
    const runChangeGenerationJob = vi.fn(
      async (_r: string, _d: unknown, o: { steps: { run: typeof run } }) =>
        o.steps.run('step', () => 'done'),
    );
    const data = { workspaceId: 'w', generationJobId: 'j' };
    const result = await generationChange.handler(
      { runId: 'run_1', event: { data }, step: { run } } as never,
      { generationJob: { runChangeGenerationJob } } as never,
    );
    expect(result).toBe('done');
    expect(runChangeGenerationJob).toHaveBeenCalledWith('run_1', data, expect.anything());
    expect(run).toHaveBeenCalledWith('step', expect.any(Function));
  });
});

it('the change record service still answers the record a settle wrote', async () => {
  const { generationJobId, changeRecordId } = await startChange(app);
  const settled = await directChangeService.recordChangeOutcome(
    generationJobId,
    { outcome: 'failed', commitSha: null },
    { workspaceId: app.workspaceId },
  );
  expect(settled).toMatchObject({ id: changeRecordId, requestedByUserId: app.fx.ownerId });
});
