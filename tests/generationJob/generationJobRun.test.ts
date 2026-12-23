// MOTIR-13155 — the queue handler's side against real Postgres: one boot, one
// pass at a time, the stage events in order, and exactly one terminal state with
// the right mapping for every way a run can end.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: async (name: string, data: Record<string, unknown>) => {
    const { seen } = await import('./jobFixtures');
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

import { db } from '@/lib/db';
import { GenerationReportRejectedError } from '@/lib/generationJob/errors';
import {
  hostedAgentContainerService,
  type HostedAgentContainerOutcome,
} from '@/lib/services/hostedAgentContainerService';
import { generationJobService } from '@/lib/services/generationJobService';
import { listGenerationStageEvents } from '@/lib/services/generationStageEventService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  BASE_SHA,
  MOVED_SHA,
  WRITE_TOKEN,
  entities,
  installServiceSpies,
  makeRepository,
  memoSteps,
  readAppShellEntry,
  mode,
  resetSeams,
  screens,
  seen,
  startJob,
  type TestRepository,
} from './jobFixtures';

beforeEach(async () => {
  await truncateAuthTables();
  resetSeams();
  installServiceSpies();
});
afterEach(() => vi.restoreAllMocks());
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

/** Start a job, then run the handler with a container that ends as `outcome`, after `during` has played the container's reports. */
async function runJob(
  r: TestRepository,
  during: (ctx: { id: string; token: string }) => Promise<void> = async () => {},
  outcome: HostedAgentContainerOutcome = SETTLED,
) {
  const started = await startJob(r);
  const fresh = () =>
    adminDb.generationJob.findUniqueOrThrow({ where: { id: started.generationJobId } });
  vi.spyOn(hostedAgentContainerService, 'advance').mockImplementation(async () => {
    await during({ id: started.generationJobId, token: started.reportToken });
    return outcome;
  });
  const steps = memoSteps();
  await generationJobService.runGenerationJob('queue-run', seen.events[0]!.data as never, {
    steps,
  });
  const events = await withWorkspaceServiceContext(r.workspaceId, (tx) =>
    listGenerationStageEvents(started.generationJobId, {}, tx),
  );
  return { ...started, steps, events, job: await fresh(), fresh };
}

type Report = Parameters<typeof generationJobService.acceptReport>[1];
const report = async (r: TestRepository, id: string, token: string, body: Report) => {
  const job = await generationJobService.authenticateReport(id, r.workspaceId, token);
  await generationJobService.acceptReport(job, body);
};

const SUCCESS: Report = {
  kind: 'result',
  outcome: 'succeeded',
  useCase: 'internal_tool',
  commitSha: MOVED_SHA,
  entities,
  screens,
  hasMultipleDestinations: true,
};

