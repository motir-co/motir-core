// MOTIR-13913 — what putting cards into a release would do, and the save that does it,
// against real Postgres.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import type { ReleaseCardsReviewDto } from '@/lib/dto/releases';
import { ProjectAccessDeniedError, ProjectNotFoundError } from '@/lib/projects/errors';
import { dayOf } from '@/lib/releases/releaseDay';
import { projectMembersService } from '@/lib/services/projectMembersService';
import { parentStatusRollupService } from '@/lib/services/parentStatusRollupService';
import { RELEASE_SAVE_BUDGET } from '@/lib/services/releaseCardWrites';
import { releaseService } from '@/lib/services/releaseService';
import { usersService } from '@/lib/services/usersService';
import { workItemReleaseService } from '@/lib/services/workItemReleaseService';
import { workItemsService } from '@/lib/services/workItemsService';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { createTestWorkItems } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  aCard,
  aGate,
  aRelease,
  cardRow,
  liveProject,
  putInto,
  SOON,
  type LiveProject,
} from '../helpers/releaseCardFixtures';
import { connectRepairRepo, deliveredPr } from '../helpers/repairFixtures';
import { addToProjectAs } from '../helpers/workspaceRoleFixtures';

beforeEach(async () => {
  await truncateAuthTables(adminDb);
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const today = () => dayOf(new Date());
const daysFromNow = (days: number) => dayOf(new Date(Date.now() + days * 86_400_000));

const review = (p: LiveProject, cardIds: string[], releaseId: string | null) =>
  workItemReleaseService.reviewCards({ ...p.at, cardIds, release: { releaseId } });
type SaveOptions = { skipDone?: boolean; confirmedCardIds?: string[] };
const save = (
  p: LiveProject,
  cardIds: string[],
  releaseId: string | null,
  options: SaveOptions = {},
) => workItemReleaseService.saveCards({ ...p.at, cardIds, releaseId, ...options });

/** The review as titles, with the title of the parent that brings each card. */
async function titled(answer: ReleaseCardsReviewDto) {
  const titleOf = new Map(
    (await adminDb.workItem.findMany({ select: { id: true, title: true } })).map((w) => [
      w.id,
      w.title,
    ]),
  );
  return Object.fromEntries(
    Object.entries(answer)
      .filter(([, cards]) => cards.length > 0)
      .map(([list, cards]) => [
        list,
        cards.map((c: { title: string; pickedParentId: string | null }) =>
          c.pickedParentId ? `${c.title} < ${titleOf.get(c.pickedParentId)}` : c.title,
        ),
      ]),
  );
}

const releaseEntries = async (workItemId: string) =>
  (
    await adminDb.workItemRevision.findMany({
      where: { workItemId, changeKind: 'updated' },
      orderBy: [{ changedAt: 'asc' }, { id: 'asc' }],
    })
  ).flatMap(({ diff, changedById }) => {
    const { release } = diff as { release?: unknown };
    return release ? [{ release, changedById }] : [];
  });
const movesAnnounced = async () =>
  (await adminDb.jobEvent.findMany({ where: { name: 'work-item/transitioned' } })).map(
    (e) => e.data as { workItemId: string; fromStatusKey: string; toStatusKey: string },
  );
const everything = async () => ({
  cards: await adminDb.workItem.findMany({ orderBy: { id: 'asc' } }),
  gates: await adminDb.approvalGate.findMany({ orderBy: { id: 'asc' } }),
  history: await adminDb.workItemRevision.count(),
  releases: await adminDb.release.findMany({ orderBy: { id: 'asc' } }),
  events: await adminDb.jobEvent.count(),
});

/** An epic with two stories, and a done story that still has an open task. */
async function aTree(p: LiveProject) {
  const epic = await aCard(p, 'epic', 'Epic');
  const story = await aCard(p, 'story', 'Story', { parentId: epic.id });
  const planned = await aCard(p, 'subtask', 'Planned', { parentId: story.id });
  const started = await aCard(p, 'subtask', 'Started', {
    parentId: story.id,
    status: 'in_progress',
  });
  const finished = await aCard(p, 'subtask', 'Finished', { parentId: story.id, status: 'done' });
  const doneStory = await aCard(p, 'story', 'Done story', { parentId: epic.id, status: 'done' });
  const leftover = await aCard(p, 'subtask', 'Leftover', { parentId: doneStory.id });
  return { epic, story, planned, started, finished, doneStory, leftover };
}

describe('which cards a release change reaches', () => {
  it('takes a card of every kind, moves it on and clears it', async () => {
    const p = await liveProject();
    const [one, two] = [await aRelease(p, '1.0'), await aRelease(p, '2.0')];
    for (const kind of ['epic', 'story', 'task', 'bug'] as const) {
      const card = await aCard(p, kind, kind);
      await putInto(p, one.id, card);
      expect(await cardRow(card.id)).toMatchObject({
        releaseId: one.id,
        releaseAddedByPerson: true,
        releaseAddedWithId: null,
      });
      expect(await titled(await putInto(p, two.id, card))).toMatchObject({
        added: [kind],
        leaving: [kind],
      });
      expect((await cardRow(card.id)).releaseId).toBe(two.id);
      expect(await titled(await putInto(p, null, card))).toEqual({ cleared: [kind] });
      expect(await cardRow(card.id)).toMatchObject({
        releaseId: null,
        releaseAddedByPerson: false,
        releaseAddedWithId: null,
      });
    }
  });

  it('brings every unfinished card below a parent, also under a done one', async () => {
    const p = await liveProject();
    const tree = await aTree(p);
    const release = await aRelease(p);
    const answer = await review(p, [tree.epic.id, tree.story.id], release.id);

    expect(await titled(answer)).toEqual({
      added: ['Epic', 'Story < Epic', 'Planned < Epic', 'Started < Epic', 'Leftover < Epic'],
      skippedDone: ['Finished < Epic', 'Done story < Epic'],
      movesToToDo: ['Started < Epic'],
    });
    expect(answer.added[0]).toEqual({
      id: tree.epic.id,
      key: tree.epic.identifier,
      title: 'Epic',
      kind: 'epic',
      status: 'todo',
      pickedParentId: null,
    });

    const saved = await save(p, [tree.epic.id, tree.story.id], release.id, {
      confirmedCardIds: [tree.started.id, tree.planned.id],
    });
    expect(saved).toEqual(answer);
    for (const card of [tree.story, tree.planned, tree.started, tree.leftover]) {
      expect(await cardRow(card.id)).toMatchObject({
        releaseId: release.id,
        releaseAddedWithId: tree.epic.id,
      });
    }
    expect((await cardRow(tree.finished.id)).releaseId).toBeNull();
    expect((await cardRow(tree.doneStory.id)).releaseId).toBeNull();
  });

  it('leaves out archived children and those in triage, with everything below them', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const epic = await aCard(p, 'epic', 'Epic');
    const archived = await aCard(p, 'story', 'Archived', { parentId: epic.id });
    await aCard(p, 'subtask', 'Below archived', { parentId: archived.id });
    const triaged = await aCard(p, 'story', 'In triage', { parentId: epic.id });
    await adminDb.workItem.update({
      where: { id: archived.id },
      data: { archivedAt: new Date() },
    });
    await adminDb.workItem.update({ where: { id: triaged.id }, data: { triagedAt: new Date() } });
    expect(await titled(await review(p, [epic.id], release.id))).toEqual({ added: ['Epic'] });
    // Picked itself, an archived card is edited as it is today.
    expect(await titled(await review(p, [epic.id, archived.id], release.id))).toEqual({
      added: ['Epic', 'Archived', 'Below archived < Archived'],
    });
  });

  it('clears a parent with its unfinished children in the same release', async () => {
    const p = await liveProject();
    const tree = await aTree(p);
    const [one, two] = [await aRelease(p, '1.0'), await aRelease(p, '2.0')];
    await putInto(p, one.id, tree.epic);
    await putInto(p, two.id, tree.leftover);
    await adminDb.workItem.update({ where: { id: tree.planned.id }, data: { status: 'done' } });
    const answer = await putInto(p, null, tree.epic);
    expect(await titled(answer)).toEqual({
      cleared: ['Epic', 'Story < Epic', 'Started < Epic'],
      skippedDone: ['Planned < Epic'],
    });
    expect((await cardRow(tree.leftover.id)).releaseId).toBe(two.id);
    expect((await cardRow(tree.planned.id)).releaseId).toBe(one.id);
    // The finished card, picked itself.
    expect(await titled(await putInto(p, null, tree.planned))).toEqual({ cleared: ['Planned'] });
    expect(await titled(await putInto(p, null, tree.planned))).toEqual({ unchanged: ['Planned'] });
  });

  it('lists cards that are already in the release as unchanged, and writes nothing on them', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const story = await aCard(p, 'story', 'Story');
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id });
    await putInto(p, release.id, child);
    await adminDb.workItem.update({ where: { id: child.id }, data: { status: 'done' } });
    const before = await cardRow(child.id);
    expect(await titled(await putInto(p, release.id, story, child))).toEqual({
      added: ['Story'],
      unchanged: ['Child < Story'],
    });
    expect(await cardRow(child.id)).toEqual(before);
    expect(await releaseEntries(child.id)).toHaveLength(1);
  });
});

