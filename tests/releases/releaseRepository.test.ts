// MOTIR-13851 — `releaseRepository` against real Postgres.
//
// Everything here goes through the superuser row-level security does not apply to, so a
// call for another project or workspace that finds nothing proves the explicit WHERE and
// not the policy behind it.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { releaseRepository, type CreateReleaseRow } from '@/lib/repositories/releaseRepository';
import { createTestProject } from '../fixtures/projectFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const write = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => adminDb.$transaction(fn);
const TAKEN = { code: 'P2002' };
const MISSING = { code: 'P2025' };

beforeEach(async () => {
  await truncateAuthTables(adminDb);
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

interface Home {
  projectId: string;
  workspaceId: string;
}
async function home(identifier = 'ACME') {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  return { projectId: fx.projectId, workspaceId: fx.workspaceId, ownerId: fx.ownerId };
}
/** A second project in the same workspace. */
async function sibling(h: Home & { ownerId: string }): Promise<Home> {
  const project = await createTestProject({
    workspaceId: h.workspaceId,
    actorUserId: h.ownerId,
    name: 'Sibling',
    identifier: 'SIBL',
  });
  return { projectId: project.id, workspaceId: h.workspaceId };
}

const add = (h: Home, version: string, date = '2027-03-01', over: Partial<CreateReleaseRow> = {}) =>
  write((tx) =>
    releaseRepository.create(
      {
        workspaceId: h.workspaceId,
        projectId: h.projectId,
        version,
        releaseDate: day(date),
        ...over,
      },
      tx,
    ),
  );
const all = () => adminDb.release.findMany({ orderBy: { id: 'asc' } });

describe('the reads', () => {
  it('list both stages by date, and releases of one date in the order they were created', async () => {
    const h = await home();
    await add(h, 'later', '2027-05-01');
    await add(h, 'tie-1', '2027-04-01');
    await add(h, 'tie-2', '2027-04-01', { stage: 'released' });
    await add(h, 'first', '2027-03-01', { stage: 'released' });
    await add(await home('OTHER'), 'elsewhere');
    const listed = await write((tx) =>
      releaseRepository.listByProject(h.projectId, h.workspaceId, tx),
    );
    expect(listed.map((r) => r.version)).toEqual(['first', 'tie-1', 'tie-2', 'later']);
  });

  it('answer nothing for no release, an unknown project and another workspace', async () => {
    const [h, other] = [await home(), await home('OTHER')];
    const read = async (projectId: string, workspaceId: string) => [
      await write((tx) => releaseRepository.listByProject(projectId, workspaceId, tx)),
      await write((tx) => releaseRepository.existsForProject(projectId, workspaceId, tx)),
    ];
    expect(await read(h.projectId, h.workspaceId)).toEqual([[], false]);
    await add(h, '1.0');
    expect(await read('nope', h.workspaceId)).toEqual([[], false]);
    expect(await read(h.projectId, other.workspaceId)).toEqual([[], false]);
  });

  it('find one release with its values, and only through its own project', async () => {
    const h = await home();
    const other = await home('OTHER');
    const release = await add(h, '1.0', '2027-03-01', { description: 'Saved views\nDark mode' });
    const find = (id: string, at: Home) =>
      write((tx) => releaseRepository.findById(id, at.projectId, at.workspaceId, tx));
    expect(await find(release.id, h)).toEqual(release);
    expect(await find('nope', h)).toBeNull();
    expect(await find(release.id, await sibling(h))).toBeNull();
    expect(await find(release.id, other)).toBeNull();
    expect(await find(release.id, { ...h, workspaceId: other.workspaceId })).toBeNull();
  });

  it.each(['planned', 'released'] as const)('say a project has one that is %s', async (stage) => {
    const h = await home();
    await add(h, '1.0', '2027-03-01', { stage });
    const exists = write((tx) =>
      releaseRepository.existsForProject(h.projectId, h.workspaceId, tx),
    );
    expect(await exists).toBe(true);
  });

  it('see what the transaction they are given has written', async () => {
    const h = await home();
    await write(async (tx) => {
      const row = await releaseRepository.create(
        {
          workspaceId: h.workspaceId,
          projectId: h.projectId,
          version: '1.0',
          releaseDate: day('2027-03-01'),
        },
        tx,
      );
      expect(await releaseRepository.existsForProject(h.projectId, h.workspaceId, tx)).toBe(true);
      expect(await releaseRepository.findById(row.id, h.projectId, h.workspaceId, tx)).toEqual(row);
    });
  });
});

describe('the writes', () => {
  it('create a planned release with no description unless told otherwise', async () => {
    const h = await home();
    const release = await add(h, '1.0');
    expect(release).toMatchObject({ version: '1.0', stage: 'planned', description: null });
    expect(release.releaseDate).toEqual(day('2027-03-01'));
  });

  it('update only the values given, and clear a description with null', async () => {
    const h = await home();
    const release = await add(h, '1.0', '2027-03-01', { description: 'Saved views' });
    const update = (data: Parameters<typeof releaseRepository.update>[3]) =>
      write((tx) => releaseRepository.update(release.id, h.projectId, h.workspaceId, data, tx));
    const stored = { version: '1.0', description: 'Saved views', stage: 'planned' };
    expect(await update({ version: '1.1' })).toMatchObject({ ...stored, version: '1.1' });
    expect(await update({ releaseDate: day('2027-04-01'), stage: 'released' })).toMatchObject({
      version: '1.1',
      description: 'Saved views',
      stage: 'released',
      releaseDate: day('2027-04-01'),
    });
    expect((await update({ description: null })).description).toBeNull();
  });

  it('delete one release and leave the rest', async () => {
    const h = await home();
    const release = await add(h, '1.0');
    const kept = await add(h, '2.0');
    await write((tx) => releaseRepository.delete(release.id, h.projectId, h.workspaceId, tx));
    expect(await all()).toEqual([kept]);
  });

  it('reject an id that is not a release of the project, and change nothing', async () => {
    const h = await home();
    const release = await add(h, '1.0');
    const before = await all();
    const other = await home('OTHER');
    const at: [string, Home][] = [
      ['nope', h],
      [release.id, await sibling(h)],
      [release.id, { ...h, workspaceId: other.workspaceId }],
    ];
    for (const [id, { projectId, workspaceId }] of at) {
      await expect(
        write((tx) => releaseRepository.update(id, projectId, workspaceId, { version: 'x' }, tx)),
      ).rejects.toMatchObject(MISSING);
      await expect(
        write((tx) => releaseRepository.delete(id, projectId, workspaceId, tx)),
      ).rejects.toMatchObject(MISSING);
    }
    expect(await all()).toEqual(before);
  });

  it('give the later of two simultaneous deletes the record-not-found error', async () => {
    const h = await home();
    const release = await add(h, '1.0');
    const remove = () =>
      write((tx) => releaseRepository.delete(release.id, h.projectId, h.workspaceId, tx));
    const results = await Promise.allSettled([remove(), remove()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject(MISSING);
  });

  it('pass the uniqueness error through, on create, on update and when two arrive together', async () => {
    const h = await home();
    await add(h, '1.0');
    const second = await add(h, '2.0');
    await expect(add(h, '1.0')).rejects.toMatchObject(TAKEN);
    await expect(
      write((tx) =>
        releaseRepository.update(second.id, h.projectId, h.workspaceId, { version: '1.0' }, tx),
      ),
    ).rejects.toMatchObject(TAKEN);
    const results = await Promise.allSettled([add(h, '3.0'), add(h, '3.0')]);
    const lost = results.filter((r) => r.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject(TAKEN);
  });

  it('leave nothing behind when the transaction is rolled back', async () => {
    const h = await home();
    const kept = await add(h, '1.0');
    await expect(
      write(async (tx) => {
        await releaseRepository.create(
          {
            workspaceId: h.workspaceId,
            projectId: h.projectId,
            version: '2.0',
            releaseDate: day('2027-03-01'),
          },
          tx,
        );
        await releaseRepository.delete(kept.id, h.projectId, h.workspaceId, tx);
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect(await all()).toEqual([kept]);
  });
});
