import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { adminDb } from '../../helpers/adminDb';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import {
  createTestWorkItem,
  makeWorkItemFixture,
  type WorkItemFixture,
} from '../../fixtures/workItemFixtures';
import { truncateAuthTables } from '../../helpers/db';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import type { LadderRung } from '@/lib/workItems/statusLadder';

// `workItemRepository.aggregateChildrenStatus` — the data primitive the upward
// status rollup evaluates its ladder against (Story MOTIR-1615 · Subtask
// MOTIR-1619). Real Postgres, no mocks (CLAUDE.md).
//
// What these lock:
//   * DIRECT children only — a grandchild must never be counted, or the ladder
//     would fire on work that belongs to a different parent;
//   * the buckets come from the project's own `workflow_status.category` join, so
//     a RENAMED / added status still aggregates correctly;
//   * `inReview` AND `implemented` are split out of the `in_progress` category by
//     the caller-supplied keys, and `inProgress` excludes both — the three
//     partition the category (the `implemented` split is MOTIR-3229's);
//   * archived and triage children are excluded, the uniform child-read rule;
//   * a childless parent aggregates to all-zero (NOT vacuously "all done").

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** Move a work item straight to a status, bypassing the workflow — these tests
 *  exercise the AGGREGATE, not the transition graph. */
async function setStatus(id: string, status: string): Promise<void> {
  await adminDb.workItem.update({ where: { id }, data: { status } });
}

/** A child in an explicit status. The status is ALWAYS set, never left to the
 *  column default: `createTestWorkItem` writes through the repository, which
 *  skips the service's initial-status lookup, so the row would land on the legacy
 *  `work_item.status @default("open")` — a key no `workflow_status` row carries,
 *  which the aggregate's join would then (correctly) drop. Real rows can't reach
 *  that state (the service seeds the workflow's initial status, and a status
 *  in use cannot be deleted), so pinning the status here keeps the fixture honest
 *  rather than papering over the join. */
async function child(fx: WorkItemFixture, parentId: string, title: string, status = 'todo') {
  const item = await createTestWorkItem(fx, { kind: 'subtask', title, parentId });
  await setStatus(item.id, status);
  return item;
}

async function storyIn(fx: WorkItemFixture, title: string) {
  return createTestWorkItem(fx, { kind: 'story', title });
}

/** The DEFAULT workflow's two split-out lifecycle keys — what every real caller
 *  passes, since both `in_review` and `implemented` live in the `in_progress`
 *  category and neither can be told apart from a plain in-progress status by the
 *  category join alone. */
const LADDER_KEYS = { reviewStatusKey: 'in_review', implementedStatusKey: 'implemented' };
/** The pre-MOTIR-3229 shape: only the review key supplied. Kept as its own
 *  constant because the tests that use it assert the DEGENERATE reading — a
 *  project with no `implemented` status counts those children under `inProgress`,
 *  which is exactly the behaviour that shipped for a year. */
const REVIEW_ONLY = { reviewStatusKey: 'in_review', implementedStatusKey: null };

/** The per-rung dates of a child set whose non-empty buckets are `rungs`. */
function datesAt(...rungs: LadderRung[]) {
  const all: LadderRung[] = ['todo', 'in_progress', 'implemented', 'in_review', 'approved', 'done'];
  return Object.fromEntries(
    all.map((rung) => [rung, rungs.includes(rung) ? expect.any(Date) : null]),
  );
}

