import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { JobTestEngine } from '../helpers/jobs';
import { db } from '@/lib/db';
import {
  watcherNotifyOnCommentCreated,
  watcherNotifyOnTransitioned,
} from '@/lib/jobs/definitions/watcherNotify';
import { EMAIL_SEND_IDEMPOTENCY } from '@/lib/jobs/definitions/emailSend';
import { jobDefinitions } from '@/lib/jobs/registry';
import { watcherNotificationsService } from '@/lib/services/watcherNotificationsService';
import { watcherCommentNotificationEmail } from '@/lib/emailTemplates/watcherCommentNotification';
import { watcherTransitionNotificationEmail } from '@/lib/emailTemplates/watcherTransitionNotification';
import { watchersService } from '@/lib/services/watchersService';
import { workItemsService } from '@/lib/services/workItemsService';
import { boardsService } from '@/lib/services/boardsService';
import { workflowsService } from '@/lib/services/workflowsService';
import { commentsService } from '@/lib/services/commentsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectMembersService } from '@/lib/services/projectMembersService';
import { watcherRepository } from '@/lib/repositories/watcherRepository';
import { notificationPreferenceRepository } from '@/lib/repositories/notificationPreferenceRepository';
import { NOTIFICATION_EVENT_TYPE } from '@/lib/notifications/preferences';
import { IllegalTransitionError } from '@/lib/workItems/errors';
import { resolveBaseUrlTrimmed } from '@/lib/baseUrl';
import type { WorkItemCommentCreatedData, WorkItemTransitionedData } from '@/lib/jobs/types';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { createTestWorkItem, makeWorkItemFixture, type WorkItemFixture } from '../fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../helpers/db';
import { captureEmailEvents, captureJobEvents } from '../helpers/jobs';
import { seedMotirAccount } from '../helpers/motirAccount';

// Watcher → email fan-out (Story 5.4 · Subtask 5.4.5). Real Postgres, no DB
// mocks; the one external seam stubbed is the Inngest client's `send()` (the
// tests/helpers/jobs.ts pattern), which doubles as the assertion surface for
// both the enqueued `email.send` events AND the new `work-item/transitioned`
// emit. Covers:
//   1. the fan-out service's send-time rules (actor excluded, mention-dedupe
//      on comments, view re-validation per watcher, vanish-tolerant, paged
//      roster walk, idempotency keys per source × user);
//   2. the `work-item/transitioned` emit seam — post-commit from BOTH
//      `updateStatus` and the board move, nothing on no-op / rollback;
//   3. the two registered jobs driving the fan-out in-process via
//      the in-process JobTestEngine (job_run bookkeeping included);
//   4. the two template contracts (pure render, unredacted link, locale arms).

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

interface Scenario {
  fx: WorkItemFixture;
  issueId: string;
  issueIdentifier: string;
  /** Plain workspace member, watching the issue. */
  watcher: User;
  watcherCtx: ServiceContext;
}

async function addWsMember(fx: WorkItemFixture, email: string, name: string) {
  const user = await usersService.createUser({ email, password: 'hunter2hunter2', name });
  await workspacesService.addMember({ userId: user.id, workspaceId: fx.workspaceId });
  const ctx: ServiceContext = { userId: user.id, workspaceId: fx.workspaceId };
  return { user, ctx };
}

/** Open project + one issue + one watching member (the owner does NOT watch). */
async function buildScenario(): Promise<Scenario> {
  const fx = await makeWorkItemFixture();
  const issue = await createTestWorkItem(fx, { kind: 'task', title: 'Watched task' });
  // The repo fixture leaves the DB-default status ('open', outside the default
  // workflow); the transition tests need the workflow's initial 'todo'.
  await adminDb.workItem.update({ where: { id: issue.id }, data: { status: 'todo' } });
  const { user: watcher, ctx: watcherCtx } = await addWsMember(
    fx,
    'watcher@example.com',
    'Wanda Watcher',
  );
  await watchersService.watch(issue.id, watcherCtx);
  return { fx, issueId: issue.id, issueIdentifier: issue.identifier, watcher, watcherCtx };
}

const transitionedEvents = (events: { name: string; data: unknown }[]) =>
  events
    .filter((e) => e.name === 'work-item/transitioned')
    .map((e) => e.data as WorkItemTransitionedData);

