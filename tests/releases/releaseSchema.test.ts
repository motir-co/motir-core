// MOTIR-13850 — the `release` table against real Postgres: the stored shape and its
// defaults, the database's own refusals, the cascades and row-level security.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { createTestProject } from '../fixtures/projectFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { RLS_DENIAL, isRlsDenial, isSqlState } from '../helpers/sqlstate';
import { armedTables, rlsEnabledTables } from '../rls/policyArms';

const isCheckViolation = isSqlState('23514');
const isNotNullViolation = isSqlState('23502');
const isUniqueViolation = isSqlState('23505');
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

beforeEach(async () => {
  await truncateAuthTables(adminDb);
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

type Tenant = { workspaceId: string; projectId: string };
async function tenant(identifier = 'ACME') {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  return { workspaceId: fx.workspaceId, projectId: fx.projectId, fx };
}

const releaseData = (
  t: Tenant,
  over: Partial<Prisma.ReleaseUncheckedCreateInput> = {},
): Prisma.ReleaseUncheckedCreateInput => ({
  workspaceId: t.workspaceId,
  projectId: t.projectId,
  version: '1.0',
  releaseDate: day('2027-03-01'),
  ...over,
});
const makeRelease = (t: Tenant, over?: Partial<Prisma.ReleaseUncheckedCreateInput>) =>
  adminDb.release.create({ data: releaseData(t, over) });

/** As the runtime role, bound to one workspace (or to none): a superuser bypasses RLS. */
function asWorkspace<T>(
  workspaceId: string | null,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    if (workspaceId)
      await tx.$executeRaw`SELECT set_config('app.workspace_id', ${workspaceId}, true)`;
    await tx.$executeRawUnsafe('SET LOCAL ROLE motir_app');
    return fn(tx);
  });
}

describe('release', () => {
  it('reads back what was stored, planned unless told otherwise and with no description', async () => {
    const t = await tenant();
    const plain = await makeRelease(t);
    expect(plain).toMatchObject({
      workspaceId: t.workspaceId,
      projectId: t.projectId,
      version: '1.0',
      description: null,
      stage: 'planned',
    });
    expect(plain.releaseDate).toEqual(day('2027-03-01'));
    const full = await makeRelease(t, {
      version: '2.0',
      description: 'Saved views\nDark mode',
      stage: 'released',
    });
    expect(full).toMatchObject({ description: 'Saved views\nDark mode', stage: 'released' });
  });

  it('keeps the date as a DATE, and the stage to its two values', async () => {
    const [column] = await adminDb.$queryRaw<{ data_type: string }[]>`
      SELECT data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'release' AND column_name = 'release_date'`;
    expect(column).toEqual({ data_type: 'date' });
    const stages = await adminDb.$queryRaw<{ stage: string }[]>`
      SELECT unnest(enum_range(NULL::release_stage))::text AS stage`;
    expect(stages.map((s) => s.stage)).toEqual(['planned', 'released']);
  });

  it.each([
    ['an empty version', ''],
    ['a version of only spaces', '   '],
  ])('refuses %s', async (_case, version) => {
    await expect(makeRelease(await tenant(), { version })).rejects.toSatisfy(isCheckViolation);
  });

  it.each(['project_id', 'version', 'release_date'])('refuses a row without %s', async (column) => {
    const release = await makeRelease(await tenant());
    await expect(
      adminDb.$executeRawUnsafe(
        `UPDATE "release" SET "${column}" = NULL WHERE "id" = '${release.id}'`,
      ),
    ).rejects.toSatisfy(isNotNullViolation);
  });

  it('uses a version once in a project, on create and on a change, whatever the stage', async () => {
    const t = await tenant();
    await makeRelease(t, { stage: 'released' });
    await expect(makeRelease(t)).rejects.toSatisfy(isUniqueViolation);
    const second = await makeRelease(t, { version: '2.0' });
    await expect(
      adminDb.release.update({ where: { id: second.id }, data: { version: '1.0' } }),
    ).rejects.toSatisfy(isUniqueViolation);
  });

  it('lets another project hold the same version, in the same workspace and in another', async () => {
    const t = await tenant();
    await makeRelease(t);
    const sibling = await createTestProject({
      workspaceId: t.workspaceId,
      actorUserId: t.fx.ownerId,
      name: 'Sibling',
      identifier: 'SIBL',
    });
    await makeRelease({ workspaceId: t.workspaceId, projectId: sibling.id });
    await makeRelease(await tenant('OTHER'));
    expect(await adminDb.release.count({ where: { version: '1.0' } })).toBe(3);
  });

  it('stores one of two writes of the same version that arrive together', async () => {
    const t = await tenant();
    const results = await Promise.allSettled([makeRelease(t), makeRelease(t)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(isUniqueViolation(lost.reason)).toBe(true);
  });

  it('stores a past date, and two releases on one date', async () => {
    const t = await tenant();
    await makeRelease(t, { releaseDate: day('2001-01-01') });
    await makeRelease(t, { version: '2.0', releaseDate: day('2001-01-01') });
    expect(await adminDb.release.count()).toBe(2);
  });
});

describe('the cascades', () => {
  it('deletes the releases of a deleted project and leaves those of another', async () => {
    const [a, b] = [await tenant('AAA'), await tenant('BBB')];
    await makeRelease(a);
    const kept = await makeRelease(b);
    await adminDb.project.delete({ where: { id: a.projectId } });
    expect(await adminDb.release.findMany({ select: { id: true } })).toEqual([{ id: kept.id }]);
  });

  it('deletes the releases of a deleted workspace', async () => {
    const t = await tenant();
    await makeRelease(t);
    await adminDb.workspace.delete({ where: { id: t.workspaceId } });
    expect(await adminDb.release.count()).toBe(0);
  });
});

describe('row-level security', () => {
  it('is enabled and forced, with release_active_workspace as the only policy', async () => {
    expect((await rlsEnabledTables()).has('release')).toBe(true);
    expect((await armedTables('app.workspace_id')).has('release')).toBe(true);
    const forced = await adminDb.$queryRaw<{ relforcerowsecurity: boolean }[]>`
      SELECT relforcerowsecurity FROM pg_class
       WHERE relname = 'release' AND relnamespace = 'public'::regnamespace`;
    expect(forced).toEqual([{ relforcerowsecurity: true }]);
    const policies = await adminDb.$queryRaw<
      { policyname: string; permissive: string; cmd: string; qual: string; with_check: string }[]
    >`SELECT policyname, permissive, cmd, qual, with_check FROM pg_policies WHERE tablename = 'release'`;
    expect(policies).toHaveLength(1);
    expect(policies[0]).toMatchObject({
      policyname: 'release_active_workspace',
      permissive: 'PERMISSIVE',
      cmd: 'ALL',
    });
    expect(policies[0]!.with_check).toBe(policies[0]!.qual);
  });

  it('shows a workspace its own releases and an unbound session none', async () => {
    const [a, b] = [await tenant('AAA'), await tenant('BBB')];
    const own = await makeRelease(a);
    await makeRelease(b);
    const read = (tx: Prisma.TransactionClient) => tx.release.findMany({ select: { id: true } });
    expect(await asWorkspace(a.workspaceId, read)).toEqual([{ id: own.id }]);
    expect(await asWorkspace(null, read)).toEqual([]);
  });

  it("refuses a write of another workspace's row", async () => {
    const [a, b] = [await tenant('AAA'), await tenant('BBB')];
    await expect(
      asWorkspace(b.workspaceId, (tx) => tx.release.create({ data: releaseData(a) })),
      RLS_DENIAL,
    ).rejects.toSatisfy(isRlsDenial);
  });
});
