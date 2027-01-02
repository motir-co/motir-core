// MOTIR-13915 — the two addresses over a card's release, and the release a card's page and
// quick view are given, against real Postgres. Only the session is stubbed.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceContext } from '@/lib/workspaces/context';

const session = { current: null as WorkspaceContext | null };
vi.mock('@/lib/workspaces', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workspaces')>();
  return { ...actual, getWorkspaceContext: async () => session.current };
});

import { POST as save } from '@/app/api/projects/[key]/card-releases/route';
import { POST as review } from '@/app/api/projects/[key]/card-releases/review/route';
import { db } from '@/lib/db';
import type { ReleaseCardsReviewDto } from '@/lib/dto/releases';
import { workItemReleaseService } from '@/lib/services/workItemReleaseService';
import { workItemsService } from '@/lib/services/workItemsService';
import { workspacesService } from '@/lib/services/workspacesService';
import { usersService } from '@/lib/services/usersService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  aCard,
  aRelease,
  cardRow,
  liveProject,
  type LiveProject,
} from '../helpers/releaseCardFixtures';
import { projectAccessData } from '../helpers/projectAccess';
import { consentedVisitor } from '../visitor/_consentedVisitor';

beforeEach(async () => {
  await truncateAuthTables(adminDb);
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
async function call(route: typeof save, p: LiveProject, body: unknown) {
  const res = await route(
    new Request('http://localhost/x', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ key: p.at.key }) },
  );
  return { status: res.status, body: await res.json() };
}
const keysOf = (lists: ReleaseCardsReviewDto) =>
  Object.fromEntries(
    Object.entries(lists)
      .filter(([, cards]) => cards.length > 0)
      .map(([name, cards]) => [name, cards.map((c: { key: string }) => c.key)]),
  );

describe('the review and the save', () => {
  it('answer the same lists for many cards, and only the save stores anything', async () => {
    const p = await signedIn();
    const r = await aRelease(p);
    const story = await aCard(p, 'story', 'Story', { status: 'in_progress' });
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id, status: 'in_review' });
    const planned = await aCard(p, 'task', 'Planned', { status: 'planning' });
    const cardIds = [story.id, planned.id];

    const asked = await call(review, p, { cardIds, releaseId: r.id });
    expect(asked.status).toBe(200);
    expect(keysOf(asked.body)).toEqual({
      added: [story.identifier, child.identifier, planned.identifier],
      keepsStatus: [planned.identifier],
      movesToToDo: [child.identifier],
      parentsToToDo: [story.identifier],
    });
    expect(asked.body.movesToToDo[0]).toEqual({
      id: child.id,
      key: child.identifier,
      title: 'Child',
      kind: 'subtask',
      status: 'in_review',
      pickedParentId: story.id,
    });
    expect((await cardRow(child.id)).releaseId).toBeNull();

    const unconfirmed = await call(save, p, { cardIds, releaseId: r.id });
    expect(unconfirmed).toMatchObject({ status: 409, body: { code: 'RELEASE_MOVE_UNCONFIRMED' } });
    expect(keysOf(unconfirmed.body.review)).toEqual(keysOf(asked.body));
    expect((await cardRow(planned.id)).releaseId).toBeNull();

    const saved = await call(save, p, { cardIds, releaseId: r.id, confirmedCardIds: [child.id] });
    expect(saved.status).toBe(200);
    expect(keysOf(saved.body)).toEqual(keysOf(asked.body));
    expect(await cardRow(child.id)).toMatchObject({ releaseId: r.id, status: 'todo' });

    const cleared = await call(save, p, { cardIds: [planned.id], releaseId: null });
    expect(keysOf(cleared.body)).toEqual({ cleared: [planned.identifier] });
  });

  it('reviews the day of a release that is not saved yet', async () => {
    const p = await signedIn();
    const card = await aCard(p, 'task', 'Card');
    const open = await call(review, p, { cardIds: [card.id], releaseDate: '2999-01-01' });
    expect(keysOf(open.body)).toEqual({ added: [card.identifier] });
    expect(await call(review, p, { cardIds: [card.id], releaseDate: '2001-01-01' })).toMatchObject({
      status: 409,
      body: { code: 'RELEASE_NOT_OPEN', nextOpenRelease: null },
    });
    expect(await call(review, p, { cardIds: [card.id], releaseDate: 'soon' })).toMatchObject({
      status: 422,
    });
  });

  it('refuses a done card from the save alone, unless told to skip it', async () => {
    const p = await signedIn();
    const r = await aRelease(p);
    const done = await aCard(p, 'task', 'Done', { status: 'done' });
    const open = await aCard(p, 'task', 'Open');
    const body = { cardIds: [done.id, open.id], releaseId: r.id };
    expect((await call(review, p, body)).status).toBe(200);
    expect(await call(save, p, body)).toMatchObject({
      status: 409,
      body: { code: 'RELEASE_CARD_DONE', cards: [{ id: done.id, key: done.identifier }] },
    });
    const skipped = await call(save, p, { ...body, skipDone: true });
    expect(keysOf(skipped.body)).toEqual({
      added: [open.identifier],
      skippedDone: [done.identifier],
    });
  });

  it('names the next open release when the chosen one is no longer open', async () => {
    const p = await signedIn();
    const past = await aRelease(p, '0.9', '2001-01-01');
    await aRelease(p, '1.0');
    const card = await aCard(p, 'task', 'Card');
    for (const route of [review, save]) {
      expect(await call(route, p, { cardIds: [card.id], releaseId: past.id })).toMatchObject({
        status: 409,
        body: { code: 'RELEASE_NOT_OPEN', nextOpenRelease: { version: '1.0' } },
      });
    }
  });

  it('refuses what is not there, or is in another project, and changes no card', async () => {
    const other = await signedIn('OTHER');
    const theirs = await aRelease(other);
    const theirCard = await aCard(other, 'task', 'Theirs');
    const p = await signedIn();
    const mine = await aRelease(p);
    const card = await aCard(p, 'task', 'Mine');
    for (const route of [review, save]) {
      for (const releaseId of [theirs.id, 'nothing']) {
        expect(await call(route, p, { cardIds: [card.id], releaseId })).toMatchObject({
          status: 404,
          body: { code: 'RELEASE_NOT_FOUND' },
        });
      }
      for (const cardId of [theirCard.id, 'nothing']) {
        expect(
          await call(route, p, { cardIds: [card.id, cardId], releaseId: mine.id }),
        ).toMatchObject({ status: 404, body: { code: 'WORK_ITEM_NOT_FOUND' } });
      }
    }
    expect((await cardRow(card.id)).releaseId).toBeNull();

    await adminDb.project.update({ where: { id: p.projectId }, data: { phase: 'developing' } });
    for (const route of [review, save]) {
      expect(await call(route, p, { cardIds: [card.id], releaseId: null })).toMatchObject({
        status: 404,
        body: { code: 'PROJECT_NOT_LIVE' },
      });
    }
  });

  it('refuses a person who may not edit cards, and one who is not signed in', async () => {
    const p = await signedIn();
    const r = await aRelease(p);
    const card = await aCard(p, 'task', 'Card');
    const viewer = await usersService.createUser({
      email: 'viewer@example.com',
      password: 'hunter2hunter2',
      name: 'Viewer',
    });
    await workspacesService.addMember({
      workspaceId: p.workspaceId,
      userId: viewer.id,
      workspaceRole: 'viewer',
    });
    session.current = { ...p.ctx, userId: viewer.id };
    for (const route of [review, save]) {
      expect((await call(route, p, { cardIds: [card.id], releaseId: r.id })).status).toBe(403);
    }
    session.current = null;
    for (const route of [review, save]) {
      expect((await call(route, p, { cardIds: [card.id], releaseId: r.id })).status).toBe(401);
    }
    expect((await cardRow(card.id)).releaseId).toBeNull();
  });

  it('refuses a malformed request', async () => {
    const p = await signedIn();
    const both = [
      'not json',
      '[]',
      {},
      { cardIds: [], releaseId: null },
      { cardIds: [7], releaseId: null },
      { cardIds: ['a\u0000'], releaseId: null },
      { cardIds: ['a'] },
      { cardIds: ['a'], releaseId: 7 },
    ];
    const bad = [
      ...both.map((body) => [review, body] as const),
      ...both.map((body) => [save, body] as const),
      [review, { cardIds: ['a'], releaseId: null, releaseDate: '2999-01-01' }] as const,
      [review, { cardIds: ['a'], releaseDate: 7 }] as const,
      [save, { cardIds: ['a'], releaseId: null, skipDone: 'yes' }] as const,
      [save, { cardIds: ['a'], releaseId: null, confirmedCardIds: 'a' }] as const,
    ];
    for (const [route, body] of bad) {
      expect(await call(route, p, body), JSON.stringify(body)).toMatchObject({
        status: 400,
        body: { code: 'BAD_REQUEST' },
      });
    }
  });

  it('leaves a fault it does not know to the server', async () => {
    const p = await signedIn();
    const fault = new Error('the database went away');
    vi.spyOn(workItemReleaseService, 'reviewCards').mockRejectedValueOnce(fault);
    vi.spyOn(workItemReleaseService, 'saveCards').mockRejectedValueOnce(fault);
    for (const route of [review, save]) {
      await expect(call(route, p, { cardIds: ['a'], releaseId: null })).rejects.toThrow(fault);
    }
  });
});

