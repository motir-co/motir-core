import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DirectDeployFailureCode, DirectDeployState, type Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { directDeployRepository } from '@/lib/repositories/directDeployRepository';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { RLS_DENIAL, isRlsDenial } from '../helpers/sqlstate';
import { armedTables, rlsEnabledTables } from '../rls/policyArms';

// The direct-deploy record (MOTIR-13484) against the real Postgres: one row per repository
// and commit, the guarded move, and the workspace policy.

interface Tenant {
  workspaceId: string;
  ownerId: string;
  repositoryId: string;
}

let a: Tenant;
let b: Tenant;

async function tenant(identifier: string): Promise<Tenant> {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  const row = await projectRepoSetService.addRow(
    fx.projectId,
    { role: 'web', name: 'app' },
    fx.ctx,
  );
  return { workspaceId: fx.workspaceId, ownerId: fx.ownerId, repositoryId: row.id };
}

beforeEach(async () => {
  await truncateAuthTables();
  a = await tenant('AAA');
  b = await tenant('BBB');
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** Run as the runtime role, bound to one workspace — the test connection is a superuser. */
function asWorkspace<T>(
  workspaceId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.workspace_id', ${workspaceId}, true)`;
    await tx.$executeRawUnsafe('SET LOCAL ROLE motir_app');
    return fn(tx);
  });
}

const row = (t: Tenant, commitSha = 'c1', over: { buildRecordId?: string } = {}) => ({
  workspaceId: t.workspaceId,
  projectRepositoryId: t.repositoryId,
  commitSha,
  buildRecordId: over.buildRecordId ?? null,
  requestedByUserId: t.ownerId,
});

const insert = (t: Tenant, commitSha?: string, over?: { buildRecordId?: string }) =>
  asWorkspace(t.workspaceId, (tx) =>
    directDeployRepository.insertIfAbsent(row(t, commitSha, over), tx),
  );

const read = (t: Tenant, commitSha = 'c1') =>
  asWorkspace(t.workspaceId, (tx) =>
    directDeployRepository.findByCommit(t.repositoryId, commitSha, tx),
  );