describe('watcherNotificationsService.fanOut — comment events', () => {
  it('mails every watcher except the actor, with the source-scoped idempotency key', async () => {
    const s = await buildScenario();
    const capture = captureEmailEvents();
    // The actor watches too (the realistic shape — commenting auto-watches);
    // the exclusion below is what keeps them un-mailed.
    const comment = await commentsService.addComment(
      s.issueId,
      { bodyMd: 'A **note**.' },
      s.fx.ctx,
    );
    capture.events.length = 0; // drop what the write path enqueued

    const result = await watcherNotificationsService.fanOut({
      kind: 'comment',
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      commentId: comment.id,
      mentionedUserIds: [],
    });

    expect(result.notifiedUserIds).toEqual([s.watcher.id]);
    expect(capture.events).toHaveLength(1);
    const evt = capture.events[0]!.data;
    expect(evt.to).toBe('watcher@example.com');
    expect(evt.workspaceId).toBe(s.fx.workspaceId);
    expect(evt.idempotencyKey).toBe(`watcher-comment:${comment.id}:${s.watcher.id}`);
    expect(evt.template).toBe('watcher-comment-notification');
    if (evt.template !== 'watcher-comment-notification') throw new Error('unreachable');
    expect(evt.data.recipientName).toBe('Wanda Watcher');
    expect(evt.data.workItemIdentifier).toBe(s.issueIdentifier);
    expect(evt.data.workItemTitle).toBe('Watched task');
    expect(evt.data.excerpt).toBe('A note.');
    expect(evt.data.issueUrl).toBe(`${resolveBaseUrlTrimmed()}/items/${s.issueIdentifier}`);
  });

  it('skips the mentioned users — they get the mention email instead (one email per person)', async () => {
    const s = await buildScenario();
    const { user: second, ctx: secondCtx } = await addWsMember(
      s.fx,
      'second@example.com',
      'Second Watcher',
    );
    await watchersService.watch(s.issueId, secondCtx);
    const capture = captureEmailEvents();
    const comment = await commentsService.addComment(s.issueId, { bodyMd: 'Hi.' }, s.fx.ctx);
    capture.events.length = 0;

    const result = await watcherNotificationsService.fanOut({
      kind: 'comment',
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      commentId: comment.id,
      // Wanda was @mentioned — the 5.1.6 mention job owns her email.
      mentionedUserIds: [s.watcher.id],
    });

    expect(result.notifiedUserIds).toEqual([second.id]);
    expect(capture.events).toHaveLength(1);
    expect(capture.events[0]!.data.to).toBe('second@example.com');
  });

  it('re-validates view access at send time: a watcher who lost access is skipped', async () => {
    const s = await buildScenario();
    const capture = captureEmailEvents();
    const comment = await commentsService.addComment(s.issueId, { bodyMd: 'Hi.' }, s.fx.ctx);

    // Going private adds nobody (Story MOTIR-6169): the watcher who keeps their
    // view is ADDED explicitly; a user added to the workspace AFTER the flip has
    // no project membership. Their watcher row is inserted directly — exactly
    // "was watching, lost view access between write and send".
    await projectMembersService.setAccessMode({
      key: s.fx.projectIdentifier,
      actorUserId: s.fx.ownerId,
      ctx: s.fx.ctx,
      mode: 'members',
    });
    await adminDb.projectMembership.create({
      data: {
        workspaceId: s.fx.workspaceId,
        projectId: s.fx.projectId,
        userId: s.watcher.id,
      },
    });
    const { user: late } = await addWsMember(s.fx, 'late@example.com', 'Late Member');
    await adminDb.$transaction((tx) => watcherRepository.add(s.issueId, late.id, tx));
    capture.events.length = 0;

    const result = await watcherNotificationsService.fanOut({
      kind: 'comment',
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      commentId: comment.id,
      mentionedUserIds: [],
    });

    // The added watcher still sees the private project; the late one
    // does not — only the former is mailed.
    expect(result.notifiedUserIds).toEqual([s.watcher.id]);
    expect(capture.events).toHaveLength(1);
    expect(capture.events[0]!.data.to).toBe('watcher@example.com');
  });

  it('resolves to zero sends when the comment / issue vanished or the workspace mismatches', async () => {
    const s = await buildScenario();
    const capture = captureEmailEvents();
    const comment = await commentsService.addComment(s.issueId, { bodyMd: 'Gone.' }, s.fx.ctx);
    await commentsService.deleteComment(comment.id, s.fx.ctx);
    capture.events.length = 0;

    const deletedComment = await watcherNotificationsService.fanOut({
      kind: 'comment',
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      commentId: comment.id,
      mentionedUserIds: [],
    });
    expect(deletedComment.notifiedUserIds).toEqual([]);

    const missingItem = await watcherNotificationsService.fanOut({
      kind: 'comment',
      workspaceId: s.fx.workspaceId,
      workItemId: 'no-such-item',
      actorId: s.fx.ownerId,
      commentId: comment.id,
      mentionedUserIds: [],
    });
    expect(missingItem.notifiedUserIds).toEqual([]);

    const crossWorkspace = await watcherNotificationsService.fanOut({
      kind: 'transition',
      workspaceId: 'some-other-workspace',
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      revisionId: 'rev-x',
      fromStatusKey: 'todo',
      toStatusKey: 'in_progress',
    });
    expect(crossWorkspace.notifiedUserIds).toEqual([]);
    expect(capture.events).toHaveLength(0);
  });

  it('walks the watcher roster in pages — every watcher mailed exactly once across pages', async () => {
    const s = await buildScenario();
    // 4 more watchers (5 total) walked with pageSize 2 → 3 pages.
    for (let i = 0; i < 4; i++) {
      const { ctx } = await addWsMember(s.fx, `pager${i}@example.com`, `Pager ${i}`);
      await watchersService.watch(s.issueId, ctx);
    }
    const capture = captureEmailEvents();
    const comment = await commentsService.addComment(s.issueId, { bodyMd: 'Page me.' }, s.fx.ctx);
    capture.events.length = 0;

    const result = await watcherNotificationsService.fanOut(
      {
        kind: 'comment',
        workspaceId: s.fx.workspaceId,
        workItemId: s.issueId,
        actorId: s.fx.ownerId,
        commentId: comment.id,
        mentionedUserIds: [],
      },
      { pageSize: 2 },
    );

    expect(result.notifiedUserIds).toHaveLength(5);
    expect(new Set(result.notifiedUserIds).size).toBe(5);
    expect(capture.events).toHaveLength(5);
  });
});

