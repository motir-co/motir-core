import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { PlanNotGeneratingError } from '@/lib/plans/errors';
import { planChangeSessionsService } from '@/lib/services/planChangeSessionsService';
import { planDecisionService } from '@/lib/services/planDecisionService';
import { plansService } from '@/lib/services/plansService';
import { makeWorkItemFixture, type WorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';

// A PERSON WHO ENDS A PLAN BEING WRITTEN STOPS ITS JOB (Bug MOTIR-8411), against a REAL
// Postgres and through the real services. Only `fetch` is stubbed: motir-ai's
// `DELETE /v1/jobs/:id` is the HTTP boundary, so the real client's request is asserted.

const T = { timeout: 30_000 };
const fetchMock = vi.fn();

let fx: WorkItemFixture;

beforeEach(async () => {
  await truncateAuthTables();
  fx = await makeWorkItemFixture();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => Response.json({ jobId: 'job_1', status: 'canceled' }));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('MOTIR_AI_URL', 'http://motir-ai.test');
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'test-service-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const planRow = (id: string) => adminDb.plan.findUniqueOrThrow({ where: { id } });
const cancels = () =>
  fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE')
    .map(([url]) => String(url));
const decline = (planId: string) =>
  planDecisionService.decline({ planId, stamp: null, source: 'api' }, fx.ctx);
const card = (title: string) => ({
  op: 'add' as const,
  proposedFields: { title, kind: 'story' as const },
});

async function writing(sourceJobId: string | null): Promise<string> {
  const plan = await plansService.createPlan(
    fx.projectId,
    { title: 'Being written', ...(sourceJobId ? { sourceJobId } : {}) },
    fx.ctx,
  );
  await plansService.addProposals(plan.id, [card('Proposed')], fx.ctx);
  return plan.id;
}

describe('declining a plan that is still being written', () => {
  it('cancels the job writing it, scoped to the plan’s project', T, async () => {
    const planId = await writing('job_1');
    expect((await decline(planId)).status).toBe('declined');
    expect(cancels()).toHaveLength(1);
    const url = new URL(cancels()[0]!);
    expect(url.pathname).toBe('/v1/jobs/job_1');
    expect([...url.searchParams.values()]).toEqual([fx.projectId]);
  });

  it('keeps the decline when motir-ai cannot be reached, and logs why', T, async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error('connection refused'));
    const planId = await writing('job_1');
    expect((await decline(planId)).status).toBe('declined');
    expect(await planRow(planId)).toMatchObject({
      status: 'declined',
      decisionReason: 'discarded',
      decidedById: fx.ctx.userId,
    });
    const said = warn.mock.calls.map(([m]) => String(m)).filter((m) => m.includes(planId));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('job_1 could not be canceled in motir-ai');
  });

  it('asks motir-ai nothing for a plan no hosted job writes', T, async () => {
    expect((await decline(await writing(null))).status).toBe('declined');
    expect(cancels()).toEqual([]);
  });

  it('asks nothing for a plan whose walk already stopped', T, async () => {
    const planId = await writing('job_1');
    await plansService.markPlanned(planId, fx.ctx, { walkIncomplete: true });
    expect((await planRow(planId)).status).toBe('stopped');
    expect((await decline(planId)).status).toBe('declined');
    expect(cancels()).toEqual([]);
  });

  it('refuses the producer’s next write in words that say what to do', T, async () => {
    const planId = await writing('job_1');
    await decline(planId);
    const refused = await plansService
      .addProposals(planId, [card('Late')], fx.ctx)
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PlanNotGeneratingError);
    expect((refused as Error).message).toContain('is declined');
    expect((refused as Error).message).toContain('Stop this planning run');
  });
});

describe('the refusal of an ordinary append, by status', () => {
  it('an approved plan reads as decided, a stale one keeps the general wording', () => {
    expect(new PlanNotGeneratingError('p', 'approved').message).toContain('goes in a new plan');
    expect(new PlanNotGeneratingError('p', 'stale').message).toContain('takes a revision');
    expect(new PlanNotGeneratingError('p', 'planned').message).toContain('`revision: true`');
  });
});

describe('Plan something new over a plan that is still being written', () => {
  const me = () => ({
    userId: fx.ownerId,
    workspaceId: fx.workspaceId,
    projectId: fx.projectId,
    project: fx.project,
  });

  async function conversation(): Promise<string> {
    const session = await adminDb.planChangeSession.create({
      data: {
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        createdById: fx.ownerId,
        scopeKey: 'project',
        targetKeys: [],
        lastJobId: 'job_1',
      },
    });
    return session.id;
  }

  it('cancels the job of the plan the restart discards', T, async () => {
    const sessionId = await conversation();
    const planId = await writing('job_1');
    await adminDb.plan.update({ where: { id: planId }, data: { sessionId } });
    const out = await planChangeSessionsService.restart(me(), { sessionId });
    expect(out.endedSessionId).toBe(sessionId);
    expect((await planRow(planId)).status).toBe('declined');
    expect(cancels().map((u) => new URL(u).pathname)).toEqual(['/v1/jobs/job_1']);
  });

  it('cancels nothing when the conversation holds no plan', T, async () => {
    const sessionId = await conversation();
    const out = await planChangeSessionsService.restart(me(), { sessionId });
    expect(out.outcome).toBe('restarted');
    expect(cancels()).toEqual([]);
  });
});
