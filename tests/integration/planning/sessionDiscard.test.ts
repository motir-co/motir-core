import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import type { ProjectContext } from '@/lib/projects';
import { buildScope } from '@/lib/planChange/scope';
import {
  NotSessionOwnerError,
  PlanSessionEndedError,
  ResumeAlreadyStartedError,
  SessionNotFailedError,
} from '@/lib/planChange/errors';
import { planTargetLockRepository } from '@/lib/repositories/planTargetLockRepository';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { workItemsService } from '@/lib/services/workItemsService';
import { workspacesService } from '@/lib/services/workspacesService';
import { createTestUser, makeWorkItemFixture, type WorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';

import { planSessionDiscardService } from '@/lib/services/planSessionDiscardService';
import { planChangeSessionsService } from '@/lib/services/planChangeSessionsService';

// DISCARDING A FAILED PLANNING SESSION (Bug MOTIR-13020), against a REAL Postgres: the session
// ends (or, beside a waiting plan, only its walk plan is declined), the cards go back, the
// permission is Resume's, and a Resume that bound first or an end that came first is refused.

const T = { timeout: 120_000 };
let fx: WorkItemFixture;

beforeEach(async () => {
  await truncateAuthTables();
  fx = await makeWorkItemFixture();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const me = (f: WorkItemFixture = fx): ProjectContext => ({
  userId: f.ownerId,
  workspaceId: f.workspaceId,
  projectId: f.projectId,
  project: f.project,
});
const asUser = (userId: string): ProjectContext => ({ ...me(), userId });

async function seedCard() {
  const dto = await workItemsService.createWorkItem(
    { projectId: fx.projectId, kind: 'task', title: 'The card' },
    fx.ctx,
  );
  await adminDb.workItem.update({ where: { id: dto.id }, data: { status: 'in_progress' } });
  return { id: dto.id, key: dto.identifier };
}

/** A failed-waiting session with its `generating` plan and a held card, built the real way. */
async function failedSession(
  opts: {
    proposals?: number;
    planStatus?: 'generating' | 'stopped' | null;
    failedJobId?: string | null;
  } = {},
) {
  const card = await seedCard();
  const session = await planChangeSessionsService.startWithFirstTurn(
    me(),
    buildScope([card.key]),
    'Split it',
  );
  await adminDb.planChangeSession.update({
    where: { id: session.id },
    data: {
      lastJobId: 'job-1',
      failedAt: new Date(),
      failedJobId: opts.failedJobId === undefined ? 'job-1' : opts.failedJobId,
      failureReason: 'rate_limited',
      failureStopPhase: 'author',
      failureStopRef: 'planItem:abc',
      failureStopTitle: 'Export',
    },
  });
  if (opts.planStatus === null) return { sessionId: session.id, planId: null, card };
  const plan = await adminDb.plan.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      sessionId: session.id,
      status: opts.planStatus ?? 'generating',
      sourceJobId: 'job-1',
      createdById: fx.ownerId,
    },
  });
  for (let i = 0; i < (opts.proposals ?? 2); i++) {
    await adminDb.planItem.create({
      data: {
        workspaceId: fx.workspaceId,
        planId: plan.id,
        op: 'add',
        proposedFields: { title: `P${i}`, kind: 'subtask' },
        blockedByRefs: [],
      },
    });
  }
  return { sessionId: session.id, planId: plan.id, card };
}

const sessionRow = (id: string) => adminDb.planChangeSession.findUniqueOrThrow({ where: { id } });
const planRow = (id: string) => adminDb.plan.findUniqueOrThrow({ where: { id } });

const lockCount = (sessionId: string) => adminDb.planTargetLock.count({ where: { sessionId } });
const cardStatus = async (id: string) =>
  (await adminDb.workItem.findUniqueOrThrow({ where: { id } })).status;

describe('the session ends', () => {
  it(
    'declines the unfinished plan as discarded, frees the cards and ends the session',
    T,
    async () => {
      const f = await failedSession();

      const out = await planSessionDiscardService.discard(me(), f.sessionId);

      expect(out).toEqual({ sessionId: f.sessionId, outcome: 'ended' });
      const plan = await planRow(f.planId!);
      expect(plan.status).toBe('declined');
      expect(plan.decisionReason).toBe('discarded');
      expect(plan.decidedById).toBe(fx.ownerId);
      const s = await sessionRow(f.sessionId);
      expect(s.endedAt).not.toBeNull();
      expect(s.endReason).toBe('discarded');
      expect(s.endedById).toBe(fx.ownerId);
      expect(await lockCount(f.sessionId)).toBe(0);
      expect(await cardStatus(f.card.id)).not.toBe('planning');
    },
  );

  it('works with no plan row at all (a stalled MCP session)', T, async () => {
    const f = await failedSession({ planStatus: null, failedJobId: null });

    const out = await planSessionDiscardService.discard(me(), f.sessionId);

    expect(out.outcome).toBe('ended');
    expect((await sessionRow(f.sessionId)).endReason).toBe('discarded');
    expect(await lockCount(f.sessionId)).toBe(0);
  });

  it('works with a stopped plan', T, async () => {
    const f = await failedSession({ planStatus: 'stopped' });

    const out = await planSessionDiscardService.discard(me(), f.sessionId);

    expect(out.outcome).toBe('ended');
    expect((await planRow(f.planId!)).status).toBe('declined');
    expect((await planRow(f.planId!)).decisionReason).toBe('discarded');
  });
});

