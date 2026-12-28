// MOTIR-13656 — recording what one build-directly run cost: the run's facts resolved from its
// own records, a live figure that only rises, a final one that never moves, and a gateway
// that does not answer. Real Postgres; the gateway read and the builder's standing are stubbed.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/gateway/appKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/appKeyClient')>()),
  readGatewayAppKeyRunDebit: vi.fn(),
}));
vi.mock('@/lib/hosting/buildDirectlyLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hosting/buildDirectlyLimits')>()),
  limitsFor: vi.fn(),
}));

import { creditsFromAppQuota } from '@/lib/appSurface/appCredits';
import { DirectChangeError } from '@/lib/buildDirectly/errors';
import { db } from '@/lib/db';
import { readGatewayAppKeyRunDebit } from '@/lib/gateway/appKeyClient';
import {
  GatewayAppKeyConfigError,
  GatewayAppKeyInvalidInputError,
  GatewayAppKeyRefusedError,
  GatewayAppKeyUnavailableError,
} from '@/lib/gateway/errors';
import { limitsFor, type BuildDirectlyStanding } from '@/lib/hosting/buildDirectlyLimits';
import { directChangeService } from '@/lib/services/directChangeService';
import { directRunCreditService } from '@/lib/services/directRunCreditService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { seedBuild, seedBuildProject, seedJob, seedRepository } from './buildProgressFixtures';

const KEY_REF = 7;
const STARTED = new Date('2026-12-01T10:00:00.000Z');
const ENDED = new Date('2026-12-01T10:05:00.000Z');
const gateway = vi.mocked(readGatewayAppKeyRunDebit);
const standing = vi.mocked(limitsFor);

let o: Awaited<ReturnType<typeof makeWorkItemFixture>>;

const debits = (debitedQuota: number) =>
  gateway.mockResolvedValue({ keyId: KEY_REF, debitedQuota });
const stands = (value: BuildDirectlyStanding) =>
  standing.mockResolvedValue({ standing: value } as Awaited<ReturnType<typeof limitsFor>>);
const record = (generationJobId: string, workspaceId = o.workspaceId) =>
  directRunCreditService.recordRunCredit({ workspaceId, generationJobId });
const rowOf = (generationJobId: string) =>
  adminDb.directRunCredit.findUnique({ where: { generationJobId } });
const endJob = (id: string, status: 'succeeded' | 'failed' | 'stopped_for_no_credit') =>
  adminDb.generationJob.update({ where: { id }, data: { status, endedAt: ENDED } });

/** A launched build with a key, and its first build's job. */
async function firstBuild(
  job: Parameters<typeof seedJob>[1] = {},
  build: { named?: boolean; key?: number | null } = {},
) {
  const repositoryId = await seedRepository(o);
  const jobId = await seedJob(o, { status: 'running', startedAt: STARTED, ...job, repositoryId });
  const buildId = await seedBuild(o, {
    repositoryId,
    generationJobId: build.named === false ? null : jobId,
  });
  await adminDb.buildRecord.update({
    where: { id: buildId },
    data: {
      gatewayKeyRef: build.key === undefined ? KEY_REF : build.key,
      hostingUseCase: 'internal_tool',
    },
  });
  return { repositoryId, jobId, buildId };
}

/** One change of an app, with its running job attached. */
async function change(app: { repositoryId: string }) {
  const { changeRecordId } = await directChangeService.recordConfirmedChange({
    workspaceId: o.workspaceId,
    projectId: o.projectId,
    projectRepositoryId: app.repositoryId,
    requestedByUserId: o.ownerId,
    changeText: 'Add a due date.',
  });
  const jobId = await seedJob(o, {
    status: 'running',
    startedAt: STARTED,
    mode: 'change',
    repositoryId: app.repositoryId,
  });
  await directChangeService.attachChangeJob(changeRecordId, jobId, { workspaceId: o.workspaceId });
  const spent = async () =>
    (await adminDb.directChange.findUniqueOrThrow({ where: { id: changeRecordId } })).creditsSpent;
  return { changeRecordId, jobId, spent };
}

