// MOTIR-13850 — the release-train tables against real Postgres: the stored shape and its
// defaults, the database's own refusals, the at-most-one-train claim, the cascades and
// row-level security.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { RLS_DENIAL, isRlsDenial, isSqlState } from '../helpers/sqlstate';
import { armedTables, rlsEnabledTables } from '../rls/policyArms';

const TABLES = ['release_train', 'release', 'release_train_repository'] as const;
const isCheckViolation = isSqlState('23514');
const isUniqueViolation = isSqlState('23505');
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

beforeEach(async () => {
  await truncateAuthTables(adminDb);
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function tenant(identifier = 'ACME') {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  const repo = await projectRepoSetService.addRow(
    fx.projectId,
    { role: 'web', name: 'web' },
    fx.ctx,
  );
  return { workspaceId: fx.workspaceId, projectId: fx.projectId, repositoryId: repo.id };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

const trainData = (
  t: Tenant,
  over: Partial<Prisma.ReleaseTrainUncheckedCreateInput> = {},
): Prisma.ReleaseTrainUncheckedCreateInput => ({
  workspaceId: t.workspaceId,
  projectId: t.projectId,
  name: 'Web',
  cadence: 'monthly',
  nextReleaseDate: day('2026-11-03'),
  timezone: 'Europe/Berlin',
  ...over,
});
const makeTrain = (t: Tenant, over?: Partial<Prisma.ReleaseTrainUncheckedCreateInput>) =>
  adminDb.releaseTrain.create({ data: trainData(t, over) });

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

describe('release_train', () => {
  it('stores a train, defaulting to the calendar scheme and to neither paused nor archived', async () => {
    const train = await makeTrain(await tenant());
    expect(train).toMatchObject({
      versionScheme: 'calendar',
      versionLabel: null,
      cadenceIntervalWeeks: null,
      pausedAt: null,
      archivedAt: null,
    });
    expect(train.nextReleaseDate).toEqual(day('2026-11-03'));
  });

  it('stores both release days as DATE columns', async () => {
    const rows = await adminDb.$queryRaw<{ table_name: string; data_type: string }[]>`
      SELECT table_name, data_type FROM information_schema.columns
       WHERE table_schema = 'public'
         AND (table_name, column_name) IN (('release_train', 'next_release_date'), ('release', 'release_date'))`;
    expect(rows.map((r) => r.data_type)).toEqual(['date', 'date']);
  });

  it.each<[string, Partial<Prisma.ReleaseTrainUncheckedCreateInput>]>([
    ['a blank name', { name: '  ' }],
    ['a blank timezone', { timezone: '' }],
    ['every_n_weeks with no interval', { cadence: 'every_n_weeks' }],
    [
      'every_n_weeks with an interval below 1',
      { cadence: 'every_n_weeks', cadenceIntervalWeeks: 0 },
    ],
    ['an interval on another cadence', { cadence: 'weekly', cadenceIntervalWeeks: 2 }],
    ['a version label on the calendar scheme', { versionLabel: '1.0.0' }],
    ['semantic with no label', { versionScheme: 'semantic' }],
    ['free_name with a blank label', { versionScheme: 'free_name', versionLabel: ' ' }],
  ])('refuses %s', async (_case, over) => {
    const t = await tenant();
    await expect(makeTrain(t, over)).rejects.toSatisfy(isCheckViolation);
  });

  it('accepts an interval on every_n_weeks and a label on semantic and free_name', async () => {
    const t = await tenant();
    await makeTrain(t, { cadence: 'every_n_weeks', cadenceIntervalWeeks: 26 });
    await makeTrain(t, { versionScheme: 'semantic', versionLabel: '2.4.0' });
    await makeTrain(t, { versionScheme: 'free_name', versionLabel: 'Orchid' });
    expect(await adminDb.releaseTrain.count()).toBe(3);
  });
});

describe('release', () => {
  it('defaults to planned, admits released, and refuses a blank version', async () => {
    const t = await tenant();
    const train = await makeTrain(t);
    const base = { workspaceId: t.workspaceId, trainId: train.id };
    const planned = await adminDb.release.create({
      data: { ...base, version: '2026.11', releaseDate: day('2026-11-03') },
    });
    expect(planned.stage).toBe('planned');
    const released = await adminDb.release.update({
      where: { id: planned.id },
      data: { stage: 'released' },
    });
    expect(released.stage).toBe('released');
    await expect(
      adminDb.release.create({ data: { ...base, version: ' ', releaseDate: day('2026-12-03') } }),
    ).rejects.toSatisfy(isCheckViolation);
  });

  it('refuses a second release of one train on one date, and only of that train', async () => {
    const t = await tenant();
    const [a, b] = [await makeTrain(t), await makeTrain(t, { name: 'Mobile' })];
    const on = (trainId: string) =>
      adminDb.release.create({
        data: {
          workspaceId: t.workspaceId,
          trainId,
          version: '2026.11',
          releaseDate: day('2026-11-03'),
        },
      });
    await on(a.id);
    await on(b.id);
    await expect(on(a.id)).rejects.toSatisfy(isUniqueViolation);
  });
});

describe('release_train_repository', () => {
  it('lets one train claim a repository, and another once the claim is deleted', async () => {
    const t = await tenant();
    const [a, b] = [await makeTrain(t), await makeTrain(t, { name: 'Mobile' })];
    const claim = (trainId: string) =>
      adminDb.releaseTrainRepository.create({
        data: { workspaceId: t.workspaceId, trainId, projectRepositoryId: t.repositoryId },
      });
    await claim(a.id);
    await expect(claim(b.id)).rejects.toSatisfy(isUniqueViolation);
    await adminDb.releaseTrainRepository.deleteMany({ where: { trainId: a.id } });
    await expect(claim(b.id)).resolves.toMatchObject({ trainId: b.id });
  });
});

async function seeded(identifier: string) {
  const t = await tenant(identifier);
  const train = await makeTrain(t);
  await adminDb.release.create({
    data: {
      workspaceId: t.workspaceId,
      trainId: train.id,
      version: '2026.11',
      releaseDate: day('2026-11-03'),
    },
  });
  await adminDb.releaseTrainRepository.create({
    data: { workspaceId: t.workspaceId, trainId: train.id, projectRepositoryId: t.repositoryId },
  });
  return { ...t, trainId: train.id };
}
const counts = (client: Prisma.TransactionClient) =>
  Promise.all([
    client.releaseTrain.count(),
    client.release.count(),
    client.releaseTrainRepository.count(),
  ]);

describe('the cascades', () => {
  it('deleting a train deletes its releases and its claims', async () => {
    const t = await seeded('ACME');
    await adminDb.releaseTrain.delete({ where: { id: t.trainId } });
    expect(await counts(adminDb)).toEqual([0, 0, 0]);
  });

  it('deleting the project deletes its trains', async () => {
    const t = await seeded('ACME');
    await adminDb.project.delete({ where: { id: t.projectId } });
    expect(await counts(adminDb)).toEqual([0, 0, 0]);
  });
});

describe('row-level security', () => {
  it('is enabled and forced on all three, each with its one FOR ALL workspace policy', async () => {
    const [enabled, armed] = await Promise.all([
      rlsEnabledTables(),
      armedTables('app.workspace_id'),
    ]);
    for (const table of TABLES) {
      expect(enabled.has(table)).toBe(true);
      expect(armed.has(table)).toBe(true);
      const forced = await adminDb.$queryRaw<{ relforcerowsecurity: boolean }[]>`
        SELECT relforcerowsecurity FROM pg_class
         WHERE relname = ${table} AND relnamespace = 'public'::regnamespace`;
      expect(forced).toEqual([{ relforcerowsecurity: true }]);
      const policies = await adminDb.$queryRaw<
        { policyname: string; permissive: string; cmd: string; qual: string; with_check: string }[]
      >`SELECT policyname, permissive, cmd, qual, with_check FROM pg_policies WHERE tablename = ${table}`;
      expect(policies).toHaveLength(1);
      expect(policies[0]).toMatchObject({
        policyname: `${table}_active_workspace`,
        permissive: 'PERMISSIVE',
        cmd: 'ALL',
      });
      expect(policies[0]!.with_check).toBe(policies[0]!.qual);
    }
  });

  it('shows a workspace its own rows and an unbound session none', async () => {
    const a = await seeded('AAA');
    await seeded('BBB');
    const own = await asWorkspace(a.workspaceId, async (tx) => ({
      counts: await counts(tx),
      trains: await tx.releaseTrain.findMany({ select: { id: true } }),
    }));
    expect(own).toEqual({ counts: [1, 1, 1], trains: [{ id: a.trainId }] });
    expect(await asWorkspace(null, counts)).toEqual([0, 0, 0]);
  });

  it("refuses a write of another workspace's row", async () => {
    const a = await seeded('AAA');
    const b = await seeded('BBB');
    await expect(
      asWorkspace(b.workspaceId, (tx) => tx.releaseTrain.create({ data: trainData(a) })),
      RLS_DENIAL,
    ).rejects.toSatisfy(isRlsDenial);
  });
});