describe('the refusals', () => {
  it('refuses a picked card that is done, whatever its status is called', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const open = await aCard(p, 'task', 'Open');
    const done = await aCard(p, 'task', 'Done', { status: 'done' });
    const cancelled = await aCard(p, 'task', 'Cancelled', { status: 'cancelled' });
    const picks = [open.id, done.id, cancelled.id];
    const before = await everything();
    await expect(save(p, picks, release.id)).rejects.toMatchObject({
      code: 'RELEASE_CARD_DONE',
      cards: [done, cancelled].map(({ id, identifier, title }) => ({ id, key: identifier, title })),
    });
    await expect(
      save(p, [done.id, cancelled.id], release.id, { skipDone: true }),
    ).rejects.toMatchObject({ code: 'RELEASE_CARD_DONE' });
    expect(await everything()).toEqual(before);
    // The review goes on, and the save does with `skipDone`.
    const answer = await review(p, picks, release.id);
    expect(await titled(answer)).toEqual({ added: ['Open'], skippedDone: ['Done', 'Cancelled'] });
    expect(await save(p, picks, release.id, { skipDone: true })).toEqual(answer);
    expect((await cardRow(done.id)).releaseId).toBeNull();
  });

  it('does not bring the children of a done parent that was skipped', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const tree = await aTree(p);
    const other = await aCard(p, 'task', 'Other');
    expect(
      await titled(await save(p, [tree.doneStory.id, other.id], release.id, { skipDone: true })),
    ).toEqual({ added: ['Other'], skippedDone: ['Done story'] });
  });

  it('keeps a done card in its release, whoever is moved', async () => {
    const p = await liveProject();
    const [one, two] = [await aRelease(p, '1.0'), await aRelease(p, '2.0')];
    const story = await aCard(p, 'story', 'Story');
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id });
    await putInto(p, one.id, story);
    await adminDb.workItem.update({ where: { id: child.id }, data: { status: 'done' } });
    await expect(save(p, [child.id], two.id)).rejects.toMatchObject({ code: 'RELEASE_CARD_DONE' });
    expect(await titled(await putInto(p, two.id, story))).toMatchObject({
      added: ['Story'],
      skippedDone: ['Child < Story'],
    });
    expect((await cardRow(child.id)).releaseId).toBe(one.id);
  });

  it('refuses a release that is not open, and names the next one that is', async () => {
    const p = await liveProject();
    const card = await aCard(p, 'task', 'Card');
    const past = await aRelease(p, '0.9', daysFromNow(-1));
    const gone = await aRelease(p, '0.8', SOON);
    await adminDb.release.update({ where: { id: gone.id }, data: { stage: 'released' } });
    const before = await everything();
    for (const closed of [past, gone]) {
      for (const ask of [review, save]) {
        await expect(ask(p, [card.id], closed.id)).rejects.toMatchObject({
          code: 'RELEASE_NOT_OPEN',
          nextOpenRelease: null,
        });
      }
    }
    expect(await everything()).toEqual(before);
    await aRelease(p, '3.0', SOON);
    await aRelease(p, '1.10', daysFromNow(2));
    const next = await aRelease(p, '1.9', daysFromNow(2));
    await expect(save(p, [card.id], past.id)).rejects.toMatchObject({
      nextOpenRelease: { id: next.id, version: '1.9', releaseDate: daysFromNow(2) },
    });
  });

  it('takes cards on the day itself, and says in the list which releases do', async () => {
    const p = await liveProject();
    const card = await aCard(p, 'task', 'Card');
    const release = await aRelease(p, '1.0', today());
    await aRelease(p, '0.9', daysFromNow(-1));
    const gone = await aRelease(p, '0.8');
    await adminDb.release.update({ where: { id: gone.id }, data: { stage: 'released' } });
    expect(
      (await releaseService.listReleases(p.at)).map(({ version, open }) => [version, open]),
    ).toEqual([
      ['0.9', false],
      ['1.0', true],
      ['0.8', false],
    ]);
    await putInto(p, release.id, card);
    expect((await cardRow(card.id)).releaseId).toBe(release.id);
  });

  it('reviews the date of a release that is not saved yet', async () => {
    const p = await liveProject();
    const card = await aCard(p, 'task', 'Card');
    const held = await aRelease(p, '1.0');
    await putInto(p, held.id, card);
    const on = (releaseDate: string) =>
      workItemReleaseService.reviewCards({ ...p.at, cardIds: [card.id], release: { releaseDate } });
    const before = await everything();
    const answer = await on(today());
    expect(answer.leaving[0]!.release).toEqual({
      id: held.id,
      version: '1.0',
      releaseDate: SOON,
      stage: 'planned',
    });
    await expect(on(daysFromNow(-1))).rejects.toMatchObject({
      code: 'RELEASE_NOT_OPEN',
      nextOpenRelease: { id: held.id },
    });
    await expect(on('2027-02-30')).rejects.toMatchObject({ code: 'RELEASE_DATE_INVALID' });
    expect(await everything()).toEqual(before);
  });

  it('knows no release and no card of another project or workspace', async () => {
    const [p, other] = [await liveProject('ACME'), await liveProject('OTHER')];
    const [mine, theirs] = [await aCard(p, 'task', 'Mine'), await aCard(other, 'task', 'Theirs')];
    const [here, there] = [await aRelease(p), await aRelease(other)];
    for (const ask of [review, save]) {
      await expect(ask(p, [mine.id], there.id)).rejects.toMatchObject({
        code: 'RELEASE_NOT_FOUND',
      });
      await expect(ask(p, [mine.id, theirs.id], here.id)).rejects.toMatchObject({
        code: 'WORK_ITEM_NOT_FOUND',
      });
      await expect(
        ask({ ...p, at: { ...p.at, key: 'NOPE' } }, [mine.id], here.id),
      ).rejects.toBeInstanceOf(ProjectNotFoundError);
    }
    expect((await cardRow(mine.id)).releaseId).toBeNull();
  });

  it('refuses a person who may not edit cards, who still reads the release', async () => {
    const p = await liveProject();
    const card = await aCard(p, 'task', 'Card');
    const release = await aRelease(p);
    await putInto(p, release.id, card);
    const user = await usersService.createUser({
      email: 'viewer@example.com',
      password: 'hunter2hunter2',
      name: 'Viewer',
    });
    await adminDb.workspaceMembership.create({
      data: { userId: user.id, workspaceId: p.workspaceId, workspaceRole: 'member' },
    });
    const admin = { key: p.projectIdentifier, actorUserId: p.ownerId, ctx: p.ctx };
    await projectMembersService.setAccessMode({ ...admin, mode: 'members' });
    await addToProjectAs({ ...admin, targetUserId: user.id, role: 'viewer' });
    const viewer = {
      ...p,
      at: { ...p.at, ctx: { userId: user.id, workspaceId: p.workspaceId } },
    };
    await expect(save(viewer, [card.id], null)).rejects.toBeInstanceOf(ProjectAccessDeniedError);
    await expect(review(viewer, [card.id], null)).rejects.toBeInstanceOf(ProjectAccessDeniedError);
    const read = await workItemsService.getIssueDetail(p.projectId, card.identifier, viewer.at.ctx);
    expect(read.item.release?.version).toBe('1.0');
  });

  it('refuses a developing project, whose cards carry no release', async () => {
    const p = await liveProject();
    const card = await aCard(p, 'task', 'Card');
    const release = await aRelease(p);
    await putInto(p, release.id, card);
    await adminDb.project.update({ where: { id: p.projectId }, data: { phase: 'developing' } });
    for (const ask of [review, save]) {
      await expect(ask(p, [card.id], null)).rejects.toMatchObject({ code: 'PROJECT_NOT_LIVE' });
    }
    const read = await workItemsService.getIssueDetail(p.projectId, card.identifier, p.ctx);
    expect(read.item.release).toBeNull();
  });
});

