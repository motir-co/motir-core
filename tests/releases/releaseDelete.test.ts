import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ current: null as { userId: string } | null }));
vi.mock('@/lib/auth/requireCompliantSession', () => ({
  requireCompliantWorkspaceContext: async () => ({ ok: true, ctx: session.current }),
}));

import { DELETE } from '@/app/api/projects/[key]/releases/[releaseId]/route';
import type { WorkItem } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { workItemRevisionsService } from '@/lib/services/workItemRevisionsService';
import { dayOf } from '@/lib/releases/releaseDay';
import { releaseService } from '@/lib/services/releaseService';
import { usersService } from '@/lib/services/usersService';
import { workItemReleaseService } from '@/lib/services/workItemReleaseService';
import { workspacesService } from '@/lib/services/workspacesService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  aCard,
  aGate,
  aRelease,
  cardRow,
  liveProject,
  putInto,
  type LiveProject,
} from '../helpers/releaseCardFixtures';
import { addToProjectAs, createCustomRoleAs } from '../helpers/workspaceRoleFixtures';

// Deleting a release that has cards (Story MOTIR-7139 · MOTIR-13922): one save moves them to
// another open release or takes them out, and a delete that made no choice is refused.

beforeEach(async () => {
  await truncateAuthTables(adminDb);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function signedIn() {
  const p = await liveProject();
  session.current = p.ctx;
  return p;
}
/** `body` left out sends none. */
async function remove(p: LiveProject, releaseId: string, body?: unknown) {
  const res = await DELETE(
    new Request('http://localhost/x', {
      method: 'DELETE',
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ key: p.at.key, releaseId }) },
  );
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}
const versions = async () =>
  (await adminDb.release.findMany({ orderBy: { version: 'asc' } })).map((r) => r.version);
const everything = async () => ({
  releases: await adminDb.release.findMany({ orderBy: { id: 'asc' } }),
  cards: await adminDb.workItem.findMany({ orderBy: { id: 'asc' } }),
  revisions: await adminDb.workItemRevision.count(),
  gates: await adminDb.approvalGate.findMany(),
});
const lastChange = async (card: WorkItem) => {
  const entry = await adminDb.workItemRevision.findFirstOrThrow({
    where: { workItemId: card.id },
    orderBy: [{ changedAt: 'desc' }, { id: 'desc' }],
  });
  return { by: entry.changedById, diff: entry.diff };
};

/** A release with a story and its done child, a held card, one in review and an archived one. */
async function aFullRelease(p: LiveProject) {
  const release = await aRelease(p, '1.0');
  const story = await aCard(p, 'story', 'Story');
  const child = await aCard(p, 'subtask', 'Child', { parentId: story.id });
  const held = await aCard(p, 'task', 'Held');
  const started = await aCard(p, 'task', 'Started');
  const archived = await aCard(p, 'task', 'Archived');
  await putInto(p, release.id, story, held, started, archived);
  const since = new Date('2026-12-01T00:00:00Z');
  const set = (card: WorkItem, data: object) =>
    adminDb.workItem.update({ where: { id: card.id }, data });
  await set(child, { status: 'done' });
  await set(held, { releaseHeldSince: since });
  await set(started, { status: 'in_review' });
  await set(archived, { archivedAt: new Date() });
  await aGate(p, started.id, 'pull_request_approval');
  return { release, cards: [story, child, held, started, archived], started, child, story };
}

describe('the cards of a deleted release', () => {
  it('all go to the chosen release, and nothing else about them changes', async () => {
    const p = await signedIn();
    const { release, cards, child, story } = await aFullRelease(p);
    const next = await aRelease(p, '2.0');
    const before = await everything();
    expect((await remove(p, release.id, { moveCardsTo: next.id })).status).toBe(204);

    const after = await everything();
    expect(await versions()).toEqual(['2.0']);
    expect(after.cards).toEqual(
      before.cards.map((card) => ({
        ...card,
        releaseId: next.id,
        updatedAt: after.cards.find(({ id }) => id === card.id)!.updatedAt,
      })),
    );
    expect(after.gates).toEqual(before.gates);
    expect(after.revisions).toBe(before.revisions + cards.length);
    expect(await lastChange(child)).toEqual({
      by: p.ownerId,
      diff: { release: { from: '1.0', to: '2.0', addedWith: story.identifier } },
    });
  });

  it('or are all taken out, and keep their status and their hold', async () => {
    const p = await signedIn();
    const { release, cards, started, child, story } = await aFullRelease(p);
    const before = await everything();
    expect((await remove(p, release.id, { moveCardsTo: null })).status).toBe(204);
    const after = await everything();
    expect(after.cards).toEqual(
      before.cards.map((card) => ({
        ...card,
        releaseId: null,
        releaseAddedByPerson: false,
        releaseAddedWithId: null,
        updatedAt: after.cards.find(({ id }) => id === card.id)!.updatedAt,
      })),
    );
    expect(after.cards).toHaveLength(cards.length);
    expect(after.gates).toEqual(before.gates);
    expect((await cardRow(started.id)).status).toBe('in_review');
    expect((await lastChange(child)).diff).toEqual({
      release: { from: '1.0', to: null, addedWith: story.identifier },
    });
  });

  it('can move on the chosen release’s own date, and out of one that is late', async () => {
    const p = await signedIn();
    const today = await aRelease(p, '2.0', dayOf(new Date()));
    const late = await aRelease(p, '1.0', '2001-01-01');
    const card = await aCard(p, 'task', 'Card', { releaseId: late.id });
    expect((await remove(p, late.id, { moveCardsTo: today.id })).status).toBe(204);
    expect((await cardRow(card.id)).releaseId).toBe(today.id);
  });

  it('go with a delete by someone who may not edit cards', async () => {
    const p = await signedIn();
    const release = await aRelease(p);
    const card = await aCard(p, 'task', 'Card', { releaseId: release.id });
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
    expect((await remove(p, release.id, { moveCardsTo: null })).status).toBe(204);
    expect((await lastChange(card)).by).toBe(user.id);
  });
});

describe('no choice', () => {
  it('is refused with the number its page shows', async () => {
    const p = await signedIn();
    const { release } = await aFullRelease(p);
    const before = await everything();
    for (const body of [undefined, {}, { other: 1 }])
      expect(await remove(p, release.id, body)).toMatchObject({
        status: 409,
        body: { code: 'RELEASE_HAS_CARDS', cardCount: 4 },
      });
    expect(await everything()).toEqual(before);
  });

  it('is enough with no cards, and with archived ones, which end in no release', async () => {
    const p = await signedIn();
    const empty = await aRelease(p, '1.0');
    expect((await remove(p, empty.id)).status).toBe(204);
    const release = await aRelease(p, '2.0');
    const card = await aCard(p, 'task', 'Archived', { releaseId: release.id });
    await adminDb.workItem.update({ where: { id: card.id }, data: { archivedAt: new Date() } });
    expect((await remove(p, release.id)).status).toBe(204);
    expect((await cardRow(card.id)).releaseId).toBeNull();
    expect((await lastChange(card)).diff).toMatchObject({ release: { from: '2.0', to: null } });
  });
});

describe('a choice that is refused changes nothing', () => {
  it('because the chosen release takes no cards, naming another open one or none', async () => {
    const p = await signedIn();
    const { release } = await aFullRelease(p);
    const out = await aRelease(p, '0.9');
    await adminDb.release.update({ where: { id: out.id }, data: { stage: 'released' } });
    const late = await aRelease(p, '0.8', '2001-01-01');
    const refused = async (next: object | null) => {
      const before = await everything();
      for (const { id } of [out, late])
        expect(await remove(p, release.id, { moveCardsTo: id })).toMatchObject({
          status: 409,
          body: { code: 'RELEASE_NOT_OPEN', nextOpenRelease: next },
        });
      expect(await everything()).toEqual(before);
    };
    // The one being deleted is open, and is never suggested.
    await refused(null);
    const next = await aRelease(p, '3.0');
    await refused({ id: next.id, version: '3.0' });
  });

  it('because the chosen release is this one, or not there', async () => {
    const p = await signedIn();
    const { release } = await aFullRelease(p);
    const elsewhere = await aRelease(await liveProject('OTHER'));
    session.current = p.ctx;
    const before = await everything();
    for (const id of [release.id, 'nope', elsewhere.id])
      expect(await remove(p, release.id, { moveCardsTo: id })).toMatchObject({
        status: 404,
        body: { code: 'RELEASE_NOT_FOUND', releaseId: id },
      });
    expect(await everything()).toEqual(before);
  });

  it('because it is malformed', async () => {
    const p = await signedIn();
    const release = await aRelease(p);
    for (const body of [
      { moveCardsTo: 1 },
      { moveCardsTo: '' },
      { moveCardsTo: '\u0000' },
      [],
      'x',
    ])
      expect(await remove(p, release.id, body)).toMatchObject({
        status: 400,
        body: { code: 'BAD_REQUEST' },
      });
    expect(await versions()).toEqual(['1.0']);
  });

  it('because a part of the save failed', async () => {
    const p = await signedIn();
    const { release } = await aFullRelease(p);
    const before = await everything();
    const broken = vi
      .spyOn(workItemRevisionsService, 'recordRevisions')
      .mockRejectedValueOnce(new Error('broken'));
    await expect(remove(p, release.id, { moveCardsTo: null })).rejects.toThrow('broken');
    broken.mockRestore();
    expect(await everything()).toEqual(before);
  });
});

describe('at the same moment', () => {
  it('a card being put in follows the choice or finds the release gone', async () => {
    const p = await signedIn();
    const [release, next] = [await aRelease(p, '1.0'), await aRelease(p, '2.0')];
    await aCard(p, 'task', 'Inside', { releaseId: release.id });
    const card = await aCard(p, 'task', 'Joining');
    const [saved, deleted] = await Promise.all([
      workItemReleaseService
        .saveCards({ ...p.at, cardIds: [card.id], releaseId: release.id, confirmedCardIds: [] })
        .then(
          () => 'in',
          (err: { code: string }) => err.code,
        ),
      releaseService.deleteRelease({ ...p.at, releaseId: release.id, moveCardsTo: next.id }),
    ]);
    expect(deleted).toBeUndefined();
    expect([
      ['in', next.id],
      ['RELEASE_NOT_FOUND', null],
    ]).toContainEqual([saved, (await cardRow(card.id)).releaseId]);
  });

  it('the first of two deletes decides where the cards go', async () => {
    const p = await signedIn();
    const [release, next] = [await aRelease(p, '1.0'), await aRelease(p, '2.0')];
    const card = await aCard(p, 'task', 'Card', { releaseId: release.id });
    const answers = await Promise.all([
      remove(p, release.id, { moveCardsTo: next.id }),
      remove(p, release.id, { moveCardsTo: null }),
    ]);
    expect(answers.map(({ status }) => status).sort()).toEqual([204, 404]);
    const moved = answers[0]!.status === 204;
    expect((await cardRow(card.id)).releaseId).toBe(moved ? next.id : null);
  });
});
