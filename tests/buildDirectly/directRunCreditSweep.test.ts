// MOTIR-13657 — when a run's credits are read: as its job starts, after its settle and its
// pre-run failure have committed, and on `system.direct-run-credit-sweep`. Real Postgres; the
// gateway's debit is a stub, and the container, the git host and the queue are recorded ones.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: vi.fn(async () => undefined),
}));
vi.mock('@/lib/github/runGitCredential', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/runGitCredential')>()),
  mintRepositoryCredential: async () => ({
    repository: 'acme/app',
    token: 'ghs_write',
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
vi.mock('@/lib/gateway/appKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/appKeyClient')>()),
  readGatewayAppKeyRunDebit: vi.fn(),
}));

import { db } from '@/lib/db';
import { readGatewayAppKeyRunDebit } from '@/lib/gateway/appKeyClient';
import { GatewayAppKeyUnavailableError } from '@/lib/gateway/errors';
import {
  DIRECT_RUN_CREDIT_SWEEP_CRON,
  directRunCreditSweep,
} from '@/lib/jobs/definitions/directRunCreditSweep';
import { jobDefinitions } from '@/lib/jobs/registry';
import { SUB_HOURLY_CADENCE } from '@/lib/jobs/schedules';
import { jobServices } from '@/lib/jobs/services';
import { generationJobRepository } from '@/lib/repositories/generationJobRepository';
import { directBuildDeployTriggerService } from '@/lib/services/directBuildDeployTriggerService';
import { directChangeService } from '@/lib/services/directChangeService';
import { directRunCreditRepository } from '@/lib/repositories/directRunCreditRepository';
import { directRunCreditService } from '@/lib/services/directRunCreditService';
import { directRunCreditSweepService } from '@/lib/services/directRunCreditSweepService';
import { generationJobService } from '@/lib/services/generationJobService';
import {
  installServiceSpies,
  makeChangeApp,
  mode,
  resetSeams,
  startChange,
  startJob,
  type TestRepository,
} from '../generationJob/jobFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

const KEY_REF = 7;
const gateway = vi.mocked(readGatewayAppKeyRunDebit);
const debits = (debitedQuota: number) =>
  gateway.mockResolvedValue({ keyId: KEY_REF, debitedQuota });
const down = () => gateway.mockRejectedValue(new GatewayAppKeyUnavailableError('down'));

let app: TestRepository;

/** An app whose build record holds a key. Its first build may still be started. */
async function makeApp(identifier: string, manifest: boolean): Promise<TestRepository> {
  const made = await makeChangeApp(identifier, { manifest });
  await adminDb.buildRecord.updateMany({
    where: { projectId: made.projectId },
    data: { gatewayKeyRef: KEY_REF },
  });
  return made;
}

const rowOf = (generationJobId: string) =>
  adminDb.directRunCredit.findUnique({ where: { generationJobId } });
const settle = (r: TestRepository, jobId: string) =>
  generationJobService.settleJob(r.workspaceId, jobId, 'the container ended');
/** The job started long enough ago to hold a whole second. */
const backdate = (id: string) =>
  adminDb.generationJob.update({
    where: { id },
    data: { startedAt: new Date(Date.now() - 60_000) },
  });

/** One fire of the scheduled job, through its real handler and service bag. */
async function fire() {
  const run = vi.fn(async (_id: string, fn: () => unknown) => fn());
  const ctx = { step: { run } } as unknown as Parameters<typeof directRunCreditSweep.handler>[0];
  const result = await directRunCreditSweep.handler(ctx, jobServices);
  return { result, steps: run.mock.calls.map(([id]) => id) };
}