describe('watcherNotificationsService.fanOut — transition events', () => {
  it('mails watchers with the resolved status label and the revision-scoped idempotency key', async () => {
    const s = await buildScenario();
    const capture = captureEmailEvents();

    const result = await watcherNotificationsService.fanOut({
      kind: 'transition',
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      revisionId: 'rev-42',
      fromStatusKey: 'todo',
      toStatusKey: 'in_progress',
    });

    expect(result.notifiedUserIds).toEqual([s.watcher.id]);
    expect(capture.events).toHaveLength(1);
    const evt = capture.events[0]!.data;
    expect(evt.idempotencyKey).toBe(`watcher-transition:rev-42:${s.watcher.id}`);
    expect(evt.template).toBe('watcher-transition-notification');
    if (evt.template !== 'watcher-transition-notification') throw new Error('unreachable');
    // The DEFAULT workflow's display label for `in_progress`.
    const status = await workflowsService.getStatusByKey(
      s.fx.projectId,
      'in_progress',
      s.fx.workspaceId,
    );
    expect(evt.data.statusName).toBe(status!.label);
    expect(evt.data.actorName).toBe(s.fx.owner.name);
  });

  it('falls back to the status key when the status no longer exists at send time', async () => {
    const s = await buildScenario();
    const capture = captureEmailEvents();

    await watcherNotificationsService.fanOut({
      kind: 'transition',
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      revisionId: 'rev-43',
      fromStatusKey: 'todo',
      toStatusKey: 'vanished_status',
    });

    expect(capture.events).toHaveLength(1);
    const evt = capture.events[0]!.data;
    if (evt.template !== 'watcher-transition-notification') throw new Error('unreachable');
    expect(evt.data.statusName).toBe('vanished_status');
  });
});