describe('the move to To Do and the hold', () => {
  it('lists started cards in no release, and no others', async () => {
    const p = await liveProject();
    const [one, two] = [await aRelease(p, '1.0'), await aRelease(p, '2.0')];
    const story = await aCard(p, 'story', 'Story', { status: 'in_progress' });
    await aCard(p, 'subtask', 'In review', { parentId: story.id, status: 'in_review' });
    await aCard(p, 'subtask', 'Planning', { parentId: story.id, status: 'planning' });
    await aCard(p, 'subtask', 'To plan', { parentId: story.id, status: 'to_plan' });
    await aCard(p, 'subtask', 'Blocked', { parentId: story.id, status: 'blocked' });
    await aCard(p, 'subtask', 'Elsewhere', {
      parentId: story.id,
      status: 'in_progress',
      releaseId: one.id,
    });
    const answer = await review(p, [story.id], two.id);
    expect(await titled(answer)).toEqual({
      added: [
        'Story',
        'In review < Story',
        'Planning < Story',
        'To plan < Story',
        'Blocked < Story',
        'Elsewhere < Story',
      ],
      leaving: ['Elsewhere < Story'],
      keepsStatus: ['Planning < Story', 'To plan < Story'],
      movesToToDo: ['In review < Story'],
    });
    await expect(save(p, [story.id], two.id)).rejects.toMatchObject({
      code: 'RELEASE_MOVE_UNCONFIRMED',
      review: answer,
    });
  });

  it('moves and holds the confirmed cards, also with no step to To Do', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    await adminDb.workflowTransition.deleteMany({ where: { projectId: p.projectId } });
    const card = await aCard(p, 'task', 'Card', { status: 'in_review' });
    const late = await aCard(p, 'task', 'Late');
    const picks = [card.id, late.id];
    await adminDb.workItem.update({ where: { id: late.id }, data: { status: 'in_progress' } });
    const before = await everything();
    await expect(save(p, picks, release.id, { confirmedCardIds: [card.id] })).rejects.toMatchObject(
      {
        code: 'RELEASE_MOVE_UNCONFIRMED',
        review: { movesToToDo: [{ title: 'Card' }, { title: 'Late' }] },
      },
    );
    expect(await everything()).toEqual(before);

    await save(p, picks, release.id, { confirmedCardIds: [...picks, 'nobody'] });
    for (const id of picks) {
      expect(await cardRow(id)).toMatchObject({
        status: 'todo',
        releaseId: release.id,
        releaseHeldSince: expect.any(Date),
      });
    }
    expect(
      (await movesAnnounced()).map((e) => [e.workItemId, e.fromStatusKey, e.toStatusKey]).sort(),
    ).toEqual(
      [
        [card.id, 'in_review', 'todo'],
        [late.id, 'in_progress', 'todo'],
      ].sort(),
    );
  });

  it('changes nothing else on a card', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const { id } = await aCard(p, 'task', 'Card', { status: 'in_progress' });
    const card = await adminDb.workItem.update({
      where: { id },
      data: { assigneeId: p.ownerId, backlogRank: 'a5', sessionBranch: 'work/card' },
    });
    await putInto(p, release.id, card);
    const after = await cardRow(card.id);
    expect(after).toEqual({
      ...card,
      status: 'todo',
      releaseId: release.id,
      releaseAddedByPerson: true,
      releaseHeldSince: expect.any(Date),
      updatedAt: expect.any(Date),
    });
  });

  it('moves no card between two releases or out of one, and keeps its hold', async () => {
    const p = await liveProject();
    const [one, two] = [await aRelease(p, '1.0'), await aRelease(p, '2.0')];
    const since = new Date('2026-12-01T00:00:00Z');
    const card = await aCard(p, 'task', 'Card', {
      status: 'in_progress',
      releaseId: one.id,
      releaseHeldSince: since,
    });
    for (const target of [two.id, null]) {
      await save(p, [card.id], target);
      expect(await cardRow(card.id)).toMatchObject({
        status: 'in_progress',
        releaseId: target,
        releaseHeldSince: since,
      });
    }
    // A hold that outlived the release keeps its time when the card joins again.
    await putInto(p, two.id, card);
    expect(await cardRow(card.id)).toMatchObject({ status: 'todo', releaseHeldSince: since });
    expect(await movesAnnounced()).toHaveLength(1);
  });

  it('holds a waiting card with an open pull request of its own, and no other', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const repo = await connectRepairRepo(p, 'web');
    const waiting = await aCard(p, 'task', 'Waiting', { status: 'blocked' });
    await deliveredPr(p, waiting.id, repo, { headRef: 'waiting' });
    const closed = await aCard(p, 'task', 'Closed');
    await deliveredPr(p, closed.id, repo, { headRef: 'closed', state: 'closed' });
    const story = await aCard(p, 'story', 'Story');
    await deliveredPr(p, story.id, repo, { headRef: 'story' });
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id });
    const planning = await aCard(p, 'task', 'Planning', { status: 'planning' });
    await deliveredPr(p, planning.id, repo, { headRef: 'planning' });
    const inherited = await aCard(p, 'task', 'Inherited');
    await deliveredPr(p, inherited.id, repo, { headRef: 'inherited' });
    await adminDb.workItemDelivery.updateMany({
      where: { workItemId: inherited.id },
      data: { inherited: true },
    });
    await putInto(p, release.id, waiting, closed, story, planning, inherited);
    const heldTitles = (
      await adminDb.workItem.findMany({ where: { releaseHeldSince: { not: null } } })
    ).map((w) => w.title);
    expect(heldTitles).toEqual(['Waiting']);
    expect((await cardRow(waiting.id)).status).toBe('blocked');
    expect((await cardRow(child.id)).releaseId).toBe(release.id);
  });

  it('withdraws every question about a moved card, and leaves its pull request alone', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const repo = await connectRepairRepo(p, 'web');
    const card = await aCard(p, 'task', 'Card', { status: 'in_review' });
    const pr = await deliveredPr(p, card.id, repo, { headRef: 'card' });
    const partner = await aCard(p, 'task', 'Partner', { status: 'in_review' });
    await adminDb.workItemDelivery.create({
      data: {
        workspaceId: p.workspaceId,
        workItemId: partner.id,
        githubPullRequestId: pr.id,
        repoId: repo.id,
      },
    });
    const stranger = await aCard(p, 'task', 'Stranger', { status: 'in_review' });
    await deliveredPr(p, stranger.id, repo, { headRef: 'stranger' });
    const withdrawn = [
      await aGate(p, card.id, 'pull_request_approval'),
      await aGate(p, card.id, 'design_result'),
      await aGate(p, partner.id, 'pull_request_approval'),
    ];
    const kept = [
      await aGate(p, card.id, 'agent_review', 'approved'),
      await aGate(p, partner.id, 'design_result'),
      await aGate(p, stranger.id, 'pull_request_approval'),
    ];
    const deliveries = await adminDb.workItemDelivery.findMany({ orderBy: { id: 'asc' } });
    await putInto(p, release.id, card);
    const gate = (id: string) => adminDb.approvalGate.findUniqueOrThrow({ where: { id } });
    for (const { id } of withdrawn) {
      expect(await gate(id)).toMatchObject({
        state: 'superseded',
        supersededCause: 'pulled_back',
      });
    }
    for (const row of kept) expect(await gate(row.id)).toEqual(row);
    expect(await adminDb.workItemDelivery.findMany({ orderBy: { id: 'asc' } })).toEqual(deliveries);
    expect(await adminDb.githubPullRequest.findUnique({ where: { id: pr.id } })).toEqual(pr);
  });

  it("withdraws the approval of a parent's pull request that the moved card rides", async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const repo = await connectRepairRepo(p, 'web');
    const epic = await aCard(p, 'epic', 'Epic');
    await deliveredPr(p, epic.id, repo, { headRef: 'epic' });
    const story = await aCard(p, 'story', 'Story', { parentId: epic.id, status: 'in_review' });
    await deliveredPr(p, story.id, repo, { headRef: 'story' });
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id, status: 'in_review' });
    const onStory = await aGate(p, story.id, 'pull_request_approval');
    const receipt = await aGate(p, story.id, 'acceptance_result');
    const onEpic = await aGate(p, epic.id, 'pull_request_approval');
    await putInto(p, release.id, child);
    const stateOf = async (id: string) =>
      (await adminDb.approvalGate.findUniqueOrThrow({ where: { id } })).state;
    expect(await stateOf(onStory.id)).toBe('superseded');
    expect(await stateOf(receipt.id)).toBe('superseded');
    expect(await stateOf(onEpic.id)).toBe('awaiting');
    expect((await cardRow(story.id)).status).toBe('in_review');
  });
});