describe('a plan that waits beside the failed walk', () => {
  it('is NOT declined: only the walk plan goes and the session stays open', T, async () => {
    const f = await failedSession();
    const waiting = await adminDb.plan.create({
      data: {
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        sessionId: f.sessionId,
        status: 'planned',
        sourceJobId: 'job-0',
        createdById: fx.ownerId,
      },
    });
    // The walk plan must be the LATEST one, as a resumed walk would be.
    await adminDb.plan.update({
      where: { id: f.planId! },
      data: { createdAt: new Date(Date.now() + 60_000) },
    });

    const out = await planSessionDiscardService.discard(me(), f.sessionId);

    expect(out.outcome).toBe('cleared');
    expect((await planRow(waiting.id)).status).toBe('planned');
    expect((await planRow(f.planId!)).status).toBe('declined');
    const s = await sessionRow(f.sessionId);
    expect(s.endedAt).toBeNull();
    expect(s.failedAt).toBeNull();
    expect(s.failedJobId).toBeNull();
  });
});

describe('who may discard', () => {
  it('a non-owner member is refused and nothing changes', T, async () => {
    const f = await failedSession();
    const other = await createTestUser({ name: 'Other' });
    await workspacesService.addMember({
      userId: other.id,
      workspaceId: fx.workspaceId,
      workspaceRole: 'member',
    });
    const before = [await sessionRow(f.sessionId), await planRow(f.planId!)];

    await expect(
      planSessionDiscardService.discard(asUser(other.id), f.sessionId),
    ).rejects.toBeInstanceOf(NotSessionOwnerError);

    expect([await sessionRow(f.sessionId), await planRow(f.planId!)]).toEqual(before);
  });

  it('a project manager may discard another member’s session', T, async () => {
    const f = await failedSession();
    const manager = await createTestUser({ name: 'Manager' });
    await workspacesService.addMember({
      userId: manager.id,
      workspaceId: fx.workspaceId,
      workspaceRole: 'manager',
    });

    const out = await planSessionDiscardService.discard(asUser(manager.id), f.sessionId);

    expect(out.outcome).toBe('ended');
    expect((await sessionRow(f.sessionId)).endedById).toBe(manager.id);
  });
});

describe('the refusals and the races', () => {
  it('an ended session is refused', T, async () => {
    const f = await failedSession();
    await planSessionDiscardService.discard(me(), f.sessionId);

    await expect(planSessionDiscardService.discard(me(), f.sessionId)).rejects.toBeInstanceOf(
      PlanSessionEndedError,
    );
  });

  it('a session a Resume already re-bound is refused RESUME_ALREADY_STARTED', T, async () => {
    const f = await failedSession();
    await adminDb.planChangeSession.update({
      where: { id: f.sessionId },
      data: {
        failedAt: null,
        failedJobId: null,
        failureReason: null,
        failureStopPhase: null,
        failureStopRef: null,
        failureStopTitle: null,
        lastJobId: 'job-2',
      },
    });

    await expect(planSessionDiscardService.discard(me(), f.sessionId)).rejects.toBeInstanceOf(
      ResumeAlreadyStartedError,
    );
    expect((await sessionRow(f.sessionId)).endedAt).toBeNull();
  });

  it('a session that never failed is refused SESSION_NOT_FAILED', T, async () => {
    const f = await failedSession({ planStatus: null });
    await adminDb.planChangeSession.update({
      where: { id: f.sessionId },
      data: {
        failedAt: null,
        failedJobId: null,
        failureReason: null,
        failureStopPhase: null,
        failureStopRef: null,
        failureStopTitle: null,
        lastJobId: null,
      },
    });

    await expect(planSessionDiscardService.discard(me(), f.sessionId)).rejects.toBeInstanceOf(
      SessionNotFailedError,
    );
  });

  it('two Discards at once give one outcome and one refusal', T, async () => {
    const f = await failedSession();

    const results = await Promise.allSettled([
      planSessionDiscardService.discard(me(), f.sessionId),
      planSessionDiscardService.discard(me(), f.sessionId),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(PlanSessionEndedError);
  });
});

describe('planTargetLockRepository.listHolders', () => {
  const holders = (sessionIds: string[], planIds: string[]) =>
    withWorkspaceContext(
      { userId: fx.ownerId, workspaceId: fx.workspaceId, projectId: fx.projectId },
      (tx) => planTargetLockRepository.listHolders({ sessionIds, planIds }, tx),
    );

  it(
    'names the sessions and plans that hold a live card, and nothing for empty input',
    T,
    async () => {
      const f = await failedSession();
      const empty = await holders([], []);
      expect(empty.sessionIds.size + empty.planIds.size).toBe(0);

      const bySession = await holders([f.sessionId], []);
      expect(bySession.sessionIds.has(f.sessionId)).toBe(true);

      await adminDb.planTargetLock.updateMany({
        where: { sessionId: f.sessionId },
        data: { sessionId: null, planId: f.planId! },
      });
      const byPlan = await holders([], [f.planId!]);
      expect(byPlan.planIds.has(f.planId!)).toBe(true);
    },
  );

  it('ignores a held card that has been archived', T, async () => {
    const f = await failedSession();
    await adminDb.workItem.update({ where: { id: f.card.id }, data: { archivedAt: new Date() } });
    const out = await holders([f.sessionId], []);
    expect(out.sessionIds.size).toBe(0);
  });
});