describe('aggregateChildrenStatus (MOTIR-1619)', () => {
  it('a parent with NO children aggregates to all-zero, not to "all done"', async () => {
    const fx = await makeWorkItemFixture();
    const story = await storyIn(fx, 'Lonely');

    expect(
      await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemRepository.aggregateChildrenStatus(story.id, REVIEW_ONLY, tx),
      ),
    ).toEqual({
      total: 0,
      todo: 0,
      inProgress: 0,
      implemented: 0,
      inReview: 0,
      approved: 0,
      done: 0,
      lastChangedAtByRung: datesAt(),
    });
  });

  it('buckets mixed statuses by CATEGORY, splitting in_review out of in_progress', async () => {
    const fx = await makeWorkItemFixture();
    const story = await storyIn(fx, 'Mixed');
    await child(fx, story.id, 'a', 'todo');
    await child(fx, story.id, 'b', 'blocked'); // todo category
    await child(fx, story.id, 'c', 'in_progress');
    await child(fx, story.id, 'd', 'in_review'); // in_progress category, split out
    await child(fx, story.id, 'e', 'done');
    await child(fx, story.id, 'f', 'cancelled'); // done category

    expect(
      await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemRepository.aggregateChildrenStatus(story.id, REVIEW_ONLY, tx),
      ),
    ).toEqual({
      total: 6,
      todo: 2,
      inProgress: 1,
      implemented: 0,
      inReview: 1,
      approved: 0,
      done: 2,
      lastChangedAtByRung: datesAt('todo', 'in_progress', 'in_review', 'done'),
    });
  });

  it('all children done ⇒ done === total (the ladder’s top rung)', async () => {
    const fx = await makeWorkItemFixture();
    const story = await storyIn(fx, 'Finished');
    await child(fx, story.id, 'a', 'done');
    await child(fx, story.id, 'b', 'cancelled');

    const agg = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      workItemRepository.aggregateChildrenStatus(story.id, REVIEW_ONLY, tx),
    );
    expect(agg.total).toBe(2);
    expect(agg.done).toBe(2);
  });

  it('counts DIRECT children only — a grandchild belongs to its own parent', async () => {
    const fx = await makeWorkItemFixture();
    const story = await storyIn(fx, 'Deep');
    const task = await createTestWorkItem(fx, {
      kind: 'task',
      title: 'mid',
      parentId: story.id,
    });
    await setStatus(task.id, 'in_progress');
    // Two levels down — must NOT appear in the story's aggregate.
    await child(fx, task.id, 'leaf', 'done');

    expect(
      await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemRepository.aggregateChildrenStatus(story.id, REVIEW_ONLY, tx),
      ),
    ).toEqual({
      total: 1,
      todo: 0,
      inProgress: 1,
      implemented: 0,
      inReview: 0,
      approved: 0,
      done: 0,
      lastChangedAtByRung: datesAt('in_progress'),
    });
    // …and the task's own aggregate sees exactly that grandchild.
    expect(
      await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemRepository.aggregateChildrenStatus(task.id, REVIEW_ONLY, tx),
      ),
    ).toMatchObject({
      total: 1,
      done: 1,
    });
  });

  it('excludes ARCHIVED and TRIAGE children', async () => {
    const fx = await makeWorkItemFixture();
    const story = await storyIn(fx, 'With noise');
    await child(fx, story.id, 'live', 'done');
    const archived = await child(fx, story.id, 'archived', 'todo');
    const triaged = await child(fx, story.id, 'triaged', 'todo');
    await adminDb.workItem.update({ where: { id: archived.id }, data: { archivedAt: new Date() } });
    await adminDb.workItem.update({ where: { id: triaged.id }, data: { triagedAt: new Date() } });

    // An archived child must not hold its parent back from rolling up — so the
    // aggregate reads "one child, done", not "three children, one done".
    expect(
      await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemRepository.aggregateChildrenStatus(story.id, REVIEW_ONLY, tx),
      ),
    ).toEqual({
      total: 1,
      todo: 0,
      inProgress: 0,
      implemented: 0,
      inReview: 0,
      approved: 0,
      done: 1,
      lastChangedAtByRung: datesAt('done'),
    });
  });

  it('follows a RENAMED workflow: the category join and the supplied review key both adapt', async () => {
    const fx = await makeWorkItemFixture();
    // A team that added its own review-ish status in the in_progress category.
    await adminDb.workflowStatus.create({
      data: {
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        key: 'qa',
        label: 'QA',
        category: 'in_progress',
        position: 'z0',
      },
    });
    const story = await storyIn(fx, 'Custom workflow');
    await child(fx, story.id, 'a', 'qa');
    await child(fx, story.id, 'b', 'in_progress');

    // Told that `qa` is this project's review stage, the aggregate splits it out…
    expect(
      await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemRepository.aggregateChildrenStatus(
          story.id,
          { reviewStatusKey: 'qa', implementedStatusKey: null },
          tx,
        ),
      ),
    ).toEqual({
      total: 2,
      todo: 0,
      inProgress: 1,
      implemented: 0,
      inReview: 1,
      approved: 0,
      done: 0,
      lastChangedAtByRung: datesAt('in_progress', 'in_review'),
    });
    // …and with NO review status declared, both count as plain in-progress (the
    // degenerate reading: that project simply never reaches the in-review rung).
    expect(
      await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemRepository.aggregateChildrenStatus(
          story.id,
          { reviewStatusKey: null, implementedStatusKey: null },
          tx,
        ),
      ),
    ).toEqual({
      total: 2,
      todo: 0,
      inProgress: 2,
      implemented: 0,
      inReview: 0,
      approved: 0,
      done: 0,
      lastChangedAtByRung: datesAt('in_progress'),
    });
  });

  // ── The `implemented` split (Bug MOTIR-3229) ────────────────────────────
  //
  // `implemented` is an `in_progress`-CATEGORY status, so before this split a
  // parent whose every child was implemented aggregated identically to one whose
  // children had merely started — and the ladder had no way to say "everything
  // below me is built", which is the state a story run ends in. MOTIR-1343
  // claimed `implemented`, then In Review, then Done over two `todo` children.
  it('splits `implemented` out of in_progress when the caller names its key', async () => {
    const fx = await makeWorkItemFixture();
    const story = await storyIn(fx, 'Built');
    await child(fx, story.id, 'a', 'implemented');
    await child(fx, story.id, 'b', 'implemented');
    await child(fx, story.id, 'c', 'in_progress');

    expect(
      await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemRepository.aggregateChildrenStatus(story.id, LADDER_KEYS, tx),
      ),
    ).toEqual({
      total: 3,
      todo: 0,
      inProgress: 1,
      implemented: 2,
      inReview: 0,
      approved: 0,
      done: 0,
      lastChangedAtByRung: datesAt('in_progress', 'implemented'),
    });
  });

  it('folds `implemented` back into inProgress when the caller names no key', async () => {
    const fx = await makeWorkItemFixture();
    const story = await storyIn(fx, 'Built, unsplit');
    await child(fx, story.id, 'a', 'implemented');
    await child(fx, story.id, 'b', 'in_progress');

    // The DEGENERATE reading, and the one that shipped for a year: a project
    // whose workflow has no `implemented` status passes null and gets exactly the
    // pre-MOTIR-3229 buckets. Same contract the review key already had.
    expect(
      await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemRepository.aggregateChildrenStatus(story.id, REVIEW_ONLY, tx),
      ),
    ).toEqual({
      total: 2,
      todo: 0,
      inProgress: 2,
      implemented: 0,
      inReview: 0,
      approved: 0,
      done: 0,
      lastChangedAtByRung: datesAt('in_progress'),
    });
  });

  it('reports a child in review as inReview, never as implemented, when a project aliases both onto one key', async () => {
    const fx = await makeWorkItemFixture();
    const story = await storyIn(fx, 'Aliased');
    await child(fx, story.id, 'a', 'in_review');

    // A pathological project could resolve both rungs to one status. REVIEW wins,
    // matching `rankOfStatus`'s precedence in `lib/workItems/statusLadder.ts` — the
    // higher rung is the conservative answer for the derivation and the stricter
    // one for the completeness gate.
    expect(
      await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemRepository.aggregateChildrenStatus(
          story.id,
          { reviewStatusKey: 'in_review', implementedStatusKey: 'in_review' },
          tx,
        ),
      ),
    ).toEqual({
      total: 1,
      todo: 0,
      inProgress: 0,
      implemented: 0,
      inReview: 1,
      approved: 0,
      done: 0,
      lastChangedAtByRung: datesAt('in_review'),
    });
  });

  // ── `lastChangedAtByRung` — WHEN each rung last changed (Bugs MOTIR-2965, MOTIR-13325) ──
  //
  // It rides this aggregate because the recompute's backward arm dates its claim
  // from it: a parent status written later than this was written by somebody who
  // already knew about these children.
  it('reports the NEWEST edit across the live children, and null for an empty set', async () => {
    const fx = await makeWorkItemFixture();
    const story = await storyIn(fx, 'Dated');

    // No live children ⇒ nothing to date. Same guard the counts have: derive
    // from a child set, or do not derive.
    expect(
      (
        await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
          workItemRepository.aggregateChildrenStatus(story.id, REVIEW_ONLY, tx),
        )
      ).lastChangedAtByRung,
    ).toEqual(datesAt());

    await child(fx, story.id, 'a', 'todo');
    const before = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      workItemRepository.aggregateChildrenStatus(story.id, REVIEW_ONLY, tx),
    );
    expect(before.lastChangedAtByRung.todo).toBeInstanceOf(Date);

    // A LATER edit to any live child moves it forward — the property the arm
    // relies on, since a transition and an archive-in both land as an update.
    const b = await child(fx, story.id, 'b', 'todo');
    await adminDb.workItem.update({
      where: { id: b.id },
      data: { title: 'edited later' },
    });
    const after = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      workItemRepository.aggregateChildrenStatus(story.id, REVIEW_ONLY, tx),
    );
    expect(after.lastChangedAtByRung.todo!.getTime()).toBeGreaterThan(
      before.lastChangedAtByRung.todo!.getTime(),
    );

    // An ARCHIVED child leaves the set entirely — counts AND date. This is the
    // blind spot the child-set triggers carry their own `occurredAt` for.
    await adminDb.workItem.update({ where: { id: b.id }, data: { archivedAt: new Date() } });
    const excluded = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      workItemRepository.aggregateChildrenStatus(story.id, REVIEW_ONLY, tx),
    );
    expect(excluded.total).toBe(1);
    expect(excluded.lastChangedAtByRung.todo!.getTime()).toBe(
      before.lastChangedAtByRung.todo!.getTime(),
    );
  });

  it('dates each rung by its OWN children — a completion does not re-date its siblings', async () => {
    const fx = await makeWorkItemFixture();
    const story = await storyIn(fx, 'Closing');
    await child(fx, story.id, 'a', 'implemented');
    const b = await child(fx, story.id, 'b', 'implemented');
    // Two categories fold into the todo rung (`blocked` and the pulled-down
    // `to_plan`): the rung carries the newer of the two.
    await child(fx, story.id, 'c', 'to_plan');
    const d = await child(fx, story.id, 'd', 'blocked');
    const read = () =>
      withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemRepository.aggregateChildrenStatus(
          story.id,
          { ...LADDER_KEYS, toPlanStatusKey: 'to_plan' },
          tx,
        ),
      );

    const before = await read();
    const blockedAt = (await adminDb.workItem.findUniqueOrThrow({ where: { id: d.id } })).updatedAt;
    expect(before.lastChangedAtByRung).toEqual({
      ...datesAt('todo', 'implemented'),
      todo: blockedAt,
    });

    await setStatus(b.id, 'done');
    const after = await read();
    expect(after.lastChangedAtByRung.implemented!.getTime()).toBeLessThan(
      after.lastChangedAtByRung.done!.getTime(),
    );
    expect(after.lastChangedAtByRung.implemented!.getTime()).toBeLessThanOrEqual(
      before.lastChangedAtByRung.implemented!.getTime(),
    );
  });
});