describe('the parents that follow', () => {
  const names = (answer: ReleaseCardsReviewDto) => answer.parentsToToDo.map((c) => c.title);

  it('names exactly those the shipped recompute then sends to To Do', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    await adminDb.project.update({
      where: { id: p.projectId },
      data: { autoRollupParentStatus: true },
    });
    const epic = await aCard(p, 'epic', 'Epic', { status: 'in_progress' });
    const all = await aCard(p, 'story', 'All', { parentId: epic.id, status: 'in_review' });
    const a = await aCard(p, 'subtask', 'A', { parentId: all.id, status: 'in_review' });
    await aCard(p, 'subtask', 'A done', { parentId: all.id, status: 'done' });
    const part = await aCard(p, 'story', 'Part', { parentId: epic.id, status: 'in_progress' });
    const b = await aCard(p, 'subtask', 'B', { parentId: part.id, status: 'in_progress' });
    await aCard(p, 'subtask', 'C', { parentId: part.id, status: 'implemented' });
    const lone = await aCard(p, 'story', 'Lone', { parentId: epic.id, status: 'blocked' });
    await aCard(p, 'subtask', 'D', { parentId: lone.id, status: 'in_progress' });

    expect(names(await review(p, [a.id, b.id], release.id))).toEqual(['All']);
    const whole = await review(p, [epic.id], release.id);
    // The blocked story is already at the to-do level, where a person put it.
    expect(await titled(whole)).toMatchObject({
      parentsToToDo: ['Epic', 'All < Epic', 'Part < Epic'],
    });

    await putInto(p, release.id, epic);
    for (const parent of [all, part, lone, epic]) {
      await parentStatusRollupService.recomputeParent(parent.id, p.workspaceId);
    }
    for (const parent of [epic, all, part]) expect((await cardRow(parent.id)).status).toBe('todo');
    expect((await cardRow(lone.id)).status).toBe('blocked');
  });

  it('names none where parents do not follow, or a mark keeps one finished', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const setting = (autoRollupParentStatus: boolean) =>
      adminDb.project.update({ where: { id: p.projectId }, data: { autoRollupParentStatus } });
    const story = await aCard(p, 'story', 'Story', { status: 'done' });
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id, status: 'in_progress' });
    await setting(false);
    expect(names(await review(p, [child.id], release.id))).toEqual([]);
    await setting(true);
    expect(names(await review(p, [child.id], release.id))).toEqual(['Story']);
    await adminDb.workItem.update({ where: { id: story.id }, data: { obsolescence: 'outdated' } });
    expect(names(await review(p, [child.id], release.id))).toEqual([]);
  });
});