// The Motir system account's address (`system@motir.internal`) is reserved and cannot
// receive mail. The auto-watch hook never adds it, so its watcher row is inserted
// directly here: an item it was ALREADY watching when that rule shipped (MOTIR-13820).
describe('watcherNotificationsService.fanOut — the Motir system account', () => {
  async function watchedByMotir() {
    const s = await buildScenario();
    const motirId = await seedMotirAccount();
    await adminDb.$transaction((tx) => watcherRepository.add(s.issueId, motirId, tx));
    return s;
  }

  it('is never mailed on a comment; the other watchers still are', async () => {
    const s = await watchedByMotir();
    const capture = captureEmailEvents();
    const comment = await commentsService.addComment(s.issueId, { bodyMd: 'Hi.' }, s.fx.ctx);
    capture.events.length = 0;

    const result = await watcherNotificationsService.fanOut({
      kind: 'comment',
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      commentId: comment.id,
      mentionedUserIds: [],
    });

    expect(result.notifiedUserIds).toEqual([s.watcher.id]);
    expect(capture.events.map((e) => e.data.to)).toEqual(['watcher@example.com']);
  });

  it('is never mailed on a status change; the other watchers still are', async () => {
    const s = await watchedByMotir();
    const capture = captureEmailEvents();

    const result = await watcherNotificationsService.fanOut({
      kind: 'transition',
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      revisionId: 'rev-motir',
      fromStatusKey: 'todo',
      toStatusKey: 'in_progress',
    });

    expect(result.notifiedUserIds).toEqual([s.watcher.id]);
    expect(capture.events.map((e) => e.data.to)).toEqual(['watcher@example.com']);
  });
});

// The `transitioned · email` channel gate (Story 5.7 · Subtask 5.7.11). The
// watcher transition email is the `email` channel of the `transitioned` event
// type; a watcher who turned it OFF must be dropped at the SEND decision. The
// `transitioned` row is settable via the service since 5.7.12; the preference
// row is seeded directly via the repository here as a test shortcut — the gate
// (`filterChannelEnabled`) reads the stored value regardless of `settable`.
async function setTransitionedEmailPref(userId: string, enabled: boolean) {
  await adminDb.$transaction((tx) =>
    notificationPreferenceRepository.upsert(
      { userId, eventType: NOTIFICATION_EVENT_TYPE.transitioned, channel: 'email', enabled },
      tx,
    ),
  );
}

describe('watcherNotificationsService.fanOut — transition email channel gate (5.7.11)', () => {
  const transitionInput = (s: Scenario) => ({
    kind: 'transition' as const,
    workspaceId: s.fx.workspaceId,
    workItemId: s.issueId,
    actorId: s.fx.ownerId,
    revisionId: 'rev-pref',
    fromStatusKey: 'todo',
    toStatusKey: 'in_progress',
  });

  it('suppresses the email for a watcher who turned `transitioned · email` OFF', async () => {
    const s = await buildScenario();
    await setTransitionedEmailPref(s.watcher.id, false);
    const capture = captureEmailEvents();

    const result = await watcherNotificationsService.fanOut(transitionInput(s));

    expect(result.notifiedUserIds).toEqual([]);
    expect(capture.events).toHaveLength(0);
  });

  it('still delivers when the preference is unset (default ON) or explicitly ON', async () => {
    const s = await buildScenario();
    const capture = captureEmailEvents();

    // Unset → documented default ON.
    const unset = await watcherNotificationsService.fanOut(transitionInput(s));
    expect(unset.notifiedUserIds).toEqual([s.watcher.id]);

    // Explicit ON → still delivered.
    await setTransitionedEmailPref(s.watcher.id, true);
    capture.events.length = 0;
    const on = await watcherNotificationsService.fanOut({
      ...transitionInput(s),
      revisionId: 'rev-on',
    });
    expect(on.notifiedUserIds).toEqual([s.watcher.id]);
    expect(capture.events).toHaveLength(1);
  });

  it('gates only the opted-out watcher; others on the same event still receive it', async () => {
    const s = await buildScenario();
    const { user: second, ctx: secondCtx } = await addWsMember(
      s.fx,
      'keeps-email@example.com',
      'Keeps Email',
    );
    await watchersService.watch(s.issueId, secondCtx);
    await setTransitionedEmailPref(s.watcher.id, false); // only the first opts out
    const capture = captureEmailEvents();

    const result = await watcherNotificationsService.fanOut(transitionInput(s));

    expect(result.notifiedUserIds).toEqual([second.id]);
    expect(capture.events).toHaveLength(1);
    expect(capture.events[0]!.data.to).toBe('keeps-email@example.com');
  });

  it('applies the gate per page across a paged roster walk', async () => {
    const s = await buildScenario();
    // 4 more watchers (5 total); pageSize 2 → 3 pages. Opt two of them out,
    // spanning a page boundary, to prove the gate runs on every page.
    const extra: string[] = [];
    for (let i = 0; i < 4; i++) {
      const { user, ctx } = await addWsMember(s.fx, `pref${i}@example.com`, `Pref ${i}`);
      await watchersService.watch(s.issueId, ctx);
      extra.push(user.id);
    }
    await setTransitionedEmailPref(s.watcher.id, false); // page 1
    await setTransitionedEmailPref(extra[2]!, false); // page 2/3 boundary
    const capture = captureEmailEvents();

    const result = await watcherNotificationsService.fanOut(transitionInput(s), { pageSize: 2 });

    // 5 watchers − 2 opted out = 3 delivered, each exactly once.
    expect(result.notifiedUserIds).toHaveLength(3);
    expect(result.notifiedUserIds).not.toContain(s.watcher.id);
    expect(result.notifiedUserIds).not.toContain(extra[2]);
    expect(capture.events).toHaveLength(3);
  });

  it('does NOT gate the COMMENT branch by `transitioned · email` (the comment email still sends)', async () => {
    const s = await buildScenario();
    // Opting out of transition email must not affect comment emails — the
    // comment branch is intentionally ungated (a separate matrix question).
    await setTransitionedEmailPref(s.watcher.id, false);
    const capture = captureEmailEvents();
    const comment = await commentsService.addComment(
      s.issueId,
      { bodyMd: 'Still mailed.' },
      s.fx.ctx,
    );
    capture.events.length = 0;

    const result = await watcherNotificationsService.fanOut({
      kind: 'comment',
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      commentId: comment.id,
      mentionedUserIds: [],
    });

    expect(result.notifiedUserIds).toEqual([s.watcher.id]);
    expect(capture.events).toHaveLength(1);
  });
});