describe('one row per repository and commit', () => {
  it('writes a deploy going online, and nothing for a repeat', async () => {
    expect(await insert(a)).toBe(1);
    expect(await insert(a)).toBe(0);
    expect(await adminDb.directDeploy.count()).toBe(1);
    expect(await read(a)).toMatchObject({
      state: 'going_online',
      failureCode: null,
      failureDetail: null,
      requestedByUserId: a.ownerId,
    });
  });

  it('writes one row each for another commit and for another repository', async () => {
    expect(await insert(a, 'c1')).toBe(1);
    expect(await insert(a, 'c2')).toBe(1);
    expect(await insert(b, 'c1')).toBe(1);
    expect(await adminDb.directDeploy.count()).toBe(3);
  });

  it('leaves one row and raises nothing when two inserts for one commit race', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let inserted!: () => void;
    const firstWrote = new Promise<void>((resolve) => (inserted = resolve));

    const first = asWorkspace(a.workspaceId, async (tx) => {
      const written = await directDeployRepository.insertIfAbsent(row(a), tx);
      inserted();
      await hold;
      return written;
    });
    await firstWrote;
    // The second transaction meets the first one's uncommitted row and waits on it.
    const second = asWorkspace(a.workspaceId, async (tx) => {
      const written = await directDeployRepository.insertIfAbsent(row(a), tx);
      return {
        written,
        found: await directDeployRepository.findByCommit(a.repositoryId, 'c1', tx),
      };
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();

    expect(await first).toBe(1);
    const loser = await second;
    expect(loser.written).toBe(0);
    expect(loser.found).toMatchObject({ commitSha: 'c1', state: 'going_online' });
    expect(await adminDb.directDeploy.count()).toBe(1);
  });
});

describe('the closed vocabularies', () => {
  it('holds three states, none of them waiting for a person, and four failure codes', () => {
    expect(Object.values(DirectDeployState)).toEqual(['going_online', 'online', 'failed']);
    expect(Object.values(DirectDeployFailureCode)).toEqual([
      'image_build_failed',
      'release_failed',
      'release_in_progress',
      'unknown',
    ]);
  });
});

describe('the reads', () => {
  it('finds a deploy by id and by its build record, and null where there is none', async () => {
    const record = await adminDb.buildRecord.create({
      data: {
        workspaceId: a.workspaceId,
        userId: a.ownerId,
        choiceId: 'choice-1',
        outcome: 'launched',
        claimedAt: new Date(),
      },
    });
    await insert(a, 'c1', { buildRecordId: record.id });
    const found = await asWorkspace(a.workspaceId, async (tx) => {
      const byBuild = await directDeployRepository.findByBuildRecordId(record.id, tx);
      return { byBuild, byId: await directDeployRepository.findById(byBuild!.id, tx) };
    });
    expect(found.byBuild).toMatchObject({ commitSha: 'c1', buildRecordId: record.id });
    expect(found.byId).toEqual(found.byBuild);

    const none = await asWorkspace(a.workspaceId, async (tx) => [
      await directDeployRepository.findByCommit(a.repositoryId, 'other', tx),
      await directDeployRepository.findById('other', tx),
      await directDeployRepository.findByBuildRecordId('other', tx),
    ]);
    expect(none).toEqual([null, null, null]);
  });

  it('answers the newest deploy of a repository, and null for one with none', async () => {
    const latest = (t: Tenant) =>
      asWorkspace(t.workspaceId, (tx) =>
        directDeployRepository.findLatestByProjectRepository(t.repositoryId, tx),
      );
    expect(await latest(a)).toBeNull();
    await insert(a, 'old');
    await insert(a, 'new');
    await adminDb.directDeploy.updateMany({
      where: { commitSha: 'old' },
      data: { createdAt: new Date('2026-01-01T00:00:00.000Z') },
    });
    expect(await latest(a)).toMatchObject({ commitSha: 'new' });
  });
});

describe('the guarded move', () => {
  const move = (
    id: string,
    expected: DirectDeployState,
    write: Parameters<typeof directDeployRepository.updateHeld>[2],
  ) =>
    asWorkspace(a.workspaceId, (tx) => directDeployRepository.updateHeld(id, expected, write, tx));

  it('moves a row only from the state expected, and clears the failure on the way out', async () => {
    await insert(a);
    const { id } = (await read(a))!;
    expect(
      await move(id, 'going_online', {
        state: 'failed',
        failureCode: 'release_failed',
        failureDetail: 'exit 1',
      }),
    ).toBe(1);
    const failed = await read(a);
    expect(failed).toMatchObject({
      state: 'failed',
      failureCode: 'release_failed',
      failureDetail: 'exit 1',
    });

    expect(await move(id, 'going_online', { state: 'online' })).toBe(0);
    expect(await read(a)).toEqual(failed);

    expect(await move(id, 'failed', { state: 'going_online' })).toBe(1);
    expect(await move(id, 'failed', { state: 'going_online' })).toBe(0);
    expect(await read(a)).toMatchObject({
      state: 'going_online',
      failureCode: null,
      failureDetail: null,
    });
  });

  it('stores a failure with no detail', async () => {
    await insert(a);
    const { id } = (await read(a))!;
    await move(id, 'going_online', { state: 'failed', failureCode: 'unknown' });
    expect(await read(a)).toMatchObject({ failureCode: 'unknown', failureDetail: null });
  });
});

describe('the workspace policy', () => {
  it('is one forced FOR ALL policy with the same expression on both arms', async () => {
    expect((await rlsEnabledTables()).has('direct_deploy')).toBe(true);
    expect((await armedTables('app.workspace_id')).has('direct_deploy')).toBe(true);
    const [table] = await adminDb.$queryRaw<{ relforcerowsecurity: boolean }[]>`
      SELECT relforcerowsecurity FROM pg_class WHERE relname = 'direct_deploy'`;
    expect(table?.relforcerowsecurity).toBe(true);
    const policies = await adminDb.$queryRaw<
      { policyname: string; permissive: string; cmd: string; qual: string; with_check: string }[]
    >`SELECT policyname, permissive, cmd, qual, with_check FROM pg_policies WHERE tablename = 'direct_deploy'`;
    expect(policies).toHaveLength(1);
    expect(policies[0]).toMatchObject({
      policyname: 'direct_deploy_active_workspace',
      permissive: 'PERMISSIVE',
      cmd: 'ALL',
    });
    expect(policies[0]!.qual).toContain("current_setting('app.workspace_id'");
    expect(policies[0]!.with_check).toBe(policies[0]!.qual);
  });

  it('hides another workspace’s deploys and refuses a write that names it', async () => {
    await insert(a);
    const { id } = (await read(a))!;
    const seen = await asWorkspace(b.workspaceId, async (tx) => ({
      rows: await tx.directDeploy.findMany(),
      byId: await directDeployRepository.findById(id, tx),
      latest: await directDeployRepository.findLatestByProjectRepository(a.repositoryId, tx),
      moved: await directDeployRepository.updateHeld(id, 'going_online', { state: 'online' }, tx),
    }));
    expect(seen).toEqual({ rows: [], byId: null, latest: null, moved: 0 });

    const smuggled = await asWorkspace(b.workspaceId, (tx) =>
      directDeployRepository.insertIfAbsent(row(a, 'evil'), tx),
    ).catch((err: unknown) => err);
    expect(isRlsDenial(smuggled), RLS_DENIAL.toString()).toBe(true);
    expect(await read(a)).toMatchObject({ state: 'going_online' });
  });
});