describe('History', () => {
  it('keeps the versions and the parent after the release and the parent are gone', async () => {
    const p = await liveProject();
    const [one, two] = [await aRelease(p, '1.0'), await aRelease(p, '2.0')];
    const story = await aCard(p, 'story', 'Story');
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id });
    await putInto(p, one.id, story);
    await putInto(p, two.id, child);
    await putInto(p, one.id, story);
    await putInto(p, null, story);
    await releaseService.deleteRelease({ ...p.at, releaseId: one.id, moveCardsTo: null });
    const entry = (from: string | null, to: string | null, addedWith: string | null) => ({
      release: { from, to, addedWith },
      changedById: p.ownerId,
    });
    expect(await releaseEntries(child.id)).toEqual([
      entry(null, '1.0', story.identifier),
      entry('1.0', '2.0', null),
      entry('2.0', '1.0', story.identifier),
      entry('1.0', null, story.identifier),
    ]);
  });
});

describe('one save, whole or not at all', () => {
  it("stores a release and its cards inside a caller's save, and announces after it", async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const card = await aCard(p, 'task', 'Card', { status: 'in_progress' });
    const input = {
      ...p.at,
      cardIds: [card.id],
      releaseId: release.id,
      confirmedCardIds: [card.id],
    };
    const before = await everything();
    await expect(
      withWorkspaceContext(
        p.ctx,
        async (tx) => {
          await workItemReleaseService.saveCards(input, tx);
          throw new Error('the caller fails');
        },
        RELEASE_SAVE_BUDGET,
      ),
    ).rejects.toThrow('the caller fails');
    expect(await everything()).toEqual(before);

    await withWorkspaceContext(
      p.ctx,
      async (tx) => {
        await workItemReleaseService.saveCards(input, tx);
        expect(await movesAnnounced()).toEqual([]);
      },
      RELEASE_SAVE_BUDGET,
    );
    expect(await movesAnnounced()).toHaveLength(1);
  });

  it('says so when a caller has nothing to announce through', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const card = await aCard(p, 'task', 'Card', { status: 'in_progress' });
    await adminDb.$transaction((tx) =>
      workItemReleaseService.saveCards(
        { ...p.at, cardIds: [card.id], releaseId: release.id, confirmedCardIds: [card.id] },
        tx as never,
      ),
    );
    expect((await cardRow(card.id)).status).toBe('todo');
    expect(await movesAnnounced()).toEqual([]);
  });

  it('runs two saves of one card after each other', async () => {
    const p = await liveProject();
    const releases = [await aRelease(p, '1.0'), await aRelease(p, '2.0')];
    const card = await aCard(p, 'task', 'Card');
    await Promise.all(releases.map((release) => save(p, [card.id], release.id)));
    const [first, second] = (await releaseEntries(card.id)).map(
      (e) => e.release as { from: string | null; to: string },
    );
    expect(first!.from).toBeNull();
    expect(second!.from).toBe(first!.to);
    const last = releases.find((r) => r.version === second!.to)!;
    expect((await cardRow(card.id)).releaseId).toBe(last.id);
  });

  it('judges a card that finishes, and a release that goes, by what it then finds', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const card = await aCard(p, 'task', 'Card');
    let saving!: Promise<unknown>;
    await adminDb.$transaction(async (tx) => {
      await tx.workItem.update({ where: { id: card.id }, data: { status: 'done' } });
      saving = save(p, [card.id], release.id).catch((err: unknown) => err);
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(await saving).toMatchObject({ code: 'RELEASE_CARD_DONE' });

    const open = await aCard(p, 'task', 'Open');
    await adminDb.$transaction(async (tx) => {
      await tx.project.update({ where: { id: p.projectId }, data: { name: 'Held' } });
      await tx.release.delete({ where: { id: release.id } });
      saving = save(p, [open.id], release.id).catch((err: unknown) => err);
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(await saving).toMatchObject({ code: 'RELEASE_NOT_FOUND' });
    expect((await cardRow(open.id)).releaseId).toBeNull();
  });
});

describe('deleting', () => {
  it('a release takes every card out of it, done and archived ones included', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const since = new Date('2026-12-01T00:00:00Z');
    const story = await aCard(p, 'story', 'Story');
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id });
    const held = await aCard(p, 'task', 'Held', { releaseId: release.id, releaseHeldSince: since });
    await putInto(p, release.id, story);
    await adminDb.workItem.update({
      where: { id: child.id },
      data: { status: 'done', archivedAt: new Date() },
    });
    await releaseService.deleteRelease({ ...p.at, releaseId: release.id, moveCardsTo: null });
    for (const { id } of [story, child, held]) {
      expect(await cardRow(id)).toMatchObject({
        releaseId: null,
        releaseAddedByPerson: false,
        releaseAddedWithId: null,
      });
    }
    expect(await cardRow(held.id)).toMatchObject({ status: 'todo', releaseHeldSince: since });
    expect((await cardRow(child.id)).status).toBe('done');
    expect((await releaseEntries(child.id)).at(-1)!.release).toEqual({
      from: '1.0',
      to: null,
      addedWith: story.identifier,
    });
  });

  it('a parent leaves the release of the cards that were added with it', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const story = await aCard(p, 'story', 'Story');
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id });
    await putInto(p, release.id, story);
    const home = await aCard(p, 'story', 'Home');
    await adminDb.workItem.update({ where: { id: child.id }, data: { parentId: home.id } });
    await adminDb.workItem.delete({ where: { id: story.id } });
    expect(await cardRow(child.id)).toMatchObject({
      releaseId: release.id,
      releaseAddedWithId: null,
    });
  });
});

