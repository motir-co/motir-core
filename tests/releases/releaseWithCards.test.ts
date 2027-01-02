// MOTIR-13916 — a release created with its cards, through the address behind the form, and
// the card search the form rides. Real Postgres; only the session is stubbed.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceContext } from '@/lib/workspaces/context';

const session = { current: null as WorkspaceContext | null };
vi.mock('@/lib/workspaces', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workspaces')>();
  return { ...actual, getWorkspaceContext: async () => session.current };
});

import { PATCH } from '@/app/api/projects/[key]/releases/[releaseId]/route';
import { POST } from '@/app/api/projects/[key]/releases/route';
import { GET as search } from '@/app/api/work-items/mention-search/route';
import { db } from '@/lib/db';
import { dayOf } from '@/lib/releases/releaseDay';
import { workItemsService } from '@/lib/services/workItemsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  aCard,
  aGate,
  aRelease,
  cardRow,
  liveProject,
  SOON,
  type LiveProject,
} from '../helpers/releaseCardFixtures';
import { addToProjectAs, createCustomRoleAs } from '../helpers/workspaceRoleFixtures';

beforeEach(async () => {
  await truncateAuthTables(adminDb);
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function signedIn(identifier = 'ACME') {
  const p = await liveProject(identifier);
  session.current = p.ctx;
  return p;
}
async function create(p: LiveProject, over: Record<string, unknown> = {}) {
  const res = await POST(
    new Request('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify({ version: '2.0', releaseDate: SOON, ...over }),
    }),
    { params: Promise.resolve({ key: p.at.key }) },
  );
  return { status: res.status, body: await res.json() };
}
const releases = () => adminDb.release.findMany();
const revisions = () => adminDb.workItemRevision.count();

describe('the address behind the create form', () => {
  it('stores the release with the picked cards and the unfinished ones below them', async () => {
    const p = await signedIn();
    const story = await aCard(p, 'story', 'Story', { status: 'in_progress' });
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id, status: 'in_review' });
    const done = await aCard(p, 'subtask', 'Done child', { parentId: story.id, status: 'done' });
    const bug = await aCard(p, 'bug', 'Bug');

    const made = await create(p, {
      cardIds: [story.id, bug.id, bug.id],
      confirmedCardIds: [child.id],
    });
    expect(made).toMatchObject({
      status: 201,
      body: { version: '2.0', releaseDate: SOON, description: null, stage: 'planned' },
    });
    for (const card of [child, bug])
      expect(await cardRow(card.id)).toMatchObject({ releaseId: made.body.id, status: 'todo' });
    // The story follows its children, and one of them is done.
    expect(await cardRow(story.id)).toMatchObject({
      releaseId: made.body.id,
      status: 'in_progress',
    });
    expect((await cardRow(done.id)).releaseId).toBeNull();
  });

  it('creates an empty release without cards, on any day', async () => {
    const p = await signedIn();
    expect((await create(p, { releaseDate: '2001-01-01' })).status).toBe(201);
    expect((await create(p, { version: '3.0', cardIds: [], confirmedCardIds: ['x'] })).status).toBe(
      201,
    );
    const card = await aCard(p, 'task', 'Card');
    expect(
      (await create(p, { version: '4.0', releaseDate: dayOf(new Date()), cardIds: [card.id] }))
        .status,
    ).toBe(201);
  });

  it('refuses what is not a list of card ids', async () => {
    const p = await signedIn();
    for (const over of [
      { cardIds: 'a' },
      { cardIds: [1] },
      { cardIds: [''] },
      { cardIds: ['a\u0000'] },
      { cardIds: null },
      { confirmedCardIds: {} },
    ])
      expect(await create(p, over)).toMatchObject({ status: 400, body: { code: 'BAD_REQUEST' } });
    expect(await releases()).toEqual([]);
  });

  it('stores nothing when a card, the day, the warning or the version refuses it', async () => {
    const p = await signedIn();
    const next = await aRelease(p, '1.0');
    const started = await aCard(p, 'task', 'Started', { status: 'in_review' });
    await aGate(p, started.id, 'pull_request_approval');
    const finished = await aCard(p, 'task', 'Finished', { status: 'done' });
    const other = await aCard(await liveProject('OTHER'), 'task', 'Elsewhere');
    session.current = p.ctx;
    const before = await revisions();
    const cardIds = [started.id];
    const confirmedCardIds = cardIds;

    expect(await create(p, { cardIds: [started.id, finished.id], confirmedCardIds })).toMatchObject(
      {
        status: 409,
        body: {
          code: 'RELEASE_CARD_DONE',
          cards: [{ id: finished.id, key: finished.identifier, title: 'Finished' }],
        },
      },
    );
    for (const id of [other.id, 'no-such-card'])
      expect(await create(p, { cardIds: [started.id, id], confirmedCardIds })).toMatchObject({
        status: 404,
        body: { code: 'WORK_ITEM_NOT_FOUND', cardId: id },
      });
    expect(await create(p, { releaseDate: '2001-01-01', cardIds, confirmedCardIds })).toMatchObject(
      {
        status: 409,
        body: { code: 'RELEASE_NOT_OPEN', nextOpenRelease: { id: next.id, version: '1.0' } },
      },
    );
    expect(await create(p, { cardIds })).toMatchObject({
      status: 409,
      body: { code: 'RELEASE_MOVE_UNCONFIRMED', review: { movesToToDo: [{ id: started.id }] } },
    });
    expect(await create(p, { version: '1.0', cardIds, confirmedCardIds })).toMatchObject({
      status: 409,
      body: { code: 'RELEASE_VERSION_TAKEN', version: '1.0' },
    });

    expect((await releases()).map(({ id }) => id)).toEqual([next.id]);
    expect(await cardRow(started.id)).toMatchObject({ releaseId: null, status: 'in_review' });
    expect(await revisions()).toBe(before);
    expect(await adminDb.approvalGate.findMany()).toMatchObject([{ state: 'awaiting' }]);
  });

  it('stores nothing when the cards fail to be saved', async () => {
    const p = await signedIn();
    const card = await aCard(p, 'task', 'Started', { status: 'in_review' });
    vi.spyOn(workItemsService, 'applyStatusTransition').mockRejectedValue(new Error('broken'));
    await expect(create(p, { cardIds: [card.id], confirmedCardIds: [card.id] })).rejects.toThrow(
      'broken',
    );
    expect(await releases()).toEqual([]);
    expect((await cardRow(card.id)).releaseId).toBeNull();
  });

  it('leaves one release, with its own cards, when two are created at once', async () => {
    const p = await signedIn();
    const [a, b] = [await aCard(p, 'task', 'A'), await aCard(p, 'task', 'B')];
    const made = await Promise.all([a, b].map((card) => create(p, { cardIds: [card.id] })));
    expect(made.map(({ status }) => status).sort()).toEqual([201, 409]);
    const [release] = await releases();
    const inside = await adminDb.workItem.findMany({ where: { releaseId: release!.id } });
    expect(inside.map(({ id }) => id)).toEqual([made[0]!.status === 201 ? a.id : b.id]);
  });

  it('asks for both permissions when cards come along', async () => {
    const p = await signedIn();
    const card = await aCard(p, 'task', 'Card');
    const role = await createCustomRoleAs({
      ctx: p.ctx,
      name: 'Release planner',
      permissions: ['project:browse', 'project:administer'],
    });
    const user = await usersService.createUser({
      email: 'planner@example.com',
      password: 'hunter2hunter2',
      name: 'Planner',
    });
    await workspacesService.addMember({ userId: user.id, workspaceId: p.workspaceId });
    await addToProjectAs({
      key: p.projectIdentifier,
      actorUserId: p.ownerId,
      ctx: p.ctx,
      targetUserId: user.id,
      role: role.id,
    });
    session.current = { ...p.ctx, userId: user.id };
    expect(await create(p, { cardIds: [card.id] })).toMatchObject({
      status: 403,
      body: { code: 'PROJECT_ACCESS_DENIED' },
    });
    expect(await releases()).toEqual([]);
    expect((await create(p)).status).toBe(201);
  });

  it('puts no card into a release that is edited', async () => {
    const p = await signedIn();
    const release = await aRelease(p);
    const card = await aCard(p, 'task', 'Card');
    const res = await PATCH(
      new Request('http://localhost/x', {
        method: 'PATCH',
        body: JSON.stringify({ version: '1.1', cardIds: [card.id] }),
      }),
      { params: Promise.resolve({ key: p.at.key, releaseId: release.id }) },
    );
    expect(res.status).toBe(200);
    expect((await cardRow(card.id)).releaseId).toBeNull();
  });
});

describe('the card search', () => {
  it('answers the category each project gives the status, its own statuses too', async () => {
    const p = await signedIn();
    await adminDb.workflowStatus.create({
      data: {
        workspaceId: p.workspaceId,
        projectId: p.projectId,
        key: 'shipped',
        label: 'Shipped',
        category: 'done',
        position: 'zz',
      },
    });
    await aCard(p, 'task', 'Widget one', { status: 'shipped' });
    await aCard(p, 'epic', 'Widget two');
    await aCard(p, 'bug', 'Widget three', { status: 'not_a_status' });
    const gone = await aCard(p, 'task', 'Widget four');
    await workItemsService.archiveWorkItem(gone.id, p.ctx);
    await aCard(await liveProject('OTHER'), 'task', 'Widget five');
    session.current = p.ctx;

    const res = await search(new Request(`http://localhost/x?q=widget&projectId=${p.projectId}`));
    const found = (await res.json()) as { title: string; statusCategory: string | null }[];
    expect(
      Object.fromEntries(found.map(({ title, statusCategory }) => [title, statusCategory])),
    ).toEqual({ 'Widget one': 'done', 'Widget two': 'todo', 'Widget three': null });
  });
});
