// MOTIR-13852 — `releaseService` and what holds a project at Live, against real Postgres.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import type { CreateReleaseInput } from '@/lib/dto/releases';
import { ProjectPhaseLockedError } from '@/lib/projects/errors';
import { projectHasRelease } from '@/lib/releases/releasePresence';
import { projectPhaseService } from '@/lib/services/projectPhaseService';
import { projectMembersService } from '@/lib/services/projectMembersService';
import { releaseService } from '@/lib/services/releaseService';
import { usersService } from '@/lib/services/usersService';
import { withWorkspaceContext, type WorkspaceContext } from '@/lib/workspaces/context';
import { createTestProject } from '../fixtures/projectFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { addToProjectAs } from '../helpers/workspaceRoleFixtures';

beforeEach(async () => {
  await truncateAuthTables(adminDb);
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const setPhase = (id: string, phase: 'live' | 'developing') =>
  adminDb.project.update({ where: { id }, data: { phase } });

async function liveProject(identifier = 'ACME') {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  await setPhase(fx.projectId, 'live');
  return { ...fx, at: { key: fx.projectIdentifier, ctx: fx.ctx } };
}
type Live = Awaited<ReturnType<typeof liveProject>>;

const INPUT: CreateReleaseInput = {
  version: '1.0',
  releaseDate: '2027-03-01',
  description: 'Saved views\nDark mode',
};
const create = (p: Live, over: Partial<CreateReleaseInput> = {}) =>
  releaseService.createRelease({ ...p.at, input: { ...INPUT, ...over } });
const list = async (p: Live) => (await releaseService.listReleases(p.at)).map((r) => r.version);
/** What the release switch-on will do: nothing in this service marks a release released. */
const goOut = (...ids: string[]) =>
  adminDb.release.updateMany({ where: { id: { in: ids } }, data: { stage: 'released' } });
const stored = () => adminDb.release.findMany({ orderBy: { id: 'asc' } });
const phaseOf = async (p: Live) =>
  (await adminDb.project.findUniqueOrThrow({ where: { id: p.projectId } })).phase;
const toDeveloping = (p: Live) =>
  projectPhaseService.setProjectPhase({ ...p.at, phase: 'developing' });

/** Someone in the workspace, a member of the project or unable to browse it. */
async function someone(p: Live, role: 'member' | null): Promise<WorkspaceContext> {
  const user = await usersService.createUser({
    email: `${role ?? 'outsider'}-${p.projectIdentifier}@example.com`,
    password: 'hunter2hunter2',
    name: 'Someone',
  });
  await adminDb.workspaceMembership.create({
    data: { userId: user.id, workspaceId: p.workspaceId, workspaceRole: 'member' },
  });
  await projectMembersService.setAccessMode({
    key: p.projectIdentifier,
    actorUserId: p.ownerId,
    ctx: p.ctx,
    mode: 'members',
  });
  if (role)
    await addToProjectAs({
      key: p.projectIdentifier,
      actorUserId: p.ownerId,
      ctx: p.ctx,
      targetUserId: user.id,
      role,
    });
  return { userId: user.id, workspaceId: p.workspaceId };
}

const everyOperation = (at: { key: string; ctx: WorkspaceContext }, releaseId = 'nope') => ({
  list: () => releaseService.listReleases(at),
  create: () => releaseService.createRelease({ ...at, input: { ...INPUT, version: '9.9' } }),
  edit: () => releaseService.updateRelease({ ...at, releaseId, input: { version: '9.9' } }),
  delete: () => releaseService.deleteRelease({ ...at, releaseId }),
});

describe('creating', () => {
  it('stores a planned release and answers it', async () => {
    const p = await liveProject();
    const release = await create(p);
    expect(release).toEqual({
      id: expect.any(String),
      ...INPUT,
      stage: 'planned',
      open: expect.any(Boolean),
    });
    expect(await releaseService.listReleases(p.at)).toEqual([release]);
  });

  it('trims the version and keeps its capitals', async () => {
    const p = await liveProject();
    expect((await create(p, { version: '  Beta ' })).version).toBe('Beta');
    expect((await create(p, { version: 'beta' })).version).toBe('beta');
  });

  it.each([null, '', '   ', '\n \n'])('stores the description %j as none', async (description) => {
    expect((await create(await liveProject(), { description })).description).toBeNull();
  });

  it('keeps the rest of a description exactly as typed', async () => {
    const description = '  Saved views\n\n- Dark mode\n';
    expect((await create(await liveProject(), { description })).description).toBe(description);
  });

  it('accepts a past date, the earliest and latest it can write, and one used before', async () => {
    const p = await liveProject();
    for (const day of ['2001-01-01', '2001-01-01', '0001-01-01', '9999-12-31']) {
      const version = `v${(await stored()).length}`;
      expect((await create(p, { version, releaseDate: day })).releaseDate).toBe(day);
    }
  });
});

describe('the list', () => {
  it('has the planned first, soonest first, then the released, latest first', async () => {
    const p = await liveProject();
    const add = async (version: string, releaseDate: string) =>
      (await create(p, { version, releaseDate })).id;
    await add('p-late', '2027-06-01');
    await add('p-tie-1', '2027-05-01');
    await add('p-tie-2', '2027-05-01');
    await goOut(
      await add('r-early', '2027-01-01'),
      await add('r-tie-1', '2027-08-01'),
      await add('r-tie-2', '2027-08-01'),
    );
    expect(await list(p)).toEqual([
      'p-tie-1',
      'p-tie-2',
      'p-late',
      'r-tie-2',
      'r-tie-1',
      'r-early',
    ]);
  });

  it('is empty for a live project with no release, and holds only its own', async () => {
    const p = await liveProject();
    await create(await liveProject('OTHER'));
    expect(await list(p)).toEqual([]);
  });

  it('reads the key whatever its case', async () => {
    const p = await liveProject();
    await create(p);
    const at = { key: ` ${p.projectIdentifier.toLowerCase()} `, ctx: p.ctx };
    expect(await releaseService.listReleases(at)).toHaveLength(1);
  });
});

describe('editing and deleting', () => {
  it('changes only the fields given, and clears a description with null', async () => {
    const p = await liveProject();
    const release = await create(p);
    const edit = (input: Partial<CreateReleaseInput>) =>
      releaseService.updateRelease({ ...p.at, releaseId: release.id, input });
    expect(await edit({ version: ' 1.1 ' })).toEqual({ ...release, version: '1.1' });
    expect(await edit({ releaseDate: '2027-04-01' })).toMatchObject({
      version: '1.1',
      releaseDate: '2027-04-01',
      description: INPUT.description,
    });
    expect((await edit({ description: ' \n' })).description).toBeNull();
    expect((await edit({ description: 'Exports' })).description).toBe('Exports');
    expect((await edit({ description: null })).description).toBeNull();
    expect(await edit({ version: '1.1' })).toMatchObject({ version: '1.1' });
    expect(await edit({})).toMatchObject({ version: '1.1', releaseDate: '2027-04-01' });
  });

  it('deletes one release and no other', async () => {
    const p = await liveProject();
    const release = await create(p);
    await create(p, { version: '2.0' });
    await releaseService.deleteRelease({ ...p.at, releaseId: release.id });
    expect(await list(p)).toEqual(['2.0']);
  });

  it('leaves a released release as it was, also when the values sent are invalid', async () => {
    const p = await liveProject();
    const { id } = await create(p);
    await goOut(id);
    const before = await stored();
    const refusal = { code: 'RELEASE_ALREADY_RELEASED', releaseId: id };
    const at = { ...p.at, releaseId: id };
    await expect(
      releaseService.updateRelease({ ...at, input: { version: ' ', releaseDate: 'soon' } }),
    ).rejects.toMatchObject(refusal);
    await expect(releaseService.deleteRelease(at)).rejects.toMatchObject(refusal);
    expect(await stored()).toEqual(before);
  });

  it('refuses an id that is no release of this project', async () => {
    const p = await liveProject();
    const sibling = await createTestProject({
      workspaceId: p.workspaceId,
      actorUserId: p.ownerId,
      name: 'Sibling',
      identifier: 'SIBL',
    });
    await setPhase(sibling.id, 'live');
    const inSibling = await releaseService.createRelease({
      key: 'SIBL',
      ctx: p.ctx,
      input: INPUT,
    });
    const elsewhere = await create(await liveProject('OTHER'));
    const before = await stored();
    for (const id of ['nope', inSibling.id, elsewhere.id]) {
      const { edit, delete: remove } = everyOperation(p.at, id);
      const refusal = { code: 'RELEASE_NOT_FOUND', releaseId: id };
      await expect(edit()).rejects.toMatchObject(refusal);
      await expect(remove()).rejects.toMatchObject(refusal);
    }
    expect(await stored()).toEqual(before);
  });

  it('tells the later of two simultaneous deletes, and an edit after one, that it is gone', async () => {
    const p = await liveProject();
    const { id } = await create(p);
    const { edit, delete: remove } = everyOperation(p.at, id);
    const results = await Promise.allSettled([remove(), remove()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: 'RELEASE_NOT_FOUND' });
    await expect(edit()).rejects.toMatchObject({ code: 'RELEASE_NOT_FOUND' });
  });
});

describe('the values refused', () => {
  it('the longest version is stored, spaces around it not counted', async () => {
    const p = await liveProject();
    const version = '版'.repeat(255);
    expect(await create(p, { version: ` ${version} ` })).toMatchObject({ version });
  });

  const cases: [string, Partial<CreateReleaseInput>, string][] = [
    ['an empty version', { version: '' }, 'RELEASE_VERSION_REQUIRED'],
    ['a version of only spaces', { version: ' \t ' }, 'RELEASE_VERSION_REQUIRED'],
    ['a version of 256 characters', { version: 'v'.repeat(256) }, 'RELEASE_VERSION_TOO_LONG'],
    ['a day that does not exist', { releaseDate: '2027-02-30' }, 'RELEASE_DATE_INVALID'],
    ['a date that is not written as a day', { releaseDate: '1 March' }, 'RELEASE_DATE_INVALID'],
    ['both, version first', { version: '', releaseDate: 'x' }, 'RELEASE_VERSION_REQUIRED'],
  ];
  it.each(cases)('%s, on create and on edit', async (_case, over, code) => {
    const p = await liveProject();
    const { id } = await create(p, { version: 'kept' });
    const before = await stored();
    await expect(create(p, over)).rejects.toMatchObject({ code });
    await expect(
      releaseService.updateRelease({ ...p.at, releaseId: id, input: over }),
    ).rejects.toMatchObject({ code });
    expect(await stored()).toEqual(before);
  });

  it('a version another release of the project has, in either stage, naming it', async () => {
    const p = await liveProject();
    await goOut((await create(p)).id);
    await create(p, { version: '2.0' });
    const { id } = await create(p, { version: '3.0' });
    for (const version of ['1.0', '2.0']) {
      const refusal = { code: 'RELEASE_VERSION_TAKEN', version };
      await expect(create(p, { version: ` ${version} ` })).rejects.toMatchObject(refusal);
      await expect(
        releaseService.updateRelease({ ...p.at, releaseId: id, input: { version } }),
      ).rejects.toMatchObject(refusal);
    }
    expect((await create(await liveProject('OTHER'))).version).toBe('1.0');
  });

  it('one of two saves of the same version that arrive together', async () => {
    const p = await liveProject();
    const results = await Promise.allSettled([create(p), create(p)]);
    const lost = results.filter((r) => r.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ code: 'RELEASE_VERSION_TAKEN', version: '1.0' });
    expect(await stored()).toHaveLength(1);
  });
});

describe('who may do what', () => {
  it('a member reads the list and changes nothing', async () => {
    const p = await liveProject();
    const { id } = await create(p);
    const before = await stored();
    const ops = everyOperation({ ...p.at, ctx: await someone(p, 'member') }, id);
    expect(await ops.list()).toHaveLength(1);
    for (const op of [ops.create, ops.edit, ops.delete]) {
      await expect(op()).rejects.toMatchObject({
        code: 'NOT_PROJECT_ADMIN',
      });
    }
    expect(await stored()).toEqual(before);
  });

  it.each(['live', 'developing'] as const)(
    'hides a %s project from someone who cannot browse it, as if it were missing',
    async (phase) => {
      const p = await liveProject();
      const ctx = await someone(p, null);
      await setPhase(p.projectId, phase);
      for (const at of [
        { ...p.at, ctx },
        { key: 'GONE', ctx: p.ctx },
      ]) {
        for (const op of Object.values(everyOperation(at))) {
          const err = await op().then(
            () => null,
            (e: Error) => e,
          );
          expect(err).toMatchObject({ code: 'PROJECT_NOT_FOUND' });
          expect(err!.message).toContain(at.key);
          expect(err!.message).not.toContain(p.projectId);
        }
      }
    },
  );

  it('on a developing project, refuses everyone who can browse it alike', async () => {
    const p = await liveProject();
    const member = await someone(p, 'member');
    await setPhase(p.projectId, 'developing');
    for (const ctx of [p.ctx, member]) {
      for (const op of Object.values(everyOperation({ ...p.at, ctx }))) {
        await expect(op()).rejects.toMatchObject({
          code: 'PROJECT_NOT_LIVE',
          projectId: p.projectId,
        });
      }
    }
  });
});

describe('what holds a project at Live', () => {
  const has = (p: Live, projectId: string, workspaceId: string) =>
    withWorkspaceContext(p.ctx, (tx) => projectHasRelease(projectId, workspaceId, tx));

  it('is a release in either stage, until the last one is deleted', async () => {
    const p = await liveProject();
    const first = await create(p);
    await expect(toDeveloping(p)).rejects.toBeInstanceOf(ProjectPhaseLockedError);
    await goOut(first.id);
    await expect(toDeveloping(p)).rejects.toMatchObject({
      code: 'PROJECT_PHASE_LOCKED',
      message: expect.stringContaining('has a release'),
    });
    expect(await phaseOf(p)).toBe('live');

    await adminDb.release.deleteMany();
    const { id } = await create(p);
    await releaseService.deleteRelease({ ...p.at, releaseId: id });
    expect(await toDeveloping(p)).toBe('developing');
  });

  it('is asked of one project in its own workspace', async () => {
    const [p, other] = [await liveProject(), await liveProject('OTHER')];
    await create(p);
    expect(await has(p, p.projectId, p.workspaceId)).toBe(true);
    expect(await has(p, p.projectId, other.workspaceId)).toBe(false);
    expect(await has(other, other.projectId, other.workspaceId)).toBe(false);
  });

  it('never leaves a developing project with a release when both arrive together', async () => {
    const p = await liveProject();
    for (let round = 0; round < 5; round += 1) {
      await adminDb.release.deleteMany();
      await setPhase(p.projectId, 'live');
      const [created, moved] = await Promise.allSettled([create(p), toDeveloping(p)]);
      const count = (await stored()).length;
      if (created.status === 'fulfilled') {
        expect(moved).toMatchObject({ reason: { code: 'PROJECT_PHASE_LOCKED' } });
        expect([count, await phaseOf(p)]).toEqual([1, 'live']);
      } else {
        expect(created.reason).toMatchObject({ code: 'PROJECT_NOT_LIVE' });
        expect(moved.status).toBe('fulfilled');
        expect([count, await phaseOf(p)]).toEqual([0, 'developing']);
      }
    }
  });
});
