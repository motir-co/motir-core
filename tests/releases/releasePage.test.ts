import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ current: null as { userId: string } | null }));
vi.mock('@/lib/auth/requireCompliantSession', () => ({
  requireCompliantWorkspaceContext: async () => ({ ok: true, ctx: session.current }),
}));

import { GET } from '@/app/api/projects/[key]/releases/[releaseId]/route';
import { db } from '@/lib/db';
import type { ReleasePageDto } from '@/lib/dto/releases';
import { releasePageService } from '@/lib/services/releasePageService';
import { releaseService } from '@/lib/services/releaseService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  aCard,
  aRelease,
  cardRow,
  liveProject,
  type LiveProject,
} from '../helpers/releaseCardFixtures';

// What a release's page reads (Story MOTIR-7139 · MOTIR-13921): the release, its progress
// over all of it, and one page of its cards by status.

beforeEach(async () => {
  await truncateAuthTables(adminDb);
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const read = (p: LiveProject, releaseId: string, page = 1) =>
  releasePageService.readPage({ ...p.at, releaseId, page });
const shape = ({ groups }: ReleasePageDto) =>
  groups.map(({ label, count, continued, cards }) => [label, count, continued, cards.length]);

async function get(p: LiveProject, releaseId: string, query = '') {
  const res = await GET(new Request(`http://localhost/x${query}`), {
    params: Promise.resolve({ key: p.at.key, releaseId }),
  });
  return { status: res.status, body: await res.json() };
}

describe('what a release page reads', () => {
  it('counts every kind, and each card’s own points once', async () => {
    const p = await liveProject();
    const { id: releaseId } = await aRelease(p);
    const points = (id: string, storyPoints: number) =>
      adminDb.workItem.update({ where: { id }, data: { storyPoints } });
    const story = await aCard(p, 'story', 'Story', { releaseId, status: 'in_progress' });
    await points(story.id, 8);
    const child = await aCard(p, 'subtask', 'Child', {
      releaseId,
      parentId: story.id,
      status: 'done',
    });
    await points(child.id, 2.5);
    await aCard(p, 'bug', 'Dropped', { releaseId, status: 'cancelled' });
    await aCard(p, 'task', 'Not started', { releaseId });
    const archived = await aCard(p, 'task', 'Archived', { releaseId, status: 'done' });
    await adminDb.workItem.update({ where: { id: archived.id }, data: { archivedAt: new Date() } });
    await aCard(p, 'task', 'Elsewhere');

    const page = await read(p, releaseId);
    expect(page.progress).toEqual({
      cards: 4,
      doneCards: 2,
      points: 10.5,
      donePoints: 2.5,
      cardsWithoutPoints: 2,
    });
    expect(shape(page)).toEqual([
      ['To Do', 1, false, 1],
      ['In Progress', 1, false, 1],
      ['Done', 1, false, 1],
      ['Cancelled', 1, false, 1],
    ]);
    expect(page.groups[1]!.cards).toEqual([
      { id: story.id, key: story.identifier, title: 'Story', kind: 'story', points: 8 },
    ]);
    expect(page.groups[0]!.cards[0]!.points).toBeNull();
  });

  it('goes from 0 of 4 to 1 of 4 when one is done, and keeps the card', async () => {
    const p = await liveProject();
    const { id: releaseId } = await aRelease(p);
    const cards = [];
    for (const title of ['A', 'B', 'C', 'D'])
      cards.push(await aCard(p, 'task', title, { releaseId, status: 'in_review' }));
    expect((await read(p, releaseId)).progress).toMatchObject({ cards: 4, doneCards: 0 });
    await adminDb.workItem.update({ where: { id: cards[1]!.id }, data: { status: 'done' } });
    const after = await read(p, releaseId);
    expect(after.progress).toMatchObject({ cards: 4, doneCards: 1 });
    expect(after.groups.at(-1)).toMatchObject({ category: 'done', cards: [{ title: 'B' }] });
    expect((await cardRow(cards[1]!.id)).releaseId).toBe(releaseId);
  });

  it('follows the project’s own workflow, a status it named and moved included', async () => {
    const p = await liveProject();
    const { id: releaseId } = await aRelease(p);
    const todo = await adminDb.workflowStatus.findFirstOrThrow({
      where: { projectId: p.projectId, key: 'todo' },
    });
    await adminDb.workflowStatus.create({
      data: {
        workspaceId: p.workspaceId,
        projectId: p.projectId,
        key: 'legal_check',
        label: 'Legal check',
        category: 'in_progress',
        position: `${todo.position}5`,
      },
    });
    await adminDb.workflowStatus.update({ where: { id: todo.id }, data: { label: 'Next' } });
    await aCard(p, 'task', 'Done', { releaseId, status: 'done' });
    await aCard(p, 'task', 'Checked', { releaseId, status: 'legal_check' });
    await aCard(p, 'task', 'Waiting', { releaseId });
    expect(shape(await read(p, releaseId)).map(([label]) => label)).toEqual([
      'Next',
      'Legal check',
      'Done',
    ]);
  });

  it('pages through more than fifty, each card once, with every group headed', async () => {
    const p = await liveProject();
    const { id: releaseId } = await aRelease(p);
    const first = await aCard(p, 'task', 'Card 1', { releaseId });
    const { id: _id, ...like } = first;
    await adminDb.workItem.createMany({
      data: Array.from({ length: 111 }, (_, i) => ({
        ...like,
        key: first.key + i + 1,
        identifier: `${p.projectIdentifier}-${first.key + i + 1}`,
        title: `Card ${i + 2}`,
        // 70 to do, 42 done.
        status: i < 69 ? 'todo' : 'done',
      })) as never,
    });
    const pages = [
      await read(p, releaseId),
      await read(p, releaseId, 2),
      await read(p, releaseId, 3),
    ];
    expect(pages.map(shape)).toEqual([
      [['To Do', 70, false, 50]],
      [
        ['To Do', 70, true, 20],
        ['Done', 42, false, 30],
      ],
      [['Done', 42, true, 12]],
    ]);
    const keys = pages.flatMap(({ groups }) =>
      groups.flatMap(({ cards }) => cards.map((c) => c.key)),
    );
    expect(new Set(keys).size).toBe(112);
    expect(keys).toHaveLength(112);
    for (const { progress } of pages) expect(progress).toMatchObject({ cards: 112, doneCards: 42 });
    // A page after the last one is the last one.
    expect((await read(p, releaseId, 9)).page).toBe(3);
  });

  it('answers a release with no cards, and a released one like any other', async () => {
    const p = await liveProject();
    const empty = await aRelease(p);
    expect(await read(p, empty.id, 4)).toEqual({
      release: empty,
      progress: { cards: 0, doneCards: 0, points: 0, donePoints: 0, cardsWithoutPoints: 0 },
      groups: [],
      page: 1,
      pageSize: 50,
    });
    await aCard(p, 'task', 'Shipped', { releaseId: empty.id, status: 'done' });
    await adminDb.release.update({ where: { id: empty.id }, data: { stage: 'released' } });
    expect(await read(p, empty.id)).toMatchObject({
      release: { stage: 'released', open: false },
      progress: { cards: 1, doneCards: 1 },
    });
  });
});

describe('who reads it, and what is refused', () => {
  it('opens by its id after the version and the date changed', async () => {
    const p = await liveProject();
    session.current = p.ctx;
    const release = await aRelease(p);
    await releaseService.updateRelease({
      ...p.at,
      releaseId: release.id,
      input: { version: '9.9', releaseDate: '2999-12-01' },
    });
    expect(await get(p, release.id, '?page=nonsense')).toMatchObject({
      status: 200,
      body: { release: { version: '9.9', releaseDate: '2999-12-01' }, page: 1 },
    });
    expect(await releasePageService.getRelease({ ...p.at, releaseId: release.id })).toMatchObject({
      version: '9.9',
    });
  });

  it('a missing, a deleted and another project’s release are all not found', async () => {
    const p = await liveProject();
    const other = await liveProject('OTHER');
    const elsewhere = await aRelease(other);
    const deleted = await aRelease(p);
    await releaseService.deleteRelease({ ...p.at, releaseId: deleted.id });
    session.current = p.ctx;
    for (const id of ['nope', deleted.id, elsewhere.id])
      expect(await get(p, id)).toMatchObject({ status: 404, body: { code: 'RELEASE_NOT_FOUND' } });
  });

  it('a developing project has none for anyone', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    await adminDb.project.update({ where: { id: p.projectId }, data: { phase: 'developing' } });
    session.current = p.ctx;
    expect(await get(p, release.id)).toMatchObject({
      status: 404,
      body: { code: 'PROJECT_NOT_LIVE' },
    });
  });

  it('a person who can’t browse the project is told of no release, there or not', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    await aCard(p, 'task', 'Secret', { releaseId: release.id });
    await adminDb.project.update({ where: { id: p.projectId }, data: { accessMode: 'members' } });
    const user = await usersService.createUser({
      email: 'outside@example.com',
      password: 'hunter2hunter2',
      name: 'Outside',
    });
    await workspacesService.addMember({ userId: user.id, workspaceId: p.workspaceId });
    session.current = { ...p.ctx, userId: user.id };
    const [there, missing] = [await get(p, release.id), await get(p, 'nope')];
    expect(there.status).toBe(404);
    expect(there).toEqual(missing);
    expect(JSON.stringify(there)).not.toContain('1.0');
  });

  it('lets a failure of the read through', async () => {
    const p = await liveProject();
    session.current = p.ctx;
    vi.spyOn(releasePageService, 'readPage').mockRejectedValueOnce(new Error('broken'));
    await expect(get(p, 'x')).rejects.toThrow('broken');
  });
});