describe('a run that succeeds', () => {
  it('reads back all five stage events in order, stores the manifest and commit when the result is accepted, and ends succeeded', async () => {
    const r = await makeRepository();
    const { events, job } = await runJob(r, async ({ id, token }) => {
      for (const stage of ['designing_domain', 'writing_schema', 'writing_screens']) {
        await report(r, id, token, { kind: 'stage', stage });
      }
      await report(r, id, token, SUCCESS);
      // The manifest and the commit are on the row now, before any settle.
      const mid = await adminDb.generationJob.findUniqueOrThrow({ where: { id } });
      expect(mid).toMatchObject({
        status: 'running',
        commitSha: MOVED_SHA,
        hasMultipleDestinations: true,
      });
      expect(await adminDb.generationManifest.count()).toBe(1);
    });
    expect(events.map((e) => e.stage)).toEqual([
      'reading_idea',
      'designing_domain',
      'writing_schema',
      'writing_screens',
      'finishing',
    ]);
    expect(events.map((e) => e.sequenceNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(job).toMatchObject({
      status: 'succeeded',
      reason: null,
      repositoryState: 'moved',
      repositoryHeadSha: MOVED_SHA,
      writeCredentialCiphertext: null,
    });
    expect(job.endedAt).not.toBeNull();
    expect(job.entities).toEqual(entities);
    expect(job.screens).toEqual(screens);
    const manifest = await adminDb.generationManifest.findFirstOrThrow();
    expect(manifest).toMatchObject({
      projectRepositoryId: r.repositoryId,
      hostingUseCase: 'internal_tool',
    });
    expect(manifest.entities).toEqual(entities);
    expect(seen.revoked).toEqual([WRITE_TOKEN]);
    // A multi-destination success turns the starter's app shell on, as a plain entry.
    expect(await readAppShellEntry(r.repositoryId)).toMatchObject({
      value: 'true',
      isSecret: false,
    });
    const changes = await adminDb.environmentConfigChange.findMany({
      where: { projectRepositoryId: r.repositoryId, name: 'APP_SHELL_ENABLED' },
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ action: 'added', environment: 'production' });
    const system = await adminDb.user.findUniqueOrThrow({
      where: { email: 'system@motir.internal' },
    });
    expect(changes[0]!.actorId).toBe(system.id);
  });

  it('leaves the app shell flag unset for a one-destination success', async () => {
    const r = await makeRepository();
    const { job } = await runJob(r, ({ id, token }) =>
      report(r, id, token, { ...SUCCESS, hasMultipleDestinations: false }),
    );
    expect(job.status).toBe('succeeded');
    expect(await readAppShellEntry(r.repositoryId)).toBeNull();
    expect(await adminDb.environmentConfigChange.count()).toBe(0);
  });

  it('keeps the job succeeded, and logs by ids, when the flag write fails', async () => {
    const r = await makeRepository();
    const { environmentConfigService } = await import('@/lib/services/environmentConfigService');
    vi.spyOn(environmentConfigService, 'set').mockRejectedValue(new Error('boom'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { job, generationJobId } = await runJob(r, ({ id, token }) =>
      report(r, id, token, SUCCESS),
    );
    expect(job).toMatchObject({ status: 'succeeded', reason: null });
    expect(await readAppShellEntry(r.repositoryId)).toBeNull();
    const line = String(warn.mock.calls.at(-1)?.[0]);
    expect(line).toContain(generationJobId);
    expect(line).toContain(r.repositoryId);
  });

  it('writes the flag once: a second settle adds no second entry, change or event', async () => {
    const r = await makeRepository();
    const { generationJobId } = await runJob(r, ({ id, token }) => report(r, id, token, SUCCESS));
    await generationJobService.settleJob(r.workspaceId, generationJobId, 'late');
    expect(
      await adminDb.environmentConfigEntry.count({ where: { name: 'APP_SHELL_ENABLED' } }),
    ).toBe(1);
    expect(await adminDb.environmentConfigChange.count()).toBe(1);
    expect(seen.events.filter((e) => e.name === 'environment.config.changed')).toHaveLength(1);
  });

  it('still succeeds when the container itself ends badly after the result was accepted', async () => {
    const r = await makeRepository();
    const { job } = await runJob(r, async ({ id, token }) => report(r, id, token, SUCCESS), {
      outcome: 'teardown_failed',
      detail: 'could not stop',
    });
    expect(job.status).toBe('succeeded');
  });
});

describe('a run that stops or fails with something reported', () => {
  it('ends stopped_for_no_credit with a stated reason, no manifest and no commit', async () => {
    const r = await makeRepository();
    const { job, events } = await runJob(r, ({ id, token }) =>
      report(r, id, token, { kind: 'result', outcome: 'no_credit', reason: 'no credit' }),
    );
    expect(job).toMatchObject({
      status: 'stopped_for_no_credit',
      commitSha: null,
      repositoryState: 'unchanged',
      repositoryHeadSha: BASE_SHA,
    });
    expect(job.reason).toContain('credit');
    expect(await adminDb.generationManifest.count()).toBe(0);
    expect(await readAppShellEntry(r.repositoryId)).toBeNull();
    expect(events.at(-1)?.stage).toBe('finishing');
  });

  it('records every refused path and ends failed naming them', async () => {
    const r = await makeRepository();
    const { job } = await runJob(r, ({ id, token }) =>
      report(r, id, token, { kind: 'refused_paths', paths: ['app/page.tsx', 'lib/db.ts'] }),
    );
    expect(job).toMatchObject({
      status: 'failed',
      refusedPaths: ['app/page.tsx', 'lib/db.ts'],
      repositoryState: 'unchanged',
    });
    expect(job.reason).toContain('app/page.tsx');
    expect(job.reason).toContain('lib/db.ts');
  });
});

describe('a run that settles with no reported result', () => {
  it('ends failed with the settle detail, records the repository unchanged when the head matches, stores no manifest', async () => {
    const r = await makeRepository();
    const { job } = await runJob(r, async () => {}, {
      ...SETTLED,
      reason: 'job_timed_out',
      failureDetail: 'timed out',
    } as never);
    expect(job).toMatchObject({
      status: 'failed',
      repositoryState: 'unchanged',
      repositoryHeadSha: BASE_SHA,
    });
    expect(job.reason).toContain('timed out');
    expect(await adminDb.generationManifest.count()).toBe(0);
  });

  it('records the repository at the new head when it moved, and the next start then refuses with already_generated', async () => {
    const r = await makeRepository();
    const { job } = await runJob(
      r,
      async () => {
        mode.head = MOVED_SHA;
      },
      { outcome: 'provision_failed', detail: 'gone' },
    );
    expect(job).toMatchObject({
      status: 'failed',
      repositoryState: 'moved',
      repositoryHeadSha: MOVED_SHA,
    });
    expect(job.reason).toContain('provision_failed: gone');
    await expect(
      generationJobService.startFirstBuildGeneration({
        workspaceId: r.workspaceId,
        projectId: r.projectId,
        projectRepositoryId: r.repositoryId,
        idea: 'x',
        gatewayToken: 'g',
      }),
    ).rejects.toMatchObject({ code: 'already_generated' });
  });

  it('records the repository unverified when its head cannot be read', async () => {
    const r = await makeRepository();
    const { job } = await runJob(r, async () => {
      mode.head = new Error('GitHub is down');
    });
    expect(job).toMatchObject({
      status: 'failed',
      repositoryState: 'unverified',
      repositoryHeadSha: null,
    });
    expect(job.reason).toContain('the container ended (job_completed)');
  });
});

describe('the handler and the terminal write', () => {
  it('appends reading_idea once however many passes the queue makes, and boots no second container', async () => {
    const r = await makeRepository();
    const first = await runJob(r);
    const again = seen.events[0]!.data as never;
    await generationJobService.runGenerationJob('queue-run', again, { steps: first.steps });
    const events = await withWorkspaceServiceContext(r.workspaceId, (tx) =>
      listGenerationStageEvents(first.generationJobId, {}, tx),
    );
    expect(events.filter((e) => e.stage === 'reading_idea')).toHaveLength(1);
    expect(seen.boots).toHaveLength(1);
    expect(hostedAgentContainerService.boot).toHaveBeenCalledTimes(1);
  });

  it('hands advance the booted session and the queue step seam', async () => {
    const r = await makeRepository();
    const started = await startJob(r);
    const advance = vi.spyOn(hostedAgentContainerService, 'advance').mockResolvedValue(SETTLED);
    const steps = memoSteps();
    await generationJobService.runGenerationJob('queue-run', seen.events[0]!.data as never, {
      steps,
    });
    const [runId, request, options] = advance.mock.calls[0]!;
    expect(runId).toBe('queue-run');
    expect(request).toMatchObject({ runId: started.generationJobId, dispatchRunId: null, env: {} });
    expect(options?.steps).toBe(steps);
    expect(options?.booted).toEqual((seen.events[0]!.data as { session: unknown }).session);
  });

  it('writes the terminal state once: a second settle changes nothing and appends no second finishing event', async () => {
    const r = await makeRepository();
    const { generationJobId, events, job } = await runJob(r);
    const again = await generationJobService.settleJob(r.workspaceId, generationJobId, 'late');
    expect(again).toBe(job.status);
    const after = await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } });
    expect(after.endedAt).toEqual(job.endedAt);
    expect(events.filter((e) => e.stage === 'finishing')).toHaveLength(1);
    expect(await generationJobService.settleJob(r.workspaceId, 'no-such-job', 'x')).toBeNull();
  });

  it('refuses a report that arrives after the job ended, and a stage it does not own', async () => {
    const r = await makeRepository();
    const { generationJobId, reportToken } = await runJob(r);
    await expect(
      report(r, generationJobId, reportToken, { kind: 'stage', stage: 'writing_schema' }),
    ).rejects.toMatchObject({ code: 'job_not_running' });
    const live = await startJob(r);
    await expect(
      report(r, live.generationJobId, live.reportToken, { kind: 'stage', stage: 'finishing' }),
    ).rejects.toMatchObject({ code: 'report_invalid' });
    await expect(
      report(r, live.generationJobId, live.reportToken, { kind: 'stage', stage: 'reading_idea' }),
    ).rejects.toBeInstanceOf(GenerationReportRejectedError);
  });
});

describe('the report contents', () => {
  const live = async () => {
    const r = await makeRepository();
    const started = await startJob(r);
    return { r, ...started };
  };

  it('refuses an empty refused-path list, and a result without a commit', async () => {
    const { r, generationJobId, reportToken } = await live();
    await expect(
      report(r, generationJobId, reportToken, { kind: 'refused_paths', paths: [] }),
    ).rejects.toMatchObject({ code: 'report_invalid' });
    await expect(
      report(r, generationJobId, reportToken, { kind: 'refused_paths', paths: [''] }),
    ).rejects.toMatchObject({ code: 'report_invalid' });
    await expect(
      report(r, generationJobId, reportToken, {
        kind: 'result',
        outcome: 'succeeded',
        useCase: 'internal_tool',
        commitSha: '',
        entities,
        screens,
        hasMultipleDestinations: false,
      }),
    ).rejects.toMatchObject({ code: 'report_invalid' });
    await expect(
      report(r, generationJobId, reportToken, {
        kind: 'result',
        outcome: 'succeeded',
        useCase: 'internal_tool',
        commitSha: 'abc',
        entities,
        screens,
        hasMultipleDestinations: 'yes' as never,
      }),
    ).rejects.toMatchObject({ code: 'report_invalid' });
    const row = await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } });
    expect(row).toMatchObject({ commitSha: null, refusedPaths: [] });
  });

  it('refuses entries outside the manifest contract, writing neither a manifest nor a commit', async () => {
    const { r, generationJobId, reportToken } = await live();
    await expect(
      report(r, generationJobId, reportToken, {
        kind: 'result',
        outcome: 'succeeded',
        useCase: 'internal_tool',
        commitSha: 'abc',
        entities: [{ id: '', name: 'x', filePath: 'y' }],
        screens,
        hasMultipleDestinations: false,
      }),
    ).rejects.toMatchObject({ code: 'report_invalid' });
    expect(await adminDb.generationManifest.count()).toBe(0);
    expect(
      (await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } })).commitSha,
    ).toBeNull();
  });

  it('refuses a result for a repository that already has a manifest', async () => {
    const { r, generationJobId, reportToken } = await live();
    await report(r, generationJobId, reportToken, SUCCESS);
    await expect(report(r, generationJobId, reportToken, SUCCESS)).rejects.toMatchObject({
      code: 'report_invalid',
      reason: expect.stringContaining('change request'),
    });
  });

  it('rethrows a manifest failure that is not a refusal, writing nothing to the job row', async () => {
    const { r, generationJobId, reportToken } = await live();
    const { generationManifestService } = await import('@/lib/services/generationManifestService');
    vi.spyOn(generationManifestService, 'recordManifest').mockRejectedValue(
      new Error('manifest store down'),
    );
    await expect(report(r, generationJobId, reportToken, SUCCESS)).rejects.toThrow(
      'manifest store down',
    );
    expect(
      (await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } })).commitSha,
    ).toBeNull();
  });

  it('refuses a result for another use case, and a failed result without a reason', async () => {
    const { r, generationJobId, reportToken } = await live();
    await expect(
      report(r, generationJobId, reportToken, { ...SUCCESS, useCase: 'other_case' } as Report),
    ).rejects.toMatchObject({ code: 'report_invalid' });
    await expect(
      report(r, generationJobId, reportToken, { kind: 'result', outcome: 'failed', reason: '' }),
    ).rejects.toMatchObject({ code: 'report_invalid' });
    expect(await adminDb.generationManifest.count()).toBe(0);
  });

  it('stores the container reason on a failed result', async () => {
    const { r, generationJobId, reportToken } = await live();
    await report(r, generationJobId, reportToken, {
      kind: 'result',
      outcome: 'failed',
      reason: 'the model returned no domain',
    });
    const row = await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } });
    expect(row.reason).toContain('the model returned no domain');
  });

  it('refuses a bad token, an unknown job and a job that is not running', async () => {
    const { r, generationJobId, reportToken } = await live();
    await expect(
      generationJobService.authenticateReport(generationJobId, r.workspaceId, 'wrong'),
    ).rejects.toMatchObject({ code: 'token_invalid' });
    await expect(
      generationJobService.authenticateReport(generationJobId, r.workspaceId, null),
    ).rejects.toMatchObject({ code: 'token_invalid' });
    await expect(
      generationJobService.authenticateReport('nope', r.workspaceId, reportToken),
    ).rejects.toMatchObject({ code: 'job_not_found' });
    await adminDb.generationJob.update({
      where: { id: generationJobId },
      data: { status: 'queued' },
    });
    await expect(
      generationJobService.authenticateReport(generationJobId, r.workspaceId, reportToken),
    ).rejects.toMatchObject({ code: 'job_not_running' });
  });

  it('applies no report to a job that ended between the check and the write', async () => {
    const { r, generationJobId, reportToken } = await live();
    const job = await generationJobService.authenticateReport(
      generationJobId,
      r.workspaceId,
      reportToken,
    );
    await adminDb.generationJob.update({
      where: { id: generationJobId },
      data: { status: 'failed' },
    });
    await expect(
      generationJobService.acceptReport(job, { kind: 'stage', stage: 'writing_schema' }),
    ).rejects.toMatchObject({ code: 'job_not_running' });
    await expect(
      generationJobService.acceptReport(job, { kind: 'refused_paths', paths: ['a'] }),
    ).rejects.toMatchObject({ code: 'job_not_running' });
    await expect(
      generationJobService.acceptReport(job, {
        kind: 'result',
        outcome: 'no_credit',
        reason: 'no credit',
      }),
    ).rejects.toMatchObject({ code: 'job_not_running' });
  });
});