describe('work-item/transitioned emit seam', () => {
  it('updateStatus emits post-commit with actor, keys, and the written revision id', async () => {
    const s = await buildScenario();
    const capture = captureJobEvents();

    await workItemsService.updateStatus(s.issueId, 'in_progress', s.fx.ctx);

    const emitted = transitionedEvents(capture.events);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      fromStatusKey: 'todo',
      toStatusKey: 'in_progress',
    });
    // The revisionId is the revision row the transition wrote.
    const revision = await adminDb.workItemRevision.findFirst({
      where: { workItemId: s.issueId },
      orderBy: { changedAt: 'desc' },
    });
    expect(emitted[0]!.revisionId).toBe(revision!.id);
    capture.restore();
  });

  it('emits nothing on a no-op move, and nothing when the transition rolls back', async () => {
    const s = await buildScenario();
    const capture = captureJobEvents();

    await workItemsService.updateStatus(s.issueId, 'todo', s.fx.ctx); // no-op
    await expect(
      workItemsService.updateStatus(s.issueId, 'done', s.fx.ctx), // illegal under the default restricted workflow
    ).rejects.toThrow(IllegalTransitionError);

    expect(transitionedEvents(capture.events)).toHaveLength(0);
    capture.restore();
  });

  it('the board cross-column move emits the same event; a within-column re-rank does not', async () => {
    const s = await buildScenario();
    // A minimal per-status board (the move-card fixture shape, one column per
    // default status).
    const statuses = await workflowsService.listStatusesByProject(s.fx.projectId, s.fx.workspaceId);
    const board = await adminDb.board.create({
      data: {
        workspaceId: s.fx.workspaceId,
        projectId: s.fx.projectId,
        name: 'Board',
        type: 'kanban',
        position: 'a0',
      },
    });
    const columns: Record<string, string> = {};
    let pos = 0;
    for (const st of statuses) {
      const col = await adminDb.boardColumn.create({
        data: {
          workspaceId: s.fx.workspaceId,
          projectId: s.fx.projectId,
          boardId: board.id,
          name: st.label,
          position: `c${(pos++).toString(36)}`,
        },
      });
      columns[st.key] = col.id;
      await adminDb.boardColumnStatus.create({
        data: {
          workspaceId: s.fx.workspaceId,
          projectId: s.fx.projectId,
          boardId: board.id,
          columnId: col.id,
          statusId: st.id,
        },
      });
    }
    const capture = captureJobEvents();

    // Cross-column: todo → in_progress. One transitioned event.
    await boardsService.moveCard(
      board.id,
      s.issueId,
      { toColumnId: columns['in_progress']! },
      s.fx.ctx,
    );
    let emitted = transitionedEvents(capture.events);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      actorId: s.fx.ownerId,
      fromStatusKey: 'todo',
      toStatusKey: 'in_progress',
    });

    // Within-column re-rank: no transition attempted, no event.
    capture.events.length = 0;
    await boardsService.moveCard(
      board.id,
      s.issueId,
      { toColumnId: columns['in_progress']! },
      s.fx.ctx,
    );
    emitted = transitionedEvents(capture.events);
    expect(emitted).toHaveLength(0);
    capture.restore();
  });
});

