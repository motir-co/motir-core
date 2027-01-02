import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { WorkItem } from '@/generated/prisma/client';
import type { IssueSourceConnector, SourceIssue } from '@/lib/import/connectors/types';
import { importEngineService } from '@/lib/import/engine/importEngineService';
import type { ImportMapping } from '@/lib/import/engine/types';
import { runCreateWorkItem } from '@/lib/mcp/tools/createWorkItem';
import { ReleaseNotFoundError } from '@/lib/releases/errors';
import { importRepository } from '@/lib/repositories/importRepository';
import { plansService } from '@/lib/services/plansService';
import { releaseService } from '@/lib/services/releaseService';
import { triageService } from '@/lib/services/triageService';
import { workItemsService } from '@/lib/services/workItemsService';
import type { CreateWorkItemInput } from '@/lib/dto/workItems';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { claimImport, runImportPass } from '../helpers/importRun';
import {
  aRelease,
  cardRow,
  liveProject,
  putInto,
  type LiveProject,
} from '../helpers/releaseCardFixtures';

// The release a NEW card starts in (Story MOTIR-7139 · MOTIR-13920), for every way a card is
// created: a person's or an agent's creation, an approved plan, and an import.

beforeEach(async () => {
  await truncateAuthTables();
});
afterAll(async () => {
  await adminDb.$disconnect();
});

async function create(
  p: LiveProject,
  title: string,
  parentId: string | null,
  over: Partial<CreateWorkItemInput> = {},
): Promise<WorkItem> {
  const { id } = await workItemsService.createWorkItem(
    { projectId: p.projectId, kind: 'task', title, parentId, ...over },
    p.ctx,
  );
  return cardRow(id);
}

/** A live project with release 1.0 and a story a person put into it. */
async function aStoryInARelease() {
  const p = await liveProject();
  const release = await aRelease(p);
  const story = await create(p, 'Story', null, { kind: 'story' });
  await putInto(p, release.id, story);
  return { p, release, story };
}

const started = (row: WorkItem) => ({
  releaseId: row.releaseId,
  releaseAddedWithId: row.releaseAddedWithId,
  releaseAddedByPerson: row.releaseAddedByPerson,
  releaseHeldSince: row.releaseHeldSince,
});
const IN_NONE = {
  releaseId: null,
  releaseAddedWithId: null,
  releaseAddedByPerson: false,
  releaseHeldSince: null,
};
const withParent = (releaseId: string, parentId: string) => ({
  releaseId,
  releaseAddedWithId: parentId,
  releaseAddedByPerson: true,
  releaseHeldSince: null,
});

/** Every release entry of a card's History, oldest first, with who made it. */
async function releaseHistory(workItemId: string) {
  const rows = await adminDb.workItemRevision.findMany({
    where: { workItemId },
    orderBy: { changedAt: 'asc' },
  });
  return rows.flatMap((row) => {
    const cell = (row.diff as Record<string, unknown>).release;
    return cell ? [{ kind: row.changeKind, by: row.changedById, cell }] : [];
  });
}