describe('the generation/first-build job definition', () => {
  it('is registered with no retry and one supervision per job, and hands the handler the queue step seam', async () => {
    const { engineJob } = await import('@/lib/jobs/engine/registry');
    await import('@/lib/jobs/definitions/generationFirstBuild');
    const job = engineJob('generation/first-build')!;
    expect(job).toBeDefined();
    const runGenerationJob = vi.fn(async () => ({ outcome: 'teardown_failed', detail: 'x' }));
    const calls: string[] = [];
    const step = {
      run: async <T>(id: string, fn: () => T | Promise<T>): Promise<T> => {
        calls.push(id);
        return fn();
      },
    };
    const data = {
      workspaceId: 'w',
      generationJobId: 'j',
      session: {},
      idempotencyKey: 'generation-job:j',
    };
    await job.handler(
      { event: { name: 'generation/first-build', data }, runId: 'run-1', step } as never,
      { generationJob: { runGenerationJob } } as never,
    );
    expect(runGenerationJob).toHaveBeenCalledTimes(1);
    const [runId, payload, options] = runGenerationJob.mock.calls[0] as unknown as [
      string,
      unknown,
      { steps: { run: (id: string, fn: () => unknown) => Promise<unknown> } },
    ];
    expect(runId).toBe('run-1');
    expect(payload).toEqual(data);
    await options.steps.run('a-step', () => 1);
    expect(calls).toEqual(['a-step']);
  });
});
