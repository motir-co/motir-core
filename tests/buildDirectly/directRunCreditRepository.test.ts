// MOTIR-13654 — the run-credit table and its repository against real Postgres: the catalog
// the migration leaves, one row per generation job, the guarded raise and settle, the
// workspace policy as the runtime role, and the read-only system arm.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DirectRunCreditOutcome, DirectRunCreditSegment } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import {
  directRunCreditRepository as repo,
  type DirectRunCreditInsert,
} from '@/lib/repositories/directRunCreditRepository';
import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { RLS_DENIAL, isRlsDenial } from '../helpers/sqlstate';
import { armedTables, rlsEnabledTables } from '../rls/policyArms';
import { seedBuild, type BuildOwner } from './buildProgressFixtures';

interface Build extends BuildOwner {
  buildId: string;
}

async function makeBuild(identifier: string): Promise<Build> {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  return { ...fx, buildId: await seedBuild(fx) };
}

let app: Build;

beforeEach(async () => {
  await truncateAuthTables();
  app = await makeBuild('AAA');
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const insertOf = (
  build: Build,
  generationJobId: string,
  over: Partial<DirectRunCreditInsert> = {},
): DirectRunCreditInsert => ({
  workspaceId: build.workspaceId,
  buildRecordId: build.buildId,
  runKind: 'first_build',
  generationJobId,
  hostingUseCase: 'mvp',
  segment: 'free',
  gatewayKeyRef: 7,
  ...over,
});

const inWs = <T>(
  build: Build,
  fn: Parameters<typeof withWorkspaceServiceContext<T>>[1],
): Promise<T> => withWorkspaceServiceContext(build.workspaceId, fn);

/** Write one live run and answer its id. */
async function liveRun(build: Build, jobId: string): Promise<string> {
  await inWs(build, (tx) => repo.createIfAbsent(insertOf(build, jobId), tx));
  return (await adminDb.directRunCredit.findUniqueOrThrow({ where: { generationJobId: jobId } }))
    .id;
}
const stored = (id: string) => adminDb.directRunCredit.findUniqueOrThrow({ where: { id } });

describe('the table', () => {
  it('has the columns the run needs, none for a key value, and no word a run must not carry', async () => {
    const columns = await adminDb.$queryRaw<{ name: string; nullable: string }[]>`
      SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns
       WHERE table_name = 'direct_run_credit' ORDER BY ordinal_position`;
    expect(columns.map((c) => `${c.name}${c.nullable === 'YES' ? '?' : ''}`)).toEqual([
      'id',
      'workspace_id',
      'build_record_id',
      'run_kind',
      'generation_job_id',
      'hosting_use_case',
      'segment',
      'outcome?',
      'gateway_key_ref?',
      'credits_spent',
      'is_final',
      'created_at',
      'updated_at',
    ]);
    expect(Object.values(DirectRunCreditSegment)).toEqual(['free', 'paying', 'member', 'unknown']);
    expect(Object.values(DirectRunCreditOutcome)).toEqual([
      'succeeded',
      'failed',
      'stopped_for_no_credit',
      'stopped',
    ]);
  });

  it('forces row security with the workspace policy and a system arm that only reads', async () => {
    expect((await rlsEnabledTables()).has('direct_run_credit')).toBe(true);
    expect((await armedTables('app.workspace_id')).has('direct_run_credit')).toBe(true);
    const forced = await adminDb.$queryRaw<{ relname: string }[]>`
      SELECT relname FROM pg_class WHERE relname = 'direct_run_credit' AND relforcerowsecurity`;
    expect(forced).toHaveLength(1);
    const policies = await adminDb.$queryRaw<
      { policyname: string; cmd: string; qual: string; with_check: string | null }[]
    >`SELECT policyname, cmd, qual, with_check FROM pg_policies
        WHERE tablename = 'direct_run_credit' ORDER BY policyname`;
    const bound = "(workspace_id = current_setting('app.workspace_id'::text, true))";
    expect(policies).toEqual([
      {
        policyname: 'direct_run_credit_active_workspace',
        cmd: 'ALL',
        qual: bound,
        with_check: bound,
      },
      {
        policyname: 'direct_run_credit_system_read',
        cmd: 'SELECT',
        qual: expect.stringContaining('app.system_admin'),
        with_check: null,
      },
    ]);
  });

  it('refuses a row with no generation job', async () => {
    await expect(
      adminDb.$executeRaw`INSERT INTO direct_run_credit
        (id, workspace_id, build_record_id, run_kind, hosting_use_case, segment, updated_at)
        VALUES ('x', ${app.workspaceId}, ${app.buildId}, 'change', 'mvp', 'free', now())`,
    ).rejects.toThrow(/generation_job_id/);
  });

  it('loses its rows with the build record and with the workspace', async () => {
    const other = await makeBuild('BBB');
    await liveRun(app, 'job-1');
    await liveRun(other, 'job-2');
    await adminDb.buildRecord.delete({ where: { id: app.buildId } });
    expect(await adminDb.directRunCredit.count()).toBe(1);
    await adminDb.workspace.delete({ where: { id: other.workspaceId } });
    expect(await adminDb.directRunCredit.count()).toBe(0);
  });
});

describe('createIfAbsent', () => {
  it('writes a live run at no credits once per job, whatever build or kind repeats it', async () => {
    expect(await inWs(app, (tx) => repo.createIfAbsent(insertOf(app, 'job-1'), tx))).toBe(1);
    const secondBuild = { ...app, buildId: await seedBuild(app) };
    const repeat = insertOf(secondBuild, 'job-1', { runKind: 'change', segment: 'paying' });
    expect(await inWs(app, (tx) => repo.createIfAbsent(repeat, tx))).toBe(0);
    expect(await adminDb.directRunCredit.findMany()).toMatchObject([
      {
        buildRecordId: app.buildId,
        runKind: 'first_build',
        segment: 'free',
        creditsSpent: 0,
        isFinal: false,
        outcome: null,
        gatewayKeyRef: 7,
      },
    ]);
  });

  it('leaves one row, and raises nothing, when two calls race', async () => {
    const counts = await Promise.all(
      [1, 2, 3, 4].map(() => inWs(app, (tx) => repo.createIfAbsent(insertOf(app, 'job-1'), tx))),
    );
    expect(counts.sort()).toEqual([0, 0, 0, 1]);
    expect(await adminDb.directRunCredit.count()).toBe(1);
  });
});

describe('the guarded writes', () => {
  it('raise a live figure only to a higher one, and never a final one', async () => {
    const id = await liveRun(app, 'job-1');
    const raise = (credits: number) => inWs(app, (tx) => repo.raiseIfHigher(id, credits, tx));
    expect([await raise(5), await raise(5), await raise(4), await raise(9)]).toEqual([1, 0, 0, 1]);
    expect(await stored(id)).toMatchObject({ creditsSpent: 9, isFinal: false, outcome: null });

    const settle = (outcome: DirectRunCreditOutcome) =>
      inWs(app, (tx) => repo.markFinalIfLive(id, outcome, tx));
    expect([await settle('failed'), await settle('succeeded'), await raise(100)]).toEqual([
      1, 0, 0,
    ]);
    expect(await stored(id)).toMatchObject({ creditsSpent: 9, isFinal: true, outcome: 'failed' });
  });
});

describe('the reads', () => {
  it('list one build’s runs only, oldest first and then by id', async () => {
    const otherBuild = { ...app, buildId: await seedBuild(app) };
    for (const [build, job] of [
      [app, 'job-c'],
      [app, 'job-a'],
      [app, 'job-b'],
      [otherBuild, 'job-z'],
    ] as const) {
      await liveRun(build, job);
    }
    const at = (jobId: string, iso: string) =>
      adminDb.directRunCredit.update({
        where: { generationJobId: jobId },
        data: { createdAt: new Date(iso) },
      });
    await at('job-a', '2026-01-01T00:00:00Z');
    const tied = [
      await at('job-b', '2026-01-02T00:00:00Z'),
      await at('job-c', '2026-01-02T00:00:00Z'),
    ];
    const rows = await inWs(app, (tx) => repo.listByBuildRecord(app.buildId, tx));
    expect(rows.map((r) => r.id).slice(1)).toEqual(tied.map((r) => r.id).sort());
    expect(rows[0]?.generationJobId).toBe('job-a');
    expect(rows).toHaveLength(3);
  });
});

describe('another workspace', () => {
  it('reads nothing of the run and moves nothing on it, and cannot write one for it', async () => {
    const stranger = await makeBuild('BBB');
    const id = await liveRun(app, 'job-1');
    const seen = await inWs(stranger, async (tx) => ({
      byId: await repo.findById(id, tx),
      byJob: await repo.findByGenerationJobId('job-1', tx),
      listed: await repo.listByBuildRecord(app.buildId, tx),
      raised: await repo.raiseIfHigher(id, 50, tx),
      settled: await repo.markFinalIfLive(id, 'failed', tx),
    }));
    expect(seen).toEqual({ byId: null, byJob: null, listed: [], raised: 0, settled: 0 });
    expect(await stored(id)).toMatchObject({ creditsSpent: 0, isFinal: false });
    await expect(
      inWs(stranger, (tx) => repo.createIfAbsent(insertOf(app, 'job-2'), tx)),
      RLS_DENIAL,
    ).rejects.toSatisfy(isRlsDenial);
    // Its own workspace finds it both ways.
    const own = await inWs(app, async (tx) => [
      (await repo.findById(id, tx))?.id,
      (await repo.findByGenerationJobId('job-1', tx))?.id,
    ]);
    expect(own).toEqual([id, id]);
  });
});

describe('a system context', () => {
  it('reads every workspace’s runs and writes, raises and settles none', async () => {
    const other = await makeBuild('BBB');
    const id = await liveRun(app, 'job-1');
    await liveRun(other, 'job-2');
    const result = await withSystemContext(async (tx) => ({
      jobs: (await tx.directRunCredit.findMany()).map((r) => r.generationJobId).sort(),
      raised: await repo.raiseIfHigher(id, 50, tx),
      settled: await repo.markFinalIfLive(id, 'failed', tx),
    }));
    expect(result).toEqual({ jobs: ['job-1', 'job-2'], raised: 0, settled: 0 });
    await expect(
      withSystemContext((tx) => repo.createIfAbsent(insertOf(app, 'job-3'), tx)),
      RLS_DENIAL,
    ).rejects.toSatisfy(isRlsDenial);
  });
});