describe('a creation under a parent', () => {
  it('starts in its open release, added with the card the person picked at every level', async () => {
    const { p, release, story } = await aStoryInARelease();

    const task = await create(p, 'Task', story.id);
    const subtask = await create(p, 'Subtask', task.id, { kind: 'subtask' });
    const bug = await create(p, 'Bug', story.id, { kind: 'bug' });

    for (const card of [task, subtask, bug]) {
      expect(started(card)).toEqual(withParent(release.id, story.id));
      expect(card.status).toBe('todo');
      expect(card.sprintId).toBeNull();
    }
    expect(await releaseHistory(subtask.id)).toEqual([
      {
        kind: 'created',
        by: p.ownerId,
        cell: { from: null, to: '1.0', addedWith: story.identifier },
      },
    ]);
  });

  it('starts there through MCP too', async () => {
    const { p, release, story } = await aStoryInARelease();
    const answer = await runCreateWorkItem(
      {
        projectKey: p.projectIdentifier,
        kind: 'task',
        title: 'Agent',
        parentKey: story.identifier,
      },
      p.ctx,
    );
    expect(answer.isError).toBeFalsy();
    const row = await adminDb.workItem.findFirstOrThrow({ where: { title: 'Agent' } });
    expect(started(row)).toEqual(withParent(release.id, story.id));
  });

  it('follows a parent a plan put there, and is not held when its parent is', async () => {
    const { p, release, story } = await aStoryInARelease();
    await adminDb.workItem.update({
      where: { id: story.id },
      data: { releaseAddedByPerson: false, releaseHeldSince: new Date() },
    });
    expect(started(await create(p, 'Task', story.id))).toEqual({
      ...withParent(release.id, story.id),
      releaseAddedByPerson: false,
    });
  });

  it('keeps what its History says after the release is renamed and deleted', async () => {
    const { p, release, story } = await aStoryInARelease();
    const task = await create(p, 'Task', story.id);
    const rename = { version: '2.0', releaseDate: release.releaseDate, description: null };
    await releaseService.updateRelease({ ...p.at, releaseId: release.id, input: rename });
    await releaseService.deleteRelease({ ...p.at, releaseId: release.id, moveCardsTo: null });

    const [birth] = await releaseHistory(task.id);
    expect(birth!.cell).toMatchObject({ to: '1.0', addedWith: story.identifier });
  });

  it('keeps a release the creation names, and refuses one that is not there', async () => {
    const { p, story } = await aStoryInARelease();
    const named = await aRelease(p, '2.0');
    const startsInRelease = { releaseId: named.id, addedByPerson: false };

    const task = await create(p, 'Task', story.id, { startsInRelease });
    expect(started(task)).toEqual({ ...IN_NONE, releaseId: named.id });
    expect((await releaseHistory(task.id))[0]!.cell).toEqual({
      from: null,
      to: '2.0',
      addedWith: null,
    });
    await expect(
      create(p, 'Lost', null, { startsInRelease: { releaseId: 'gone', addedByPerson: true } }),
    ).rejects.toBeInstanceOf(ReleaseNotFoundError);
  });

  it('is cleared with its parent, and can be given another release of its own', async () => {
    const { p, story } = await aStoryInARelease();
    const other = await aRelease(p, '2.0');
    const [stays, leaves] = [await create(p, 'A', story.id), await create(p, 'B', story.id)];
    await putInto(p, other.id, leaves);
    expect((await cardRow(leaves.id)).releaseId).toBe(other.id);
    await putInto(p, null, story);
    expect((await cardRow(stays.id)).releaseId).toBeNull();
  });
});

describe('a creation that starts in no release', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const today = () => new Date(new Date().toISOString().slice(0, 10));

  it.each([
    ['is released', { stage: 'released' as const }],
    ['is past its date', { releaseDate: new Date(today().getTime() - DAY) }],
  ])('its parent’s release %s', async (_why, data) => {
    const { p, release, story } = await aStoryInARelease();
    await adminDb.release.update({ where: { id: release.id }, data });
    const task = await create(p, 'Task', story.id);
    expect(started(task)).toEqual(IN_NONE);
    expect(await releaseHistory(task.id)).toEqual([]);
  });

  it('but on the release’s own date it still starts there', async () => {
    const { p, release, story } = await aStoryInARelease();
    await adminDb.release.update({
      where: { id: release.id },
      data: { releaseDate: today() },
    });
    expect((await create(p, 'Task', story.id)).releaseId).toBe(release.id);
  });

  it('it has no parent, its parent is in none, or the project is a developing one', async () => {
    const { p, story } = await aStoryInARelease();
    const plain = await create(p, 'Plain', null, { kind: 'story' });
    expect(started(plain)).toEqual(IN_NONE);
    expect(started(await create(p, 'Under plain', plain.id))).toEqual(IN_NONE);

    await adminDb.project.update({ where: { id: p.projectId }, data: { phase: 'developing' } });
    expect(started(await create(p, 'Under story', story.id))).toEqual(IN_NONE);
  });
});