describe('the reads', () => {
  it('carry the same release on the card, in the list and at every level of the tree', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const epic = await aCard(p, 'epic', 'Epic');
    const story = await aCard(p, 'story', 'Story', { parentId: epic.id });
    const loose = await aCard(p, 'task', 'Loose');
    await putInto(p, release.id, epic);
    const { version, releaseDate, stage } = release;
    const carried = { id: release.id, version, releaseDate, stage };
    const sort = { column: 'key', direction: 'asc' } as never;
    const of = (rows: readonly object[]) =>
      Object.fromEntries(
        rows.map((r) => {
          const row = r as { title: string; release: unknown };
          return [row.title, row.release];
        }),
      );
    const detail = (key: string) => workItemsService.getIssueDetail(p.projectId, key, p.ctx);
    expect((await detail(story.identifier)).item.release).toEqual(carried);
    expect((await detail(loose.identifier)).item.release).toBeNull();
    const list = await workItemsService.getProjectIssuesList(p.projectId, { sort }, p.ctx);
    expect(of(list.items)).toEqual({ Epic: carried, Story: carried, Loose: null });
    const roots = await workItemsService.listRootIssues(p.projectId, { sort }, p.ctx);
    expect(of(roots.rows)).toEqual({ Epic: carried, Loose: null });
    const below = await workItemsService.listChildIssues(epic.id, { sort }, p.ctx);
    expect(of(below.rows)).toEqual({ Story: carried });
    const forest = await workItemsService.getProjectTree(p.projectId, {}, p.ctx);
    expect(of(forest)).toEqual({ Epic: carried, Loose: null });
    expect(of(forest.flatMap((node) => node.children))).toEqual({ Story: carried });
  });
});

