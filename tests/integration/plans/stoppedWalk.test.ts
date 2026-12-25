import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import type { ProjectContext } from '@/lib/projects';
import { buildScope } from '@/lib/planChange/scope';
import { SessionNotFailedError } from '@/lib/planChange/errors';
import { PlanNotDecidableYetError, PlanWalkIncompleteError } from '@/lib/plans/errors';
import { workItemsService } from '@/lib/services/workItemsService';
import { workspacesService } from '@/lib/services/workspacesService';
import { createTestUser, makeWorkItemFixture, type WorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';

// Bug MOTIR-11701 — A WALK STOPPED BEFORE EVERY CARD WAS WRITTEN CLOSES `stopped`,
// NEVER `planned`, against a REAL Postgres.
//
// Production: plan cmwlyn36904nk01adfoofe26z's walk was stopped with two committed
// cards (MOTIR-11678, MOTIR-11685) listed for re-authoring and never re-authored. It
// closed `planned`, raised its gate, and could be approved — committing cards whose
// bodies the walk had never written. Now:
//
//   * the close reads the plan's authoring state under the plan lock; owed a card (or
//     told by the producer its walk ended early) it closes `stopped`, raises no gate,
//     and records a resumable `stopped` failure on the plan's session;
//   * approve is refused by name (`PLAN_WALK_INCOMPLETE`) and commits nothing;
//   * Resume continues the SAME plan, and a close that now finds every card written
//     goes to `planned` with its gate;
//   * a plan nobody walked (written by hand over the MCP) closes as it always did.
//
// motir-ai is stubbed at its client boundary (`submitJob`); everything else ships.

let jobSeq = 0;
const submitJobMock = vi.fn();
vi.mock('@/lib/ai/motirAiClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/motirAiClient')>()),
  submitJob: (...args: unknown[]) => submitJobMock(...args),
}));

const { plansService } = await import('@/lib/services/plansService');
const { planReviewService } = await import('@/lib/services/planReviewService');
const { planDecisionService } = await import('@/lib/services/planDecisionService');
const { approvalGatesService } = await import('@/lib/services/approvalGatesService');
const { planChangeSessionsService } = await import('@/lib/services/planChangeSessionsService');
const { planSessionResumeService } = await import('@/lib/services/planSessionResumeService');
const { planGateService } = await import('@/lib/services/planGateService');
const { withWorkspaceServiceContext } = await import('@/lib/workspaces/context');

const T = { timeout: 120_000 };

let fx: WorkItemFixture;