describe('another parent for a card that exists', () => {
  it('changes no release, for an edit and for an accepted inbox submission', async () => {
    const { p, story } = await aStoryInARelease();
    const moved = await create(p, 'Moved', null);
    await workItemsService.updateWorkItem(moved.id, { parentId: story.id }, p.ctx);
    const sent = await create(p, 'Sent', null, { triage: { submittedByUserId: p.ownerId } });
    await triageService.promoteTriageItem(sent.id, { parentId: story.id }, p.ctx);

    for (const { id } of [moved, sent]) {
      const row = await cardRow(id);
      expect(row.parentId).toBe(story.id);
      expect(started(row)).toEqual(IN_NONE);
    }
  });
});

describe('a creation beside a change of its parent’s release', () => {
  /** The child ends where its parent does, whichever save went first. */
  async function race(change: 'put in' | 'moved' | 'taken out' | 'deleted') {
    const p = await liveProject();
    const [first, second] = [await aRelease(p), await aRelease(p, '2.0')];
    const story = await create(p, 'Story', null, { kind: 'story' });
    await create(p, 'Sibling', story.id);
    if (change !== 'put in') await putInto(p, first.id, story);
    const changes = {
      'put in': () => putInto(p, first.id, story),
      moved: () => putInto(p, second.id, story),
      'taken out': () => putInto(p, null, story),
      deleted: () =>
        releaseService.deleteRelease({ ...p.at, releaseId: first.id, moveCardsTo: null }),
    };
    const results = await Promise.allSettled([changes[change](), create(p, 'Child', story.id)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const [parent, child] = await Promise.all([
      cardRow(story.id),
      adminDb.workItem.findFirstOrThrow({ where: { title: 'Child' } }),
    ]);
    expect(child.releaseId).toBe(parent.releaseId);
  }

  it.each(['put in', 'moved', 'taken out', 'deleted'] as const)('%s', async (change) => {
    for (let round = 0; round < 3; round += 1) {
      await truncateAuthTables();
      await race(change);
    }
  });
});

describe('an approved plan', () => {
  it('starts new parents and their children in the release of the card they go under', async () => {
    const { p, release, story } = await aStoryInARelease();
    const plan = await plansService.createPlan(p.projectId, { title: 'More' }, p.ctx);
    const { items } = await plansService.addProposals(
      plan.id,
      [{ op: 'add', proposedFields: { title: 'New task', kind: 'task' }, parentRef: story.id }],
      p.ctx,
    );
    await plansService.addProposals(
      plan.id,
      [
        {
          op: 'add',
          proposedFields: { title: 'New subtask', kind: 'subtask' },
          parentRef: `planItem:${items[0]!.id}`,
        },
        { op: 'add', proposedFields: { title: 'Elsewhere', kind: 'task' } },
      ],
      p.ctx,
    );
    await plansService.markPlanned(plan.id, p.ctx);
    await plansService.approvePlan(plan.id, p.ctx);

    const byTitle = (title: string) => adminDb.workItem.findFirstOrThrow({ where: { title } });
    const subtask = await byTitle('New subtask');
    expect(started(await byTitle('New task'))).toEqual(withParent(release.id, story.id));
    expect(started(subtask)).toEqual(withParent(release.id, story.id));
    expect(started(await byTitle('Elsewhere'))).toEqual(IN_NONE);
    expect(await releaseHistory(subtask.id)).toEqual([
      {
        kind: 'created',
        by: p.ownerId,
        cell: { from: null, to: '1.0', addedWith: story.identifier },
      },
    ]);
  });
});

describe('an import', () => {
  const MAPPING: ImportMapping = {
    defaultKind: 'task',
    typeToKind: { story: 'story', subtask: 'subtask', epic: 'epic' },
    statusToKey: { done: 'done', 'in progress': 'in_progress', todo: 'todo' },
  };
  type Issue = Pick<SourceIssue, 'externalId'> & Partial<SourceIssue>;
  const connectorOf = (issues: Issue[]): IssueSourceConnector => ({
    source: 'jira',
    connect: async () => ({ source: 'jira', sourceRef: 'FAKE', issueCount: issues.length }),
    discoverFields: async () => ({ types: [], statuses: [], priorities: [], labels: [] }),
    listIssues: async () => ({
      issues: issues.map((issue) => ({
        title: issue.externalId,
        descriptionMd: null,
        type: null,
        status: null,
        priority: null,
        assigneeEmail: null,
        assigneeName: null,
        reporterEmail: null,
        reporterName: null,
        labels: [],
        comments: [],
        attachments: [],
        parentExternalId: null,
        links: [],
        createdAt: null,
        closedAt: null,
        ...issue,
      })),
      nextCursor: null,
      errors: [],
    }),
  });

  /** Import the issues and read back the card of each. */
  async function runImport(p: LiveProject, issues: Issue[]) {
    const { id: importId } = await adminDb.$transaction((tx) =>
      importRepository.create(
        {
          workspaceId: p.workspaceId,
          projectId: p.projectId,
          source: 'jira',
          createdById: p.ownerId,
        },
        tx,
      ),
    );
    const ctx = await importEngineService.buildResolveContext(
      p.projectId,
      p.workspaceId,
      p.ownerId,
    );
    const params = { importId, connector: connectorOf(issues), mapping: MAPPING, ctx };
    for await (const progress of runImportPass(params, await claimImport(params))) {
      if (progress.type === 'item') expect(progress.warnings ?? []).toEqual([]);
    }
    const mapped = await adminDb.importedIssue.findMany({ include: { workItem: true } });
    return Object.fromEntries(mapped.map((m) => [m.externalId, m.workItem]));
  }

  /** An epic in a release that an earlier import brought in, so a later one can name it. */
  async function anImportedEpicInARelease() {
    const p = await liveProject();
    const release = await aRelease(p);
    const { EPIC: epic } = await runImport(p, [{ externalId: 'EPIC', type: 'epic' }]);
    await putInto(p, release.id, epic!);
    return { p, release, epic: epic! };
  }

  it('starts a tree of new cards in the release, whichever got its parent first', async () => {
    const { p, release, epic } = await anImportedEpicInARelease();
    const cards = await runImport(p, [
      { externalId: 'LEAF', type: 'subtask', parentExternalId: 'TASK', status: 'in progress' },
      { externalId: 'TASK', parentExternalId: 'STORY' },
      { externalId: 'DONE', parentExternalId: 'STORY', status: 'done' },
      { externalId: 'UNDER', type: 'subtask', parentExternalId: 'DONE' },
      { externalId: 'STORY', type: 'story', parentExternalId: 'EPIC' },
      { externalId: 'LATE', parentExternalId: 'STORY' },
      { externalId: 'ALONE' },
    ]);

    for (const id of ['LEAF', 'TASK', 'STORY', 'LATE']) {
      expect(started(cards[id]!)).toEqual(withParent(release.id, epic.id));
      expect(await releaseHistory(cards[id]!.id)).toEqual([
        {
          kind: 'updated',
          by: p.ownerId,
          cell: { from: null, to: '1.0', addedWith: epic.identifier },
        },
      ]);
    }
    expect(cards.LEAF!.status).toBe('in_progress');
    for (const id of ['DONE', 'UNDER', 'ALONE']) expect(started(cards[id]!)).toEqual(IN_NONE);
  });

  it('leaves a card an earlier run created as it is', async () => {
    const { p, epic } = await anImportedEpicInARelease();
    await runImport(p, [{ externalId: 'OLD', type: 'story' }]);
    const cards = await runImport(p, [
      { externalId: 'OLD', type: 'story', title: 'Changed', parentExternalId: 'EPIC' },
      { externalId: 'NEW', parentExternalId: 'OLD' },
    ]);
    expect(cards.OLD!.parentId).toBe(epic.id);
    expect(started(cards.OLD!)).toEqual(IN_NONE);
    expect(started(cards.NEW!)).toEqual(IN_NONE);
  });
});