beforeEach(async () => {
  await truncateAuthTables();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  o = await makeWorkItemFixture({ name: 'Acme', identifier: 'ACME' });
  debits(1_500_000);
  stands('free');
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a run that is still going', () => {
  it('opens the first build’s row from its own records, with the gateway’s debit in credits', async () => {
    const { jobId, buildId } = await firstBuild();
    expect(await record(jobId)).toEqual({
      credits: 1080,
      final: false,
      changed: true,
      state: 'recorded',
    });
    expect(await rowOf(jobId)).toMatchObject({
      workspaceId: o.workspaceId,
      buildRecordId: buildId,
      runKind: 'first_build',
      hostingUseCase: 'internal_tool',
      segment: 'free',
      outcome: null,
      gatewayKeyRef: KEY_REF,
      creditsSpent: creditsFromAppQuota(1_500_000),
      isFinal: false,
    });
    expect(gateway).toHaveBeenCalledExactlyOnceWith(KEY_REF, { from: STARTED, to: null });
    expect(standing).toHaveBeenCalledExactlyOnceWith({
      userId: o.ownerId,
      workspaceId: o.workspaceId,
    });
  });

  it('raises the figure on a higher reading and never lowers it', async () => {
    const { jobId } = await firstBuild();
    await record(jobId);
    debits(3_000_000);
    expect(await record(jobId)).toMatchObject({ credits: 2160, changed: true, state: 'recorded' });
    const before = await rowOf(jobId);
    for (const lower of [3_000_000, 1_000]) {
      debits(lower);
      expect(await record(jobId)).toEqual({
        credits: 2160,
        final: false,
        changed: false,
        state: 'unchanged',
      });
    }
    expect(await rowOf(jobId)).toEqual(before);
  });

  it('keeps the first standing written, whatever the builder becomes', async () => {
    const { jobId } = await firstBuild();
    stands('unknown');
    await record(jobId);
    stands('paying');
    debits(9_000_000);
    await record(jobId);
    expect(await rowOf(jobId)).toMatchObject({ segment: 'unknown' });
    expect(standing).toHaveBeenCalledTimes(1);
  });

  it('records a change on a row of its own and leaves the first build’s alone', async () => {
    const app = await firstBuild();
    await record(app.jobId);
    const first = await rowOf(app.jobId);
    const { jobId, spent } = await change(app);
    debits(500_000);
    expect(await record(jobId)).toMatchObject({ credits: 360, final: false });
    expect(await rowOf(jobId)).toMatchObject({ runKind: 'change', buildRecordId: app.buildId });
    expect(await rowOf(app.jobId)).toEqual(first);
    // A figure that can still grow never reaches the Change history.
    expect(await spent()).toBeNull();
  });
});

describe('a run that has ended', () => {
  it.each(['succeeded', 'failed', 'stopped_for_no_credit'] as const)(
    '%s writes the outcome, fixes the figure and is never read again',
    async (status) => {
      const { jobId } = await firstBuild();
      await record(jobId);
      await endJob(jobId, status);
      debits(3_000_000);
      expect(await record(jobId)).toEqual({
        credits: 2160,
        final: true,
        changed: true,
        state: 'recorded',
      });
      expect(gateway).toHaveBeenLastCalledWith(KEY_REF, { from: STARTED, to: ENDED });
      const settled = await rowOf(jobId);
      expect(settled).toMatchObject({ outcome: status, isFinal: true, creditsSpent: 2160 });

      gateway.mockClear();
      debits(9_000_000);
      expect(await record(jobId)).toEqual({
        credits: 2160,
        final: true,
        changed: false,
        state: 'unchanged',
      });
      expect(gateway).not.toHaveBeenCalled();
      expect(await rowOf(jobId)).toEqual(settled);
    },
  );

  it('a change writes its fixed figure on the change record', async () => {
    const app = await firstBuild();
    const { jobId, spent } = await change(app);
    await endJob(jobId, 'succeeded');
    expect(await record(jobId)).toMatchObject({ credits: 1080, final: true });
    expect(await spent()).toBe(1080);
  });

  it('a change record that already holds a figure keeps it', async () => {
    const app = await firstBuild();
    const { jobId, changeRecordId, spent } = await change(app);
    await adminDb.directChange.update({ where: { id: changeRecordId }, data: { creditsSpent: 3 } });
    await endJob(jobId, 'failed');
    expect(await record(jobId)).toMatchObject({ credits: 1080, final: true });
    expect(await spent()).toBe(3);
  });

  it('the row is not settled when the change record’s write does not land', async () => {
    const app = await firstBuild();
    const { jobId, spent } = await change(app);
    await endJob(jobId, 'succeeded');
    vi.spyOn(directChangeService, 'recordChangeCredits').mockRejectedValueOnce(
      new DirectChangeError('change_not_found'),
    );
    await expect(record(jobId)).rejects.toBeInstanceOf(DirectChangeError);
    expect(await rowOf(jobId)).toBeNull();
    expect(await spent()).toBeNull();
    expect(await record(jobId)).toMatchObject({ final: true });
    expect(await spent()).toBe(1080);
  });
});