beforeEach(async () => {
  vi.restoreAllMocks();
  await truncateAuthTables();
  submitJobMock.mockReset();
  submitJobMock.mockImplementation(async () => ({ jobId: `job-${++jobSeq}` }));
  fx = await makeWorkItemFixture();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const me = (): ProjectContext => ({
  userId: fx.ownerId,
  workspaceId: fx.workspaceId,
  projectId: fx.projectId,
  project: fx.project,
});

const planRow = (id: string) => adminDb.plan.findUniqueOrThrow({ where: { id } });
const sessionRow = (id: string) => adminDb.planChangeSession.findUniqueOrThrow({ where: { id } });
const gatesOf = (planId: string) =>
  adminDb.approvalGate.findMany({ where: { kind: 'plan_approval', subjectId: planId } });
const awaitingGate = async (planId: string) =>
  (await gatesOf(planId)).find((g) => g.state === 'awaiting') ?? null;

/** Appends `titles` as `add`s under a live lay step, stamps the first `written` of them
 *  as finished by their author, and ends the lay — the shape a walk leaves. */
async function walk(planId: string, titles: string[], written: number) {
  await plansService.recordPlanStep(
    planId,
    { sessionKey: 'lay', kind: 'lay', targetRef: null },
    fx.ctx,
  );
  const appended = await plansService.addProposals(
    planId,
    titles.map((title) => ({ op: 'add' as const, proposedFields: { title, kind: 'task' } })),
    fx.ctx,
  );
  const ids = appended.appendedItemIds as string[];
  for (const id of ids.slice(0, written)) {
    await plansService.deepenProposal(planId, id, { authorFinished: true }, fx.ctx);
  }
  await plansService.endPlanStep(planId, 'lay', fx.ctx);
  return ids;
}

/** An author session that opened on `targetRef` and ended. */
async function authorSessionEnded(planId: string, targetRef: string) {
  const key = `author-${targetRef}`;
  await plansService.recordPlanStep(planId, { sessionKey: key, kind: 'author', targetRef }, fx.ctx);
  await plansService.endPlanStep(planId, key, fx.ctx);
}

/** A plan with no conversation, in `generating`. */
async function barePlan(title = 'A plan') {
  return (await plansService.createPlan(fx.projectId, { title }, fx.ctx)).id;
}

/** A conversation's first attempt: a card held at Planning and its `generating` plan. */
async function attempt() {
  const card = await workItemsService.createWorkItem(
    { projectId: fx.projectId, kind: 'story', title: `Card ${Math.random()}` },
    fx.ctx,
  );
  await adminDb.workItem.update({ where: { id: card.id }, data: { status: 'in_progress' } });
  const session = await planChangeSessionsService.startWithFirstTurn(
    me(),
    buildScope([card.identifier]),
    'plan this story',
  );
  const first = await planChangeSessionsService.submit(me(), { sessionId: session.id });
  return { card, sessionId: session.id, planId: first.planId, jobId: first.jobId };
}

describe('the close (Bug MOTIR-11701)', () => {
  it('⚠️ a walk owed a card closes `stopped`: no gate, a `stopped` revision', T, async () => {
    const planId = await barePlan();
    await walk(planId, ['Written', 'Never written'], 1);

    const closed = await plansService.markPlanned(planId, fx.ctx, { summary: 'the briefing' });

    expect(closed.status).toBe('stopped');
    const row = await planRow(planId);
    expect(row.status).toBe('stopped');
    expect(row.plannedAt).toBeNull();
    expect(row.summary).toBe('the briefing');
    expect(await gatesOf(planId)).toHaveLength(0);
    const revision = await adminDb.planRevision.findFirstOrThrow({
      where: { planId, changeKind: 'stopped' },
    });
    expect(revision.diff).toMatchObject({ itemCount: 2, unwrittenCount: 1 });
  });

  it('the producer’s word closes it `stopped` even when every card reads written', T, async () => {
    const planId = await barePlan();
    await walk(planId, ['One', 'Two'], 2);

    await plansService.markPlanned(planId, fx.ctx, { walkIncomplete: true });

    expect((await planRow(planId)).status).toBe('stopped');
    const revision = await adminDb.planRevision.findFirstOrThrow({
      where: { planId, changeKind: 'stopped' },
    });
    expect(revision.diff).toMatchObject({ unwrittenCount: 0, reportedIncomplete: true });
  });

  it(
    'a walk that wrote every card closes `planned` with its gate — the counterfactual',
    T,
    async () => {
      const planId = await barePlan();
      await walk(planId, ['One', 'Two'], 2);

      await plansService.markPlanned(planId, fx.ctx);

      expect((await planRow(planId)).status).toBe('planned');
      expect(await awaitingGate(planId)).not.toBeNull();
    },
  );

  it('a plan nobody walked (written by hand) closes `planned` as it always did', T, async () => {
    const planId = await barePlan();
    await plansService.addProposals(
      planId,
      [{ op: 'add', proposedFields: { title: 'Hand-written', kind: 'task' } }],
      fx.ctx,
    );

    await plansService.markPlanned(planId, fx.ctx);

    expect((await planRow(planId)).status).toBe('planned');
    expect(await awaitingGate(planId)).not.toBeNull();
  });
});

describe('approve and decline of an unfinished walk (Bug MOTIR-11701)', () => {
  it('⚠️ approve of a `stopped` plan is refused by name and commits nothing', T, async () => {
    const planId = await barePlan();
    await walk(planId, ['Written', 'Never written'], 1);
    await plansService.markPlanned(planId, fx.ctx);
    const before = await adminDb.workItem.count({ where: { projectId: fx.projectId } });

    const refusal = await planDecisionService
      .approve({ planId, stamp: null, source: 'ui' }, fx.ctx)
      .catch((e: unknown) => e);

    expect(refusal).toBeInstanceOf(PlanWalkIncompleteError);
    expect(refusal).toMatchObject({
      code: 'PLAN_WALK_INCOMPLETE',
      actual: 'stopped',
      unwritten: [expect.objectContaining({ title: 'Never written', key: null })],
    });
    // Resume refuses a walk that recorded no failure, so the refusal never names it (Bug
    // MOTIR-13477).
    expect((refusal as Error).message).not.toMatch(/resume/i);
    expect((refusal as Error).message).toContain('1 not written yet');
    expect((await planRow(planId)).status).toBe('stopped');
    expect(await adminDb.workItem.count({ where: { projectId: fx.projectId } })).toBe(before);
  });

  it('a LEGACY `planned` plan owed a card is refused at the claim, under the lock', T, async () => {
    // Closed complete (gate raised), then a card's written stamp taken away underneath
    // it — the row a close that predates this rule left behind.
    const planId = await barePlan();
    const [first] = await walk(planId, ['One', 'Two'], 2);
    await plansService.markPlanned(planId, fx.ctx);
    const item = await adminDb.planItem.findUniqueOrThrow({ where: { id: first! } });
    const fields = { ...(item.proposedFields as Record<string, string | number | boolean>) };
    delete fields.authorFinished;
    await adminDb.planItem.update({ where: { id: first! }, data: { proposedFields: fields } });
    const read = await approvalGatesService.getForPlan({ planId }, fx.ctx);

    await expect(
      planDecisionService.approve({ planId, stamp: read.stamp, source: 'ui' }, fx.ctx),
    ).rejects.toBeInstanceOf(PlanWalkIncompleteError);
    expect((await planRow(planId)).status).toBe('planned');
    // …and the gate predicate asks nobody about it.
    const assessed = await withWorkspaceServiceContext(fx.workspaceId, async (tx) =>
      planGateService.assess(await adminDb.plan.findUniqueOrThrow({ where: { id: planId } }), tx),
    );
    expect(assessed).toBe('walk_incomplete');
  });

  it(
    'an UNGATED `planned` plan owed a card is refused with no way on that is itself refused',
    T,
    async () => {
      // Bug MOTIR-13477: nobody was asked about this row, so Decline refuses it as well.
      const planId = await barePlan();
      await walk(planId, ['Written', 'Never written'], 1);
      await adminDb.plan.update({ where: { id: planId }, data: { status: 'planned' } });

      const refusal = await planDecisionService
        .approve({ planId, stamp: null, source: 'api' }, fx.ctx)
        .catch((e: unknown) => e);

      expect(refusal).toBeInstanceOf(PlanWalkIncompleteError);
      expect((refusal as PlanWalkIncompleteError).actual).toBe('planned');
      expect((refusal as Error).message).not.toMatch(/resume|decline/i);
      await expect(
        planDecisionService.decline({ planId, stamp: null, source: 'api' }, fx.ctx),
      ).rejects.toBeInstanceOf(PlanNotDecidableYetError);
    },
  );

  it('decline of a `stopped` plan is the plain discard — nobody was asked', T, async () => {
    const planId = await barePlan();
    await walk(planId, ['Written', 'Never written'], 1);
    await plansService.markPlanned(planId, fx.ctx);

    const declined = await planDecisionService.decline(
      { planId, stamp: null, source: 'ui' },
      fx.ctx,
    );

    expect(declined.status).toBe('declined');
    expect((await planRow(planId)).decisionReason).toBe('discarded');
  });
});

describe('the session and Resume (Bug MOTIR-11701)', () => {
  it(
    '⚠️ a stopped close records a resumable `stopped` failure naming what is owed',
    T,
    async () => {
      const a = await attempt();
      await walk(a.planId, ['Written', 'Never written'], 1);

      await plansService.markPlanned(a.planId, fx.ctx);

      const session = await sessionRow(a.sessionId);
      expect(session.failureReason).toBe('stopped');
      expect(session.failureResumable).toBe(true);
      expect(session.failedJobId).toBe(a.jobId);
      expect(session.failureStopPhase).toBe('author');
      expect(session.failureStopTitle).toBe('Never written');
      expect(session.failureNotPlannedYet).toEqual(['Never written']);
      // The cards stay held: the plan is undecided.
      expect(
        await adminDb.planTargetLock.count({
          where: { OR: [{ sessionId: a.sessionId }, { planId: a.planId }] },
        }),
      ).toBeGreaterThan(0);
    },
  );

  it(
    'a walk that RETURNED with a question closes `stopped` and records no failure',
    T,
    async () => {
      const a = await attempt();
      await walk(a.planId, ['Written', 'Never written'], 1);

      await plansService.markPlanned(a.planId, fx.ctx, {
        walkIncomplete: true,
        walkReturned: true,
      });

      expect((await planRow(a.planId)).status).toBe('stopped');
      expect((await sessionRow(a.sessionId)).failedAt).toBeNull();
    },
  );

  // Bug MOTIR-13457 — the review says what finishes the plan, and each answer is held
  // against the door it names.
  const wayOn = async (planId: string) =>
    (await planReviewService.getPlanReview(planId, fx.ctx)).stoppedWayOn;

  it('⚠️ the review names Resume only where Resume is accepted (MOTIR-13457)', T, async () => {
    const failed = await attempt();
    expect(await wayOn(failed.planId)).toBeNull();
    await walk(failed.planId, ['Written', 'Never written'], 1);
    await plansService.markPlanned(failed.planId, fx.ctx);
    expect(await wayOn(failed.planId)).toBe('resume');

    const returned = await attempt();
    await walk(returned.planId, ['Written', 'Never written'], 1);
    await plansService.markPlanned(returned.planId, fx.ctx, {
      walkIncomplete: true,
      walkReturned: true,
    });
    expect(await wayOn(returned.planId)).toBe('reply');
    await expect(planSessionResumeService.resume(me(), returned.sessionId)).rejects.toBeInstanceOf(
      SessionNotFailedError,
    );

    await planSessionResumeService.resume(me(), failed.sessionId);
    expect((await planRow(failed.planId)).status).toBe('generating');
    expect(await wayOn(failed.planId)).toBeNull();
  });

  it('⚠️ a message carries on a stopped plan whose conversation ended', T, async () => {
    const a = await attempt();
    await walk(a.planId, ['Written', 'Never written'], 1);
    await plansService.markPlanned(a.planId, fx.ctx, { walkIncomplete: true, walkReturned: true });
    await planChangeSessionsService.restart(me(), { sessionId: a.sessionId });
    expect((await sessionRow(a.sessionId)).endedAt).not.toBeNull();
    expect((await planRow(a.planId)).status).toBe('stopped');

    // Its starter is told to answer. Another member, whom the carry refuses, is not.
    expect(await wayOn(a.planId)).toBe('reply');
    const other = await createTestUser({ name: 'Other' });
    await workspacesService.addMember({ userId: other.id, workspaceId: fx.workspaceId });
    const theirs = await planReviewService.getPlanReview(a.planId, { ...fx.ctx, userId: other.id });
    expect(theirs.stoppedWayOn).toBe('starter');
    await expect(
      planChangeSessionsService.startCopied({ ...me(), userId: other.id }, a.sessionId, {
        body: 'the answer',
      }),
    ).rejects.toThrow();

    const carried = await planChangeSessionsService.startCopied(me(), a.sessionId, {
      body: 'the answer',
    });
    expect(carried.id).not.toBe(a.sessionId);
    const again = await planChangeSessionsService.submit(me(), { sessionId: carried.id });
    expect(again.planId).toBe(a.planId);
    expect(await planRow(a.planId)).toMatchObject({ status: 'generating', sessionId: carried.id });
  });

  it.each(['generation', 'expand', 'cadence'] as const)(
    '⚠️ a message does not finish a stopped plan of a %s session, so none is asked for',
    T,
    async (origin) => {
      const plan = await plansService.createPlan(
        fx.projectId,
        { title: 'A plan', sourceJobId: `job-${origin}`, session: { origin } },
        fx.ctx,
      );
      await walk(plan.id, ['Written', 'Never written'], 1);
      await plansService.markPlanned(plan.id, fx.ctx, { walkIncomplete: true, walkReturned: true });
      expect((await planRow(plan.id)).status).toBe('stopped');
      expect(await wayOn(plan.id)).toBe('discard');

      // The door it is held against: the answer starts a second plan.
      const sessionId = (await planRow(plan.id)).sessionId!;
      expect((await sessionRow(sessionId)).endedAt).toBeNull();
      await planChangeSessionsService.appendTurn('the answer', me(), { sessionId });
      const next = await planChangeSessionsService.submit(me(), { sessionId });
      expect(next.planId).not.toBe(plan.id);
      expect((await planRow(plan.id)).status).toBe('stopped');
    },
  );

  it('a stopped plan with no conversation has neither (MOTIR-13457)', T, async () => {
    const planId = await barePlan();
    await walk(planId, ['Written', 'Never written'], 1);
    await plansService.markPlanned(planId, fx.ctx);
    expect(await wayOn(planId)).toBe('discard');
  });

  it(
    '⚠️ REPLAY of cmwlyn36904nk01adfoofe26z: the owed cards are exactly MOTIR-11678 and ' +
      'MOTIR-11685, Resume continues the same plan, and writing them closes it `planned`',
    T,
    async () => {
      const a = await attempt();
      // Three `add`s, all written; three committed cards the lay listed for re-authoring,
      // one of which its author session finished. The two left are the production pair.
      const committed = [];
      for (const title of [
        'Already re-authored',
        'Stands for MOTIR-11678',
        'Stands for MOTIR-11685',
      ]) {
        committed.push(
          await workItemsService.createWorkItem(
            { projectId: fx.projectId, kind: 'task', title },
            fx.ctx,
          ),
        );
      }
      const [done, owedA, owedB] = committed as [
        (typeof committed)[number],
        (typeof committed)[number],
        (typeof committed)[number],
      ];
      await plansService.correctPlanBrief(
        a.planId,
        { plannerRecord: { walkListed: committed.map((c) => c.id) } },
        fx.ctx,
      );
      await walk(a.planId, ['Add one', 'Add two', 'Add three'], 3);
      await authorSessionEnded(a.planId, done.id);

      await plansService.markPlanned(a.planId, fx.ctx);

      expect((await planRow(a.planId)).status).toBe('stopped');
      const refusal = (await planDecisionService
        .approve({ planId: a.planId, stamp: null, source: 'ui' }, fx.ctx)
        .catch((e: unknown) => e)) as PlanWalkIncompleteError;
      expect(refusal).toBeInstanceOf(PlanWalkIncompleteError);
      expect(refusal.unwritten.map((u) => u.key)).toEqual([owedA.identifier, owedB.identifier]);
      expect((await sessionRow(a.sessionId)).failureNotPlannedYet).toEqual([
        `${owedA.identifier} Stands for MOTIR-11678`,
        `${owedB.identifier} Stands for MOTIR-11685`,
      ]);

      // Resume: the SAME plan, its walk continued — motir-ai is told it is a stopped walk.
      submitJobMock.mockClear();
      const resumed = await planSessionResumeService.resume(me(), a.sessionId);
      expect(resumed.planId).toBe(a.planId);
      expect(submitJobMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(submitJobMock.mock.calls[0])).toContain(
        JSON.stringify({ planId: a.planId, fromJobId: a.jobId, stoppedWalk: true }),
      );
      const reopened = await planRow(a.planId);
      expect(reopened.status).toBe('generating');
      expect(reopened.sourceJobId).toBe(resumed.jobId);

      // The resumed walk writes the two owed cards, and only those, then closes.
      await authorSessionEnded(a.planId, owedA.id);
      await authorSessionEnded(a.planId, owedB.id);
      await plansService.markPlanned(a.planId, fx.ctx);

      expect((await planRow(a.planId)).status).toBe('planned');
      expect(await awaitingGate(a.planId)).not.toBeNull();
      const session = await sessionRow(a.sessionId);
      expect(session.failedAt).toBeNull();
      expect(session.failureReason).toBeNull();
    },
  );
});

describe('an MCP walk resumes a stopped plan under the revision hold (Bug MOTIR-11701)', () => {
  const actor = { source: 'mcp' as const, harness: 'Claude Code', model: null };

  it('⚠️ `start` re-opens it; `end` closes it `planned` once nothing is owed', T, async () => {
    const planId = await barePlan();
    const [, owed] = await walk(planId, ['Written', 'Never written'], 1);
    await plansService.markPlanned(planId, fx.ctx);
    expect((await planRow(planId)).status).toBe('stopped');

    await plansService.acquireRevisionLease(planId, fx.ctx, actor);
    expect((await planRow(planId)).status).toBe('generating');
    await plansService.deepenProposal(planId, owed!, { authorFinished: true }, fx.ctx);
    const closed = await plansService.closeRevision(planId, fx.ctx, actor);

    expect(closed.status).toBe('planned');
    expect((await planRow(planId)).status).toBe('planned');
    expect(await awaitingGate(planId)).not.toBeNull();
  });

  it(
    '`end` with `walkIncomplete` closes it `stopped` again, and a lapsed hold gives it back `stopped`',
    T,
    async () => {
      const planId = await barePlan();
      await walk(planId, ['Written', 'Never written'], 1);
      await plansService.markPlanned(planId, fx.ctx);

      await plansService.acquireRevisionLease(planId, fx.ctx, actor);
      const again = await plansService.closeRevision(planId, fx.ctx, actor, {
        walkIncomplete: true,
      });
      expect(again.status).toBe('stopped');
      expect(await gatesOf(planId)).toHaveLength(0);

      // Re-opened and abandoned: the release gives it back to what it was re-opened from.
      await plansService.acquireRevisionLease(planId, fx.ctx, actor);
      await plansService.releaseRevisionLease(planId, fx.ctx, actor);
      expect((await planRow(planId)).status).toBe('stopped');
      expect(await gatesOf(planId)).toHaveLength(0);
    },
  );
});

describe('a walk that stopped BEFORE its first proposal (Bug MOTIR-12619)', () => {
  // Production: plan cmxcdmu3y0mw001adyib0vz9g settled its requirement and target, then
  // stopped on a failed code-graph check before any session wrote a proposal. plan.py
  // closed it with `final: true, walkIncomplete: true` over an EMPTY set, and the close
  // discarded it (`declined` / `discarded`, the MOTIR-4124 branch for a pass that FINISHED
  // with nothing to propose) — so the `--resume` plan.py printed was refused.
  it(
    '⚠️ REPRO: an empty close that says its walk is incomplete ends `stopped`, never discarded',
    T,
    async () => {
      const planId = await barePlan();

      const closed = await plansService.markPlanned(planId, fx.ctx, {
        walkIncomplete: true,
        summary: 'the settled requirement and its recorded target',
      });

      expect(closed.status).toBe('stopped');
      const row = await planRow(planId);
      expect(row.status).toBe('stopped');
      expect(row.decisionReason).toBeNull();
      expect(row.decidedAt).toBeNull();
      expect(row.plannedAt).toBeNull();
      expect(row.summary).toBe('the settled requirement and its recorded target');
      expect(await gatesOf(planId)).toHaveLength(0);
      const revision = await adminDb.planRevision.findFirstOrThrow({
        where: { planId, changeKind: 'stopped' },
      });
      expect(revision.diff).toMatchObject({
        itemCount: 0,
        unwrittenCount: 0,
        reportedIncomplete: true,
      });
      expect(await adminDb.planRevision.count({ where: { planId, changeKind: 'declined' } })).toBe(
        0,
      );
    },
  );

  it(
    'an empty close WITHOUT `walkIncomplete` is still discarded — MOTIR-4124 holds',
    T,
    async () => {
      const planId = await barePlan();

      const closed = await plansService.markPlanned(planId, fx.ctx);

      expect(closed.status).toBe('declined');
      expect((await planRow(planId)).decisionReason).toBe('discarded');
    },
  );

  it(
    '⚠️ the session records a resumable `stopped` failure with nothing owed yet, and the ' +
      'target stays held',
    T,
    async () => {
      const a = await attempt();

      await plansService.markPlanned(a.planId, fx.ctx, { walkIncomplete: true });

      expect((await planRow(a.planId)).status).toBe('stopped');
      const session = await sessionRow(a.sessionId);
      expect(session.failureReason).toBe('stopped');
      expect(session.failureResumable).toBe(true);
      expect(session.failedJobId).toBe(a.jobId);
      expect(session.failureStopPhase).toBeNull();
      expect(session.failureStopRef).toBeNull();
      expect(session.failureNotPlannedYet).toEqual([]);
      expect(
        await adminDb.planTargetLock.count({
          where: { OR: [{ sessionId: a.sessionId }, { planId: a.planId }] },
        }),
      ).toBeGreaterThan(0);
    },
  );

  it(
    'an empty walk that RETURNED with a question closes `stopped` with no failure',
    T,
    async () => {
      const a = await attempt();

      await plansService.markPlanned(a.planId, fx.ctx, {
        walkIncomplete: true,
        walkReturned: true,
      });

      expect((await planRow(a.planId)).status).toBe('stopped');
      expect((await sessionRow(a.sessionId)).failedAt).toBeNull();
    },
  );

  it('Resume from the rail continues the SAME empty plan as a stopped walk', T, async () => {
    const a = await attempt();
    await plansService.markPlanned(a.planId, fx.ctx, { walkIncomplete: true });

    submitJobMock.mockClear();
    const resumed = await planSessionResumeService.resume(me(), a.sessionId);

    expect(resumed.planId).toBe(a.planId);
    expect(submitJobMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(submitJobMock.mock.calls[0])).toContain(
      JSON.stringify({ planId: a.planId, fromJobId: a.jobId, stoppedWalk: true }),
    );
    const reopened = await planRow(a.planId);
    expect(reopened.status).toBe('generating');
    expect(reopened.sourceJobId).toBe(resumed.jobId);
  });

  it(
    '⚠️ plan.py’s `--resume`: the hold re-opens the empty `stopped` plan, the walk writes its ' +
      'recorded target, and the close lands `planned` with its gate',
    T,
    async () => {
      const actor = { source: 'mcp' as const, harness: 'Claude Code', model: null };
      const planId = await barePlan();
      await plansService.markPlanned(planId, fx.ctx, {
        walkIncomplete: true,
        summary: 'the settled requirement and its recorded target',
      });
      expect((await planRow(planId)).status).toBe('stopped');

      await plansService.acquireRevisionLease(planId, fx.ctx, actor);
      const reopened = await planRow(planId);
      expect(reopened.status).toBe('generating');
      expect(reopened.summary).toBe('the settled requirement and its recorded target');
      // The resumed walk lays and writes the recorded target, then closes.
      await walk(planId, ['The recorded target'], 1);
      const closed = await plansService.closeRevision(planId, fx.ctx, actor);

      expect(closed.status).toBe('planned');
      expect((await planRow(planId)).status).toBe('planned');
      expect(await awaitingGate(planId)).not.toBeNull();
    },
  );

  it(
    'a resumed empty walk that stops AGAIN before a proposal closes `stopped` once more',
    T,
    async () => {
      const actor = { source: 'mcp' as const, harness: 'Claude Code', model: null };
      const planId = await barePlan();
      await plansService.markPlanned(planId, fx.ctx, { walkIncomplete: true });

      await plansService.acquireRevisionLease(planId, fx.ctx, actor);
      const again = await plansService.closeRevision(planId, fx.ctx, actor, {
        walkIncomplete: true,
      });

      expect(again.status).toBe('stopped');
      expect(await gatesOf(planId)).toHaveLength(0);
    },
  );
});