it('reviews, adds and clears an epic with 500 cards below it, 100 of them started', async () => {
  const p = await liveProject();
  const release = await aRelease(p);
  const epic = await aCard(p, 'epic', 'Epic');
  const stories = await createTestWorkItems(p, {
    kind: 'story',
    titles: Array.from({ length: 20 }, (_, i) => `Story ${i}`),
    parentId: epic.id,
  });
  for (const story of stories) {
    await createTestWorkItems(p, {
      kind: 'subtask',
      titles: Array.from({ length: 24 }, (_, i) => `${i < 5 ? 'Started' : 'Waiting'} ${i}`),
      parentId: story.id,
    });
  }
  await adminDb.workItem.updateMany({
    where: { title: { startsWith: 'Started' } },
    data: { status: 'in_progress' },
  });
  await adminDb.workItem.updateMany({ where: { status: 'open' }, data: { status: 'todo' } });
  const answer = await review(p, [epic.id], release.id);
  expect([answer.added.length, answer.movesToToDo.length]).toEqual([501, 100]);
  await putInto(p, release.id, epic);
  expect(await adminDb.workItem.count({ where: { releaseId: release.id, status: 'todo' } })).toBe(
    501,
  );
  expect((await putInto(p, null, epic)).cleared).toHaveLength(501);
}, 90_000);