describe('a run that spent nothing the gateway could tell', () => {
  it('a build with no key records zero with no gateway read', async () => {
    const { jobId } = await firstBuild({ status: 'failed', endedAt: ENDED }, { key: null });
    expect(await record(jobId)).toMatchObject({ credits: 0, final: true, state: 'recorded' });
    expect(await rowOf(jobId)).toMatchObject({ gatewayKeyRef: null, creditsSpent: 0 });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('a boot that failed before the launch named its job resolves the build by its repository', async () => {
    const { jobId, buildId } = await firstBuild(
      { status: 'failed', startedAt: null, endedAt: ENDED },
      { named: false },
    );
    // A later build of the same project is not this run's.
    await seedBuild(o, { repositoryId: await seedRepository(o) });
    expect(await record(jobId)).toMatchObject({ credits: 0, final: true });
    expect(await rowOf(jobId)).toMatchObject({ buildRecordId: buildId, outcome: 'failed' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('a job that ended the moment it started has no stretch of time to ask about', async () => {
    const { jobId } = await firstBuild({ status: 'failed', endedAt: STARTED });
    expect(await record(jobId)).toMatchObject({ credits: 0, final: true });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('a build with no use case of its own takes its job’s', async () => {
    const { jobId, buildId } = await firstBuild();
    await adminDb.buildRecord.update({ where: { id: buildId }, data: { hostingUseCase: null } });
    await record(jobId);
    expect(await rowOf(jobId)).toMatchObject({ hostingUseCase: 'mvp' });
  });
});

describe('a job that is no run here', () => {
  it.each(['no build', 'no such job', 'another workspace'])('%s writes nothing', async (which) => {
    const { jobId } = await firstBuild();
    const other = await makeWorkItemFixture({ name: 'Other', identifier: 'OTHR' });
    const bare = await seedBuildProject(o, 'BARE');
    const id = which === 'no build' ? await seedJob(bare) : which === 'no such job' ? 'x' : jobId;
    expect(await record(id, which === 'another workspace' ? other.workspaceId : undefined)).toEqual(
      { credits: 0, final: false, changed: false, state: 'not_a_directly_built_run' },
    );
    expect(await adminDb.directRunCredit.count()).toBe(0);
    expect(gateway).not.toHaveBeenCalled();
  });
});

describe('a gateway that does not answer', () => {
  it.each([
    ['invalid input', new GatewayAppKeyInvalidInputError('bad')],
    ['no configuration', new GatewayAppKeyConfigError('unset')],
    ['a refusal', new GatewayAppKeyRefusedError(404, 'app_key_not_found', 'no')],
    ['an outage', new GatewayAppKeyUnavailableError('down')],
  ])('%s leaves the stored figure and answers so', async (_name, error) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const app = await firstBuild();
    const { jobId, spent } = await change(app);
    gateway.mockRejectedValueOnce(error);
    expect(await record(jobId)).toEqual({
      credits: 0,
      final: false,
      changed: false,
      state: 'gateway_unavailable',
    });
    expect(await rowOf(jobId)).toBeNull();

    await record(jobId);
    const before = await rowOf(jobId);
    await endJob(jobId, 'succeeded');
    gateway.mockRejectedValueOnce(error);
    expect(await record(jobId)).toEqual({
      credits: 1080,
      final: false,
      changed: false,
      state: 'gateway_unavailable',
    });
    expect(await rowOf(jobId)).toEqual(before);
    expect(await spent()).toBeNull();
    // The log names the run and the kind of failure, never the gateway's words.
    expect(warn).toHaveBeenLastCalledWith(expect.any(String), {
      workspaceId: o.workspaceId,
      runCreditId: before!.id,
      generationJobId: jobId,
      error: error instanceof GatewayAppKeyRefusedError ? error.code : error.name,
    });

    // A later reading finishes the run.
    expect(await record(jobId)).toMatchObject({ final: true, state: 'recorded' });
  });

  it('a fault that is not the gateway’s is not taken for one', async () => {
    const { jobId } = await firstBuild();
    gateway.mockRejectedValueOnce(new RangeError('bug'));
    await expect(record(jobId)).rejects.toBeInstanceOf(RangeError);
  });

  it('the reading beside a job’s own work answers any fault, and logs ids and a name', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { jobId } = await firstBuild();
    const input = { workspaceId: o.workspaceId, generationJobId: jobId };
    for (const [thrown, logged] of [
      [new RangeError('bug'), 'RangeError'],
      ['odd', 'unknown'],
    ] as const) {
      gateway.mockRejectedValueOnce(thrown);
      expect(await directRunCreditService.tryRecordRunCredit(input)).toBe('failed');
      expect(error).toHaveBeenLastCalledWith(expect.any(String), { ...input, error: logged });
    }
    expect(await directRunCreditService.tryRecordRunCredit(input)).toBe('recorded');
  });
});

describe('two readings at once', () => {
  it('leave one row at the higher figure, and neither throws', async () => {
    const { jobId } = await firstBuild();
    gateway
      .mockResolvedValueOnce({ keyId: KEY_REF, debitedQuota: 3_000_000 })
      .mockResolvedValueOnce({ keyId: KEY_REF, debitedQuota: 1_500_000 });
    const answers = await Promise.all([record(jobId), record(jobId)]);
    expect(answers.every((a) => a.state !== 'gateway_unavailable')).toBe(true);
    expect(await adminDb.directRunCredit.count()).toBe(1);
    expect(await rowOf(jobId)).toMatchObject({ creditsSpent: 2160, isFinal: false });
  });

  it('settle an ended change once', async () => {
    const app = await firstBuild();
    const { jobId, spent } = await change(app);
    await endJob(jobId, 'succeeded');
    const answers = await Promise.all([record(jobId), record(jobId), record(jobId)]);
    expect(answers.filter((a) => a.changed)).toHaveLength(1);
    expect(answers.every((a) => a.final && a.credits === 1080)).toBe(true);
    expect(await spent()).toBe(1080);
  });
});