beforeEach(async () => {
  await truncateAuthTables();
  vi.clearAllMocks();
  resetSeams();
  installServiceSpies();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(directBuildDeployTriggerService, 'prepareForSettle').mockResolvedValue(null as never);
  app = await makeApp('AAA', false);
  debits(500_000);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a run through its job', () => {
  it('a first build has a row before its container boots and a fixed figure once it settles', async () => {
    const { generationJobId: id } = await startJob(app);
    expect(await rowOf(id)).toMatchObject({
      runKind: 'first_build',
      gatewayKeyRef: KEY_REF,
      hostingUseCase: 'internal_tool',
      outcome: null,
      isFinal: false,
    });
    // Nothing can have been spent yet, so nothing is asked.
    expect(gateway).not.toHaveBeenCalled();
    await backdate(id);
    await settle(app, id);
    expect(await rowOf(id)).toMatchObject({ outcome: 'failed', isFinal: true, creditsSpent: 360 });
  });

  it('a change has a row of its own, fixed as it settles and copied to its record', async () => {
    const built = await makeApp('BBB', true);
    const { generationJobId: id, changeRecordId } = await startChange(built);
    expect(await rowOf(id)).toMatchObject({ runKind: 'change', isFinal: false });
    await backdate(id);
    await adminDb.generationJob.update({ where: { id }, data: { noCredit: true } });
    expect(await settle(built, id)).toBe('stopped_for_no_credit');
    expect(await rowOf(id)).toMatchObject({ outcome: 'stopped_for_no_credit', creditsSpent: 360 });
    const record = await adminDb.directChange.findUnique({ where: { id: changeRecordId } });
    expect(record).toMatchObject({ outcome: 'stopped_for_no_credit', creditsSpent: 360 });
  });

  it('a boot that fails ends the run at a final zero with no gateway read', async () => {
    mode.boot = 'admission_deferred';
    const { generationJobId: id } = await startJob(app);
    expect(await rowOf(id)).toMatchObject({ outcome: 'failed', isFinal: true, creditsSpent: 0 });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('reads before the terminal write and again once it has committed, naming the run and nothing else', async () => {
    const { generationJobId: id } = await startJob(app);
    const calls: unknown[] = [];
    vi.spyOn(directRunCreditService, 'recordRunCredit').mockImplementation(async (input) => {
      const job = await adminDb.generationJob.findUniqueOrThrow({ where: { id } });
      calls.push({ input, ended: job.endedAt !== null });
      throw new Error('the database went away');
    });
    expect(await settle(app, id)).toBe('failed');
    // The first brings the figure up to date before a page can read the end; the second fixes it.
    const input = { workspaceId: app.workspaceId, generationJobId: id };
    expect(calls).toEqual([
      { input, ended: false },
      { input, ended: true },
    ]);
    expect((await adminDb.generationJob.findUniqueOrThrow({ where: { id } })).status).toBe(
      'failed',
    );
    // A second settle finds the job ended and reads nothing.
    await settle(app, id);
    expect(calls).toHaveLength(2);
  });

  it('a request refused before any job has no run', async () => {
    const built = await makeApp('BBB', true);
    await directChangeService.recordRefusedChange({
      workspaceId: built.workspaceId,
      projectId: built.projectId,
      projectRepositoryId: built.repositoryId,
      requestedByUserId: built.fx.ownerId,
      changeText: 'Add a map.',
      refusalCode: 'no_credit',
    });
    expect((await fire()).result).toMatchObject({ selected: 0 });
    expect(await adminDb.directRunCredit.count()).toBe(0);
    expect(await adminDb.directChange.findFirst()).toMatchObject({ creditsSpent: 0 });
  });
});

describe('the sweep', () => {
  it('raises a live run on each fire, and moves nothing when the debit has not', async () => {
    const { generationJobId: id } = await startJob(app);
    await backdate(id);
    expect(await fire()).toEqual({
      result: { selected: 1, recorded: 1, unchanged: 0, unread: 0, failed: 0 },
      steps: ['list-direct-runs-for-credit', `direct-run-credit:${id}`],
    });
    expect(await rowOf(id)).toMatchObject({ creditsSpent: 360, isFinal: false });
    const before = await rowOf(id);
    expect((await fire()).result).toMatchObject({ unchanged: 1 });
    debits(1);
    expect((await fire()).result).toMatchObject({ unchanged: 1 });
    expect(await rowOf(id)).toEqual(before);
  });

  it('finishes a run whose settle was not read, then leaves it alone', async () => {
    const { generationJobId: id } = await startJob(app);
    await backdate(id);
    down();
    await settle(app, id);
    expect(await rowOf(id)).toMatchObject({ outcome: null, isFinal: false });
    expect((await fire()).result).toMatchObject({ selected: 1, unread: 1 });
    debits(500_000);
    expect((await fire()).result).toMatchObject({ selected: 1, recorded: 1 });
    expect(await rowOf(id)).toMatchObject({ outcome: 'failed', isFinal: true, creditsSpent: 360 });
    expect((await fire()).result).toMatchObject({ selected: 0 });
  });

  it('finds an ended run that has no row at all', async () => {
    const { generationJobId: id } = await startJob(app);
    await backdate(id);
    down();
    await settle(app, id);
    await adminDb.directRunCredit.deleteMany();
    debits(500_000);
    expect((await fire()).result).toMatchObject({ selected: 1, recorded: 1 });
    expect(await rowOf(id)).toMatchObject({ isFinal: true, creditsSpent: 360 });
  });

  it('one failing run and one unreadable workspace stop no other', async () => {
    const other = await makeApp('BBB', false);
    const third = await makeApp('CCC', false);
    const [bad, good, hidden] = [
      (await startJob(app)).generationJobId,
      (await startJob(other)).generationJobId,
      (await startJob(third)).generationJobId,
    ];
    for (const id of [bad, good, hidden]) await backdate(id);
    const find = directRunCreditRepository.findByGenerationJobId.bind(directRunCreditRepository);
    vi.spyOn(directRunCreditRepository, 'findByGenerationJobId').mockImplementation((id, tx) => {
      if (id === bad) throw new Error('down');
      return find(id, tx);
    });
    const list = generationJobRepository.listIdsWithoutFinalRunCredit.bind(generationJobRepository);
    vi.spyOn(generationJobRepository, 'listIdsWithoutFinalRunCredit').mockImplementation(
      (workspaceId, tx) => {
        if (workspaceId === third.workspaceId) throw new Error('down');
        return list(workspaceId, tx);
      },
    );
    expect((await fire()).result).toEqual({
      selected: 2,
      recorded: 1,
      unchanged: 0,
      unread: 0,
      failed: 1,
    });
    expect(await rowOf(good)).toMatchObject({ creditsSpent: 360 });
    for (const id of [bad, hidden]) expect(await rowOf(id)).toMatchObject({ creditsSpent: 0 });
    // Everything logged is an id or a name.
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('down');
  });

  it('does not select a job no build is behind, and answers one whose build has gone', async () => {
    const { generationJobId: id } = await startJob(app);
    await adminDb.buildRecord.deleteMany();
    expect(await directRunCreditSweepService.listDue()).toEqual([]);
    expect(
      await directRunCreditSweepService.recordOne({
        workspaceId: app.workspaceId,
        generationJobId: id,
      }),
    ).toEqual({ outcome: 'unchanged' });
  });

  it('is registered on the five-minute cadence, replayable, with its service in the bag', () => {
    expect(jobDefinitions).toContain(directRunCreditSweep);
    expect(directRunCreditSweep).toMatchObject({
      id: 'system.direct-run-credit-sweep',
      cron: DIRECT_RUN_CREDIT_SWEEP_CRON,
      catchUp: 'latest',
      retryPolicy: 'idempotent',
    });
    expect(DIRECT_RUN_CREDIT_SWEEP_CRON).toBe(SUB_HOURLY_CADENCE);
    expect(jobServices.directRunCreditSweep).toBe(directRunCreditSweepService);
  });
});