describe('watcherNotify jobs — in-process runs', () => {
  it('registers both consumers in the job registry', () => {
    expect(jobDefinitions).toContain(watcherNotifyOnCommentCreated);
    expect(jobDefinitions).toContain(watcherNotifyOnTransitioned);
  });

  it('drives the comment event end-to-end: watcher mailed, mentioned user skipped, run recorded', async () => {
    const s = await buildScenario();
    const { user: mentioned, ctx: mentionedCtx } = await addWsMember(
      s.fx,
      'tagged@example.com',
      'Tagged',
    );
    await watchersService.watch(s.issueId, mentionedCtx);
    const capture = captureEmailEvents();
    const comment = await commentsService.addComment(
      s.issueId,
      { bodyMd: 'Hello both.' },
      s.fx.ctx,
    );
    capture.events.length = 0;

    const data: WorkItemCommentCreatedData = {
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      commentId: comment.id,
      authorId: s.fx.ownerId,
      mentionedUserIds: [mentioned.id],
    };
    const engine = new JobTestEngine({
      function: watcherNotifyOnCommentCreated,
      events: [{ name: 'work-item/comment.created', data }],
    });
    const { result } = await engine.execute();

    expect(result).toEqual({ notifiedUserIds: [s.watcher.id] });
    expect(capture.events).toHaveLength(1);
    expect(capture.events[0]!.data.idempotencyKey).toBe(
      `watcher-comment:${comment.id}:${s.watcher.id}`,
    );

    const runs = await adminDb.jobRun.findMany({
      where: { functionId: 'watcher-notify/comment.created' },
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe('succeeded');
    expect(runs[0]!.workspaceId).toBe(s.fx.workspaceId);
  });

  it('drives the transitioned event end-to-end: watcher mailed, run recorded', async () => {
    const s = await buildScenario();
    const capture = captureEmailEvents();

    const data: WorkItemTransitionedData = {
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      fromStatusKey: 'todo',
      toStatusKey: 'in_progress',
      revisionId: 'rev-e2e',
    };
    const engine = new JobTestEngine({
      function: watcherNotifyOnTransitioned,
      events: [{ name: 'work-item/transitioned', data }],
    });
    const { result } = await engine.execute();

    expect(result).toEqual({ notifiedUserIds: [s.watcher.id] });
    expect(capture.events).toHaveLength(1);
    expect(capture.events[0]!.data.idempotencyKey).toBe(
      `watcher-transition:rev-e2e:${s.watcher.id}`,
    );

    const runs = await adminDb.jobRun.findMany({
      where: { functionId: 'watcher-notify/transitioned' },
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe('succeeded');
  });
});

// The replay cell of the Story-5.4 matrix (Subtask 5.4.11). A replayed /
// retried fan-out event re-runs the whole job — the dedupe lives one hop
// DOWNSTREAM: the re-emitted `email.send` events carry byte-identical
// idempotency keys, and the email.send job's event-level idempotency
// (`event.data.idempotencyKey` — the finding-#40-proven mechanism) drops the
// duplicates. So the contract under test is key STABILITY across runs, plus
// the seam binding: the fan-out writes its key at the exact path email.send
// dedups on.
describe('replay idempotency — a re-run fan-out re-emits identical keys', () => {
  it('binds the seam: the fan-out keys land at the path email.send dedups on', () => {
    expect(EMAIL_SEND_IDEMPOTENCY).toBe('event.data.idempotencyKey');
  });

  it('replaying the comment event emits the same recipients and the same keys', async () => {
    const s = await buildScenario();
    const capture = captureEmailEvents();
    const comment = await commentsService.addComment(s.issueId, { bodyMd: 'Replay me.' }, s.fx.ctx);
    capture.events.length = 0;

    const data: WorkItemCommentCreatedData = {
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      commentId: comment.id,
      authorId: s.fx.ownerId,
      mentionedUserIds: [],
    };
    const run = async () => {
      const engine = new JobTestEngine({
        function: watcherNotifyOnCommentCreated,
        events: [{ name: 'work-item/comment.created', data }],
      });
      const { result } = await engine.execute();
      const keys = capture.events.map((e) => e.data.idempotencyKey);
      capture.events.length = 0;
      return { result, keys };
    };

    const first = await run();
    const second = await run();

    expect(first.keys).toEqual([`watcher-comment:${comment.id}:${s.watcher.id}`]);
    expect(second.keys).toEqual(first.keys);
    expect(second.result).toEqual(first.result);
  });

  it('replaying the transitioned event emits the same keys', async () => {
    const s = await buildScenario();
    const capture = captureEmailEvents();

    const data: WorkItemTransitionedData = {
      workspaceId: s.fx.workspaceId,
      workItemId: s.issueId,
      actorId: s.fx.ownerId,
      fromStatusKey: 'todo',
      toStatusKey: 'in_progress',
      revisionId: 'rev-replay',
    };
    const run = async () => {
      const engine = new JobTestEngine({
        function: watcherNotifyOnTransitioned,
        events: [{ name: 'work-item/transitioned', data }],
      });
      await engine.execute();
      const keys = capture.events.map((e) => e.data.idempotencyKey);
      capture.events.length = 0;
      return keys;
    };

    expect(await run()).toEqual([`watcher-transition:rev-replay:${s.watcher.id}`]);
    expect(await run()).toEqual([`watcher-transition:rev-replay:${s.watcher.id}`]);
  });
});

describe('watcherCommentNotification template', () => {
  const props = {
    recipientName: 'Wanda Watcher',
    authorName: 'Yue Zhu',
    workItemIdentifier: 'PROD-7',
    workItemTitle: 'Ship watchers',
    excerpt: 'A note.',
    issueUrl: 'http://localhost:3000/items/PROD-7',
  };

  it('renders subject, lede, excerpt, the UNREDACTED deep link, and the watch reason', async () => {
    const rendered = await watcherCommentNotificationEmail(props);
    expect(rendered.subject).toBe('Yue Zhu commented on PROD-7: Ship watchers');
    expect(rendered.text).toContain('Hi Wanda Watcher,');
    expect(rendered.text).toContain('Yue Zhu commented on PROD-7: Ship watchers.');
    expect(rendered.text).toContain('A note.');
    // The dev-console grep contract: the URL appears verbatim, never `label (url)`.
    expect(rendered.text).toContain(`View work item: ${props.issueUrl}`);
    expect(rendered.text).toContain("You're receiving this because you watch PROD-7.");
    expect(rendered.html).toContain(props.issueUrl);
  });

  it('omits a null excerpt and renders the zh locale', async () => {
    const noExcerpt = await watcherCommentNotificationEmail({ ...props, excerpt: null });
    expect(noExcerpt.text).not.toContain('A note.');

    const zh = await watcherCommentNotificationEmail({ ...props, locale: 'zh' });
    expect(zh.subject).toBe('Yue Zhu在PROD-7中发表了评论：Ship watchers');
    expect(zh.text).toContain('查看工作项');
    expect(zh.text).toContain(props.issueUrl);
  });
});

describe('watcherTransitionNotification template', () => {
  const props = {
    recipientName: 'Wanda Watcher',
    actorName: 'Yue Zhu',
    workItemIdentifier: 'PROD-7',
    workItemTitle: 'Ship watchers',
    statusName: 'In progress',
    issueUrl: 'http://localhost:3000/items/PROD-7',
  };

  it('renders subject, lede, the UNREDACTED deep link, and the watch reason', async () => {
    const rendered = await watcherTransitionNotificationEmail(props);
    expect(rendered.subject).toBe('Yue Zhu moved PROD-7 to In progress');
    expect(rendered.text).toContain('Hi Wanda Watcher,');
    expect(rendered.text).toContain('Yue Zhu moved PROD-7: Ship watchers to In progress.');
    expect(rendered.text).toContain(`View work item: ${props.issueUrl}`);
    expect(rendered.text).toContain("You're receiving this because you watch PROD-7.");
    expect(rendered.html).toContain(props.issueUrl);
  });

  it('renders the zh locale', async () => {
    const rendered = await watcherTransitionNotificationEmail({ ...props, locale: 'zh' });
    expect(rendered.subject).toBe('Yue Zhu将PROD-7移至In progress');
    expect(rendered.text).toContain('查看工作项');
    expect(rendered.text).toContain(props.issueUrl);
  });
});
