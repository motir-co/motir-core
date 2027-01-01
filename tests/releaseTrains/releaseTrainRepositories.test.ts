// MOTIR-13851 — `releaseTrainRepository` and `releaseRepository` against real Postgres.
//
// Most reads here go through `admin`, the superuser row-level security does not apply to,
// so a cross-workspace read that answers nothing proves the explicit WHERE and not the
// policy behind it.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { releaseRepository } from '@/lib/repositories/releaseRepository';
import { releaseTrainRepository } from '@/lib/repositories/releaseTrainRepository';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { isSqlState } from '../helpers/sqlstate';

const isUniqueViolation = isSqlState('23505');
/** A superuser client in a transaction client's place: reads here need no transaction. */
const admin = adminDb as unknown as Prisma.TransactionClient;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const write = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => adminDb.$transaction(fn);

beforeEach(async () => {
  await truncateAuthTables(adminDb);
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function tenant(identifier = 'ACME') {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  const add = (name: string) =>
    projectRepoSetService.addRow(fx.projectId, { role: 'web', name }, fx.ctx);
  const web = await add('web');
  const mobile = await add('mobile');
  return { ...fx, web: web.id, mobile: mobile.id };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

const addTrain = (t: Tenant, name: string, repos: string[], nextReleaseDate = '2026-11-03') =>
  write(async (tx) => {
    const train = await releaseTrainRepository.create(
      {
        workspaceId: t.workspaceId,
        projectId: t.projectId,
        name,
        cadence: 'monthly',
        nextReleaseDate: day(nextReleaseDate),
        timezone: 'UTC',
      },
      tx,
    );
    if (repos.length) {
      await releaseTrainRepository.addRepositories(train.id, t.workspaceId, repos, tx);
    }
    return train;
  });
const addReleases = (t: Tenant, trainId: string, dates: string[]) =>
  write((tx) =>
    releaseRepository.createMany(
      dates.map((d) => ({
        workspaceId: t.workspaceId,
        trainId,
        version: d.slice(0, 7).replace('-', '.'),
        releaseDate: day(d),
      })),
      tx,
    ),
  );
const archive = (id: string) =>
  write((tx) => releaseTrainRepository.update(id, { archivedAt: new Date() }, tx));

describe('releaseTrainRepository reads', () => {
  it('lists every train with its repositories and its releases by date, archived ones included', async () => {
    const t = await tenant();
    const web = await addTrain(t, 'Web', [t.web], '2026-12-01');
    const old = await addTrain(t, 'Old', [], '2026-11-01');
    await archive(old.id);
    await addReleases(t, web.id, ['2027-01-01', '2026-12-01']);

    const trains = await releaseTrainRepository.listByProject(t.projectId, t.workspaceId, admin);
    expect(trains.map((x) => x.name)).toEqual(['Old', 'Web']);
    const row = trains[1]!;
    expect(row.repositories.map((r) => r.projectRepository.name)).toEqual(['web']);
    expect(row.releases.map((r) => r.version)).toEqual(['2026.12', '2027.01']);
  });

  it('answers nothing for a project with no train, an unknown one and another workspace', async () => {
    const a = await tenant('AAA');
    const b = await tenant('BBB');
    await addTrain(a, 'Web', [a.web]);
    expect(await releaseTrainRepository.listByProject(b.projectId, b.workspaceId, admin)).toEqual(
      [],
    );
    expect(await releaseTrainRepository.listByProject('nope', a.workspaceId, admin)).toEqual([]);
    expect(await releaseTrainRepository.listByProject(a.projectId, b.workspaceId, admin)).toEqual(
      [],
    );
  });

  it('finds one train by id in its own workspace only', async () => {
    const a = await tenant('AAA');
    const b = await tenant('BBB');
    const train = await addTrain(a, 'Web', [a.web]);
    const found = await releaseTrainRepository.findById(train.id, a.workspaceId, admin);
    expect(found).toMatchObject({ id: train.id, releases: [] });
    expect(found!.repositories).toHaveLength(1);
    expect(await releaseTrainRepository.findById(train.id, b.workspaceId, admin)).toBeNull();
    expect(await releaseTrainRepository.findById('nope', a.workspaceId, admin)).toBeNull();
  });

  it('locks a train in its own workspace only', async () => {
    const a = await tenant('AAA');
    const b = await tenant('BBB');
    const train = await addTrain(a, 'Web', []);
    const lock = (workspaceId: string) =>
      write((tx) => releaseTrainRepository.lockById(train.id, workspaceId, tx));
    expect(await lock(a.workspaceId)).toEqual({ id: train.id });
    expect(await lock(b.workspaceId)).toBeNull();
  });

  it('names the active train that holds a repository, leaving out the excluded and the archived', async () => {
    const t = await tenant();
    const other = await tenant('BBB');
    const train = await addTrain(t, 'Web', [t.web]);
    const held = (repo: string, excludeTrainId?: string, workspaceId = t.workspaceId) =>
      releaseTrainRepository.findHoldingTrainForRepository(
        repo,
        workspaceId,
        { excludeTrainId },
        admin,
      );
    expect(await held(t.web)).toEqual({ id: train.id, name: 'Web' });
    expect(await held(t.web, train.id)).toBeNull();
    expect(await held(t.mobile)).toBeNull();
    expect(await held(t.web, undefined, other.workspaceId)).toBeNull();
    await archive(train.id);
    expect(await held(t.web)).toBeNull();
  });

  it('says whether the project holds any train, an archived one included', async () => {
    const a = await tenant('AAA');
    const b = await tenant('BBB');
    const exists = (projectId: string, workspaceId: string) =>
      write((tx) => releaseTrainRepository.existsForProject(projectId, workspaceId, tx));
    expect(await exists(a.projectId, a.workspaceId)).toBe(false);
    await archive((await addTrain(a, 'Web', [])).id);
    expect(await exists(a.projectId, a.workspaceId)).toBe(true);
    expect(await exists(a.projectId, b.workspaceId)).toBe(false);
    expect(await exists('nope', a.workspaceId)).toBe(false);
  });
});

describe('releaseTrainRepository writes', () => {
  it('updates the columns it is given and answers the row', async () => {
    const t = await tenant();
    const train = await addTrain(t, 'Web', []);
    const row = await write((tx) => releaseTrainRepository.update(train.id, { name: 'Site' }, tx));
    expect(row).toMatchObject({ id: train.id, name: 'Site', cadence: 'monthly' });
  });

  it("clears one train's claims and leaves its row, its releases and other trains alone", async () => {
    const t = await tenant();
    const web = await addTrain(t, 'Web', [t.web]);
    await addTrain(t, 'Mobile', [t.mobile]);
    await addReleases(t, web.id, ['2026-11-03']);
    await write((tx) => releaseTrainRepository.clearRepositories(web.id, tx));
    const trains = await releaseTrainRepository.listByProject(t.projectId, t.workspaceId, admin);
    const shape = Object.fromEntries(
      trains.map((x) => [x.name, [x.repositories.length, x.releases.length]]),
    );
    expect(shape).toEqual({ Web: [0, 1], Mobile: [1, 0] });
  });

  it("leaves no row when the caller's transaction rolls back", async () => {
    const t = await tenant();
    await expect(
      write(async (tx) => {
        await releaseTrainRepository.create(
          {
            workspaceId: t.workspaceId,
            projectId: t.projectId,
            name: 'Web',
            cadence: 'weekly',
            nextReleaseDate: day('2026-11-03'),
            timezone: 'UTC',
          },
          tx,
        );
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    expect(await releaseTrainRepository.listByProject(t.projectId, t.workspaceId, admin)).toEqual(
      [],
    );
  });

  it('rejects the losing claim with the uniqueness error when two trains claim at once', async () => {
    const t = await tenant();
    const settled = await Promise.allSettled([
      addTrain(t, 'One', [t.web]),
      addTrain(t, 'Two', [t.web]),
    ]);
    const lost = settled.filter((s) => s.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(isUniqueViolation(lost[0]!.reason)).toBe(true);
    expect(await adminDb.releaseTrainRepository.count()).toBe(1);
  });
});

describe('releaseRepository', () => {
  it("lists a train's releases by date in both stages, in its own workspace only", async () => {
    const t = await tenant();
    const other = await tenant('BBB');
    const train = await addTrain(t, 'Web', []);
    await addReleases(t, train.id, ['2027-01-03', '2026-11-03']);
    const [first] = await releaseRepository.listByTrain(train.id, t.workspaceId, admin);
    await write((tx) => releaseRepository.update(first!.id, { stage: 'released' }, tx));
    const rows = await releaseRepository.listByTrain(train.id, t.workspaceId, admin);
    expect(rows.map((r) => [r.version, r.stage])).toEqual([
      ['2026.11', 'released'],
      ['2027.01', 'planned'],
    ]);
    expect(await releaseRepository.listByTrain(train.id, other.workspaceId, admin)).toEqual([]);
    expect(await releaseRepository.listByTrain('nope', t.workspaceId, admin)).toEqual([]);
  });

  it('updates one release and deletes exactly the named rows', async () => {
    const t = await tenant();
    const train = await addTrain(t, 'Web', []);
    await addReleases(t, train.id, ['2026-11-03', '2026-12-03', '2027-01-03']);
    const rows = await releaseRepository.listByTrain(train.id, t.workspaceId, admin);
    const moved = await write((tx) =>
      releaseRepository.update(rows[0]!.id, { version: 'X', releaseDate: day('2026-11-09') }, tx),
    );
    expect(moved).toMatchObject({ version: 'X', releaseDate: day('2026-11-09'), stage: 'planned' });
    await write((tx) => releaseRepository.deleteByIds([rows[1]!.id, rows[2]!.id], tx));
    const left = await releaseRepository.listByTrain(train.id, t.workspaceId, admin);
    expect(left.map((r) => r.id)).toEqual([rows[0]!.id]);
  });

  it('rejects a date the train already has with the uniqueness error', async () => {
    const t = await tenant();
    const train = await addTrain(t, 'Web', []);
    await addReleases(t, train.id, ['2026-11-03']);
    await expect(addReleases(t, train.id, ['2026-11-03'])).rejects.toSatisfy(isUniqueViolation);
  });
});