describe('the release a card is shown with', () => {
  const peek = (p: LiveProject, key: string) =>
    workItemsService.getQuickView(p.projectId, key, 'workspace', p.ctx, 'en');

  it('is in the quick view of every kind of card on a live project, and on no other', async () => {
    const p = await signedIn();
    const r = await aRelease(p);
    for (const kind of ['epic', 'story', 'task', 'bug'] as const) {
      const card = await aCard(p, kind, kind, { releaseId: r.id });
      expect((await peek(p, card.identifier)).release).toMatchObject({ id: r.id, version: '1.0' });
    }
    const none = await aCard(p, 'task', 'None');
    expect((await peek(p, none.identifier)).release).toBeNull();
    await adminDb.project.update({ where: { id: p.projectId }, data: { phase: 'developing' } });
    expect(await peek(p, none.identifier)).not.toHaveProperty('release');
  });

  afterEach(() => vi.unstubAllEnvs());

  it('is read by a visitor of a public project, on the card alone', async () => {
    const p = await signedIn();
    const r = await aRelease(p);
    const story = await aCard(p, 'story', 'Story', { releaseId: r.id });
    await aCard(p, 'subtask', 'Child', { parentId: story.id, releaseId: r.id });
    await adminDb.project.update({
      where: { id: p.projectId },
      data: projectAccessData('public'),
    });
    vi.stubEnv('MOTIR_CLOUD', 'true');
    const visitor = await consentedVisitor(p.at.key);
    const detail = await workItemsService.getIssueDetail(p.projectId, story.identifier, visitor);
    expect(detail.item.release).toMatchObject({ version: '1.0' });
    expect(detail.children[0]).not.toHaveProperty('release');
    const view = await workItemsService.getVisitorQuickView(story.identifier, visitor, 'en');
    expect(view.release).toMatchObject({ version: '1.0' });
    expect(view.canPlan).toBe(false);
  });
});
