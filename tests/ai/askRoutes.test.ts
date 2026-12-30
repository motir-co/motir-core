import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import type { ProjectContext } from '@/lib/projects';
import {
  createTestWorkItem,
  makeWorkItemFixture,
  type WorkItemFixture,
} from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { addressOf, openTestSession } from '../helpers/planSession';

// The ASK seam, route-level (Story MOTIR-1343 · MOTIR-1819) — `POST /api/ai/ask`
// and `POST /api/ai/ask/settle`, against a REAL Postgres. Only `getSession` /
// `getActiveProject` (no cookies in the test env) and the motir-ai boundary are
// mocked; the service → repository → database chain runs for real.
//
// The contract is `docs/decisions/conversation-turn-intent.md` (MOTIR-1816). The
// two claims worth stating up front, because they are what the route exists to
// hold and what a later edit would most easily break:
//
//   * `/api/ai/ask` is the composer's ONE DOOR, not an ask-only endpoint. A turn
//     that turns out to be a plan change is RE-DISPATCHED to the SHIPPED submit,
//     which is untouched.
//   * The client never supplies an intent. An `intent` in the request body is
//     IGNORED — asserted directly, because "we just don't read it" is a property
//     that survives only as long as somebody is checking.

const session = { current: null as { user: { id: string; email: string; name: string } } | null };
const activeCtx = { current: null as ProjectContext | null };

vi.mock('@/lib/auth', () => ({ getSession: async () => session.current }));
vi.mock('@/lib/projects', () => ({ getActiveProject: async () => activeCtx.current }));
// The AI ceiling, passed through unless a case sets a refusal to return.
const rateLimited = { current: null as Response | null };
vi.mock('@/lib/rateLimit/aiGuard', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/rateLimit/aiGuard')>();
  return {
    ...real,
    enforceAiRateLimit: async (...args: Parameters<typeof real.enforceAiRateLimit>) =>
      rateLimited.current ?? real.enforceAiRateLimit(...args),
  };
});

const submitJobMock = vi.fn(async () => ({ jobId: 'job-ask-1' }));
const getJobMock = vi.fn();
vi.mock('@/lib/ai/motirAiClient', () => ({
  submitJob: (...args: unknown[]) => submitJobMock(...(args as [])),
  getJob: (...args: unknown[]) => getJobMock(...(args as [])),
  streamJob: vi.fn(),
  getConvention: vi.fn(),
  getCodeAudit: vi.fn(),
  refreshCodeAudit: vi.fn(),
  saveDesignChoice: vi.fn(),
  getPreplanState: vi.fn(),
  getOrgUsage: vi.fn(),
  getOrgSubscription: vi.fn(),
  createCheckoutSession: vi.fn(),
  createPortalSession: vi.fn(),
  setSeatQuantity: vi.fn(),
  parseSseFrame: vi.fn(),
}));

const { POST: ask } = await import('@/app/api/ai/ask/route');
const { POST: settle } = await import('@/app/api/ai/ask/settle/route');
const { MotirAiUnavailableError } = await import('@/lib/ai/errors');
const { TooManyPlanChangeTargetsError } = await import('@/lib/planChange/errors');
const { planChangeSessionsService } = await import('@/lib/services/planChangeSessionsService');

const BASE = 'http://localhost:3000';

function req(path: string, body: unknown, raw?: string): Request {
  return new Request(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw ?? JSON.stringify(body),
  });
}
const askReq = (body: unknown, raw?: string) => req('/api/ai/ask', body, raw);
const settleReq = (body: unknown, raw?: string) => req('/api/ai/ask/settle', body, raw);

/** A settled `ask_project` job that ANSWERED. */
function answered(answer: string, citations: string[] = []) {
  return { status: 'succeeded', result: { ask: { intent: 'ask', answer, citations } } };
}
/** A settled `ask_project` job that handed the turn back to the plan engine. */
const redirected = {
  status: 'succeeded',
  result: { ask: { intent: 'plan_change', answer: null, citations: [] } },
};

/**
 * Put the thread into the WAITING state the composer's answer bar keys off: a
 * submitted run whose planner turn asked something.
 *
 * It goes through the SHIPPED path rather than writing the row directly —
 * submit (which sets `lastJobId`, the guard `recordPlannerTurn` requires), then
 * file a planner utterance carrying a question — so the state under test is the
 * one the product actually produces.
 */
async function seedPendingQuestion(question: string): Promise<void> {
  submitJobMock.mockResolvedValue({ jobId: 'job-augment-q' });
  // The thread has to EXIST before a turn can be appended to it — the ask door
  // opens it itself, but this helper writes through the service directly.
  const thread = await openTestSession(activeCtx.current!);
  await planChangeSessionsService.appendTurn('add payments', activeCtx.current!, addressOf(thread));
  await planChangeSessionsService.submit(activeCtx.current!, addressOf(thread));
  getJobMock.mockResolvedValue({
    status: 'succeeded',
    result: { turn: { message: 'One thing first.', question } },
  });
  await planChangeSessionsService.recordPlannerTurn(
    'job-augment-q',
    activeCtx.current!,
    addressOf(thread),
  );
  submitJobMock.mockClear();
  submitJobMock.mockResolvedValue({ jobId: 'job-augment-answer' });
}

let fx: WorkItemFixture;

beforeEach(async () => {
  await truncateAuthTables();
  submitJobMock.mockClear();
  submitJobMock.mockResolvedValue({ jobId: 'job-ask-1' });
  getJobMock.mockReset();
  rateLimited.current = null;
  fx = await makeWorkItemFixture();
  session.current = { user: { id: fx.ownerId, email: 'owner@example.com', name: 'Owner' } };
  activeCtx.current = {
    userId: fx.ownerId,
    workspaceId: fx.workspaceId,
    projectId: fx.projectId,
    project: fx.project,
  };
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('POST /api/ai/ask — the gates and the body', () => {
  it('401s with no session', async () => {
    session.current = null;
    expect((await ask(askReq({ body: 'why?' }))).status).toBe(401);
  });

  it('404s with no active project', async () => {
    activeCtx.current = null;
    expect((await ask(askReq({ body: 'why?' }))).status).toBe(404);
  });

  // Story MOTIR-1215 · MOTIR-3653 — the 2FA hold, in `requireCompliantSession`
  // at the very top of the route. `/api/ai/ask` is the composer's ONE door and
  // it SUBMITS a job, so a member held at the enrolment screen reaching it from
  // a browser console would be spending the org's AI credits from behind a wall
  // every page refuses them at.
  //
  // Real rows and the real predicate — this file mocks only `getSession` /
  // `getActiveProject` and the motir-ai boundary, so the policy read runs
  // against the org this fixture actually created.
  it('403s a member their organization is holding — before any job is submitted', async () => {
    const workspace = await adminDb.workspace.findUniqueOrThrow({
      where: { id: fx.workspaceId },
    });
    await adminDb.organization.update({
      where: { id: workspace.organizationId },
      data: { requiresTwoFactor: true },
    });

    const res = await ask(askReq({ body: 'why?' }));

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ code: 'TWO_FACTOR_REQUIRED' });
    expect(submitJobMock).not.toHaveBeenCalled();
  });

  it('400s on invalid JSON, and on a body that names neither a turn nor text', async () => {
    expect((await ask(askReq(null, '{not json'))).status).toBe(400);
    expect((await ask(askReq({}))).status).toBe(400);
    expect((await ask(askReq({ body: 42 }))).status).toBe(400);
  });

  it('400s on an empty turn — the typed EMPTY_TURN error, not a 500', async () => {
    const res = await ask(askReq({ body: '   ' }));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ code: 'PLAN_CHANGE_EMPTY_TURN' });
  });

  it('404s when a re-run names a turn that is not on this thread', async () => {
    await openTestSession(activeCtx.current!);
    const res = await ask(askReq({ turnId: 'no-such-turn' }));
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({ code: 'PLAN_CHANGE_TURN_NOT_FOUND' });
  });

  it('502s when motir-ai is unreachable — and the turn SURVIVES on the thread', async () => {
    submitJobMock.mockRejectedValueOnce(new MotirAiUnavailableError('down'));
    const res = await ask(askReq({ body: 'which stories are blocked?' }));
    expect(res.status).toBe(502);

    // The failure posture (ADR §4): a failed submit is recoverable IN PLACE. The
    // person's words are on the thread, so a retry re-runs the same turn rather
    // than asking them to type it again.
    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.map((t) => t.body)).toEqual(['which stories are blocked?']);
    expect(thread.turns[0]!.jobId).toBeNull();
  });
});

describe('POST /api/ai/ask — the ONE door', () => {
  it('submits an ask_project job for the ACTIVE project, never one from the body', async () => {
    const res = await ask(
      askReq({ body: 'which stories are blocked?', projectId: 'someone-elses-project' }),
    );
    expect(res.status).toBe(200);

    expect(submitJobMock).toHaveBeenCalledTimes(1);
    const [kind, tenant, context] = submitJobMock.mock.calls[0] as unknown as [
      string,
      { projectId: string },
      { prompt: string },
    ];
    expect(kind).toBe('ask_project');
    expect(tenant.projectId).toBe(fx.projectId);
    expect(context.prompt).toBe('which stories are blocked?');
  });

  it('binds the turn to its job and records the intent it is RUNNING as', async () => {
    const res = await ask(askReq({ body: 'why is it blocked?' }));
    const dto = (await res.json()) as { jobId: string; turnId: string };
    expect(dto.jobId).toBe('job-ask-1');

    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.at(-1)).toMatchObject({
      id: dto.turnId,
      role: 'user',
      intent: 'ask',
      intentCorrected: false,
      jobId: 'job-ask-1',
    });
  });

  it('⭐ an ANSWER to a pending question skips the classifier and RESUMES planning', async () => {
    // The planner asked something and is blocked on it. A reply is usually a
    // fragment ("money in") that is neither a question nor a request — so
    // classifying it lands on `ask` by default, Motir answers it as a project
    // question, and the run never resumes. The affordance already settled the
    // disposition; there is nothing to classify.
    await seedPendingQuestion('in, or out?');

    const res = await ask(askReq({ body: 'money in', isAnswer: true }));
    const dto = (await res.json()) as { outcome?: string; jobId: string; planId: string };

    expect(dto.outcome).toBe('redirected');
    // NO ask job was opened — the plan-edit submit ran instead.
    expect(submitJobMock.mock.calls.map((c) => (c as unknown as [string])[0])).not.toContain(
      'ask_project',
    );

    const thread = await openTestSession(activeCtx.current!);
    const reply = thread.turns.filter((t) => t.role === 'user').at(-1)!;
    // The turn records what actually RAN, and keeps the affordance fact.
    expect(reply).toMatchObject({ body: 'money in', isAnswer: true, intent: 'plan_change' });
  });

  it('IGNORES `isAnswer` when the thread is waiting on nothing — the flag alone is not trusted', async () => {
    // Otherwise this would be a client-supplied intent wearing another name: set
    // the flag and you would pick the expensive job yourself. The server checks
    // the THREAD, which is the same derivation the rail uses to decide whether
    // to show the answer bar at all.
    const res = await ask(askReq({ body: 'split the billing epic', isAnswer: true }));
    const dto = (await res.json()) as { outcome?: string };

    expect(dto.outcome).toBeUndefined();
    expect((submitJobMock.mock.calls[0] as unknown as [string])[0]).toBe('ask_project');

    const thread = await openTestSession(activeCtx.current!);
    // The affordance fact is still recorded — the transcript keeps facts rather
    // than tidying away one that turned out not to route anything.
    expect(thread.turns.at(-1)).toMatchObject({ isAnswer: true, intent: 'ask' });
  });

  it('carries `isAnswer` through — it is an AFFORDANCE record, not an intent', async () => {
    // ADR §1's wire table is `body, targets?, isAnswer?`, unchanged from the
    // shipped shape. Dropping `isAnswer` at this door would silently cost the
    // rail its "Answered — planning resumed" marker on every reply to a planner
    // question — which is now every reply, since this is the only door.
    const res = await ask(askReq({ body: 'money in', isAnswer: true }));
    const dto = (await res.json()) as { turnId: string };

    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.at(-1)).toMatchObject({ id: dto.turnId, isAnswer: true, intent: 'ask' });
  });

  it('defaults `isAnswer` to false — it is opt-in, and never inferred from words', async () => {
    await ask(askReq({ body: 'why is it blocked?' }));

    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.at(-1)!.isAnswer).toBe(false);
  });

  it('IGNORES an intent supplied by the client — the mode has no back door', async () => {
    await ask(askReq({ body: 'split the billing epic', intent: 'plan_change' }));

    // The turn ran as an ask because the SERVER decided so; the job that was
    // submitted is the ask job, not a plan-edit one.
    expect((submitJobMock.mock.calls[0] as unknown as [string])[0]).toBe('ask_project');
    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.at(-1)!.intent).toBe('ask');
  });
});

describe('POST /api/ai/ask/settle — filing what the job produced', () => {
  it('persists the answer as an assistant turn with its citations', async () => {
    const cited = await createTestWorkItem(fx, { kind: 'story', title: 'Billing' });
    const asked = (await (await ask(askReq({ body: 'what is blocked?' }))).json()) as {
      jobId: string;
    };
    getJobMock.mockResolvedValue(answered('One story is blocked.', [cited.identifier]));

    const res = await settle(settleReq({ jobId: asked.jobId }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outcome: string };
    expect(body.outcome).toBe('answered');

    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.at(-1)).toMatchObject({
      role: 'assistant',
      body: 'One story is blocked.',
      citations: [cited.identifier],
      jobId: asked.jobId,
    });
  });

  it('is REPLAYABLE — a second settle of the same job appends nothing', async () => {
    const asked = (await (await ask(askReq({ body: 'what is blocked?' }))).json()) as {
      jobId: string;
    };
    getJobMock.mockResolvedValue(answered('One story is blocked.'));

    await settle(settleReq({ jobId: asked.jobId }));
    await settle(settleReq({ jobId: asked.jobId }));

    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.filter((t) => t.role === 'assistant')).toHaveLength(1);
  });

  it('files NOTHING when the job said nothing at all — core does not write the assistant’s words', async () => {
    const asked = (await (await ask(askReq({ body: 'what colour is the database?' }))).json()) as {
      jobId: string;
    };
    getJobMock.mockResolvedValue({
      status: 'succeeded',
      result: { ask: { intent: 'ask', answer: null, citations: [] } },
    });

    const body = (await (await settle(settleReq({ jobId: asked.jobId }))).json()) as {
      outcome: string;
    };
    expect(body.outcome).toBe('silent');
    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.filter((t) => t.role === 'assistant')).toHaveLength(0);
  });

  it('files an honest NO-ANSWER as an ordinary answer with no citations', async () => {
    const asked = (await (await ask(askReq({ body: 'what colour is the database?' }))).json()) as {
      jobId: string;
    };
    // The grounding discipline makes the handler SAY it could not answer; that
    // prose is the answer, and it lands with zero citations.
    getJobMock.mockResolvedValue(answered('The plan and the code graph do not answer that.'));

    await settle(settleReq({ jobId: asked.jobId }));
    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.at(-1)).toMatchObject({
      role: 'assistant',
      citations: [],
    });
  });

  it('yields `silent` for a job this thread never submitted — a stale replay is not an error', async () => {
    await openTestSession(activeCtx.current!);
    const body = (await (await settle(settleReq({ jobId: 'job-from-another-life' }))).json()) as {
      outcome: string;
    };
    expect(body.outcome).toBe('silent');
    expect(getJobMock).not.toHaveBeenCalled();
  });

  it('400s on invalid JSON and on a missing jobId', async () => {
    expect((await settle(settleReq(null, '{not json'))).status).toBe(400);
    expect((await settle(settleReq({}))).status).toBe(400);
  });
});

describe('the REDIRECT — a turn the handler hands back', () => {
  it('moves the turn to plan_change and dispatches the SHIPPED plan-change submit', async () => {
    const asked = (await (await ask(askReq({ body: 'split the billing epic' }))).json()) as {
      jobId: string;
      turnId: string;
    };
    getJobMock.mockResolvedValue(redirected);
    submitJobMock.mockResolvedValue({ jobId: 'job-augment-9' });

    const body = (await (await settle(settleReq({ jobId: asked.jobId }))).json()) as {
      outcome: string;
      jobId: string;
      planId: string;
    };

    expect(body.outcome).toBe('redirected');
    // The SECOND submit is the shipped plan-edit kind — the plan-change path is
    // called, not re-implemented.
    const kinds = submitJobMock.mock.calls.map((c) => (c as unknown as [string])[0]);
    expect(kinds).toEqual(['ask_project', 'plan']);
    expect(body.jobId).toBe('job-augment-9');
    expect(body.planId).toBeTruthy();

    const thread = await openTestSession(activeCtx.current!);
    const userTurn = thread.turns.find((t) => t.id === asked.turnId)!;
    // The disposition moved. Nothing was CORRECTED — nobody was ever shown a
    // wrong answer — and the two are different facts.
    expect(userTurn.intent).toBe('plan_change');
    expect(userTurn.intentCorrected).toBe(false);
  });

  it('does not dispatch a SECOND plan-edit job when the redirect is settled twice', async () => {
    const asked = (await (await ask(askReq({ body: 'split the billing epic' }))).json()) as {
      jobId: string;
    };
    getJobMock.mockResolvedValue(redirected);
    submitJobMock.mockResolvedValue({ jobId: 'job-augment-9' });

    await settle(settleReq({ jobId: asked.jobId }));
    const second = (await (await settle(settleReq({ jobId: asked.jobId }))).json()) as {
      outcome: string;
    };

    expect(second.outcome).toBe('silent');
    const kinds = submitJobMock.mock.calls.map((c) => (c as unknown as [string])[0]);
    expect(kinds).toEqual(['ask_project', 'plan']);
  });
});

describe('the CORRECTION — re-running one turn the other way', () => {
  it('⭐ REFUSES to flip an answered turn into a plan change — the planner decides that (422, nothing written)', async () => {
    // MOTIR-7924 (`conversation-turn-intent.md` AMENDMENT 3): whether a turn
    // becomes a planning run is the planner's call, never a person's button.
    const asked = (await (await ask(askReq({ body: 'split the billing epic' }))).json()) as {
      turnId: string;
    };
    submitJobMock.mockClear();

    const res = await ask(askReq({ turnId: asked.turnId, flip: true }));
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe('PLAN_CHANGE_FLIP_NOT_OFFERED');

    // No job was submitted, and the turn still reads as what it ran as.
    expect(submitJobMock).not.toHaveBeenCalled();
    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.filter((t) => t.role === 'user')).toHaveLength(1);
    expect(thread.turns.find((t) => t.id === asked.turnId)).toMatchObject({
      intent: 'ask',
      intentCorrected: false,
    });
  });

  it('flips a plan-change turn back to ask, re-running the SAME text', async () => {
    const asked = (await (await ask(askReq({ body: 'why is this blocked?' }))).json()) as {
      jobId: string;
      turnId: string;
    };
    getJobMock.mockResolvedValue(redirected);
    submitJobMock.mockResolvedValue({ jobId: 'job-augment-9' });
    await settle(settleReq({ jobId: asked.jobId }));

    submitJobMock.mockClear();
    submitJobMock.mockResolvedValue({ jobId: 'job-ask-2' });
    await ask(askReq({ turnId: asked.turnId, flip: true }));

    const [kind, , context] = submitJobMock.mock.calls[0] as unknown as [
      string,
      unknown,
      { prompt: string },
    ];
    expect(kind).toBe('ask_project');
    expect(context.prompt).toBe('why is this blocked?');

    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.find((t) => t.id === asked.turnId)).toMatchObject({
      intent: 'ask',
      intentCorrected: true,
      jobId: 'job-ask-2',
    });
  });

  it('404s when the named turn is not a USER turn — an answer cannot be re-run', async () => {
    const asked = (await (await ask(askReq({ body: 'what is blocked?' }))).json()) as {
      jobId: string;
    };
    getJobMock.mockResolvedValue(answered('Nothing is blocked.'));
    await settle(settleReq({ jobId: asked.jobId }));
    const thread = await openTestSession(activeCtx.current!);
    const assistantTurn = thread.turns.find((t) => t.role === 'assistant')!;

    const res = await ask(askReq({ turnId: assistantTurn.id }));
    expect(res.status).toBe(404);
  });

  it('re-runs a turn that carries NO intent as an ask — the shipped path left it null', async () => {
    // A turn appended through the shipped plan-change door has a null intent
    // (nothing classified it). Re-running it through the ask door must not read
    // that absence as anything but "not yet decided", and the default is `ask`.
    // The first turn STARTS the conversation (MOTIR-6023), through the same
    // shipped door, so it too carries no intent.
    const { POST: startSession } = await import('@/app/api/ai/plan-change/session/route');
    await startSession(req('/api/ai/plan-change/session', { body: 'legacy turn' }));
    const before = await openTestSession(activeCtx.current!);
    const legacy = before.turns.at(-1)!;
    expect(legacy.intent).toBeNull();

    submitJobMock.mockResolvedValue({ jobId: 'job-ask-3' });
    const res = await ask(askReq({ turnId: legacy.id }));
    expect(res.status).toBe(200);
    expect((submitJobMock.mock.calls.at(-1) as unknown as [string])[0]).toBe('ask_project');

    const after = await openTestSession(activeCtx.current!);
    expect(after.turns.find((t) => t.id === legacy.id)).toMatchObject({
      intent: 'ask',
      intentCorrected: false,
    });
  });

  it('a RETRY (no flip) re-runs the same turn under the same intent, uncorrected', async () => {
    submitJobMock.mockRejectedValueOnce(new MotirAiUnavailableError('down'));
    await ask(askReq({ body: 'which stories are blocked?' }));

    const thread = await openTestSession(activeCtx.current!);
    const turnId = thread.turns[0]!.id;
    submitJobMock.mockResolvedValue({ jobId: 'job-ask-2' });

    const res = await ask(askReq({ turnId }));
    expect(res.status).toBe(200);

    const after = await openTestSession(activeCtx.current!);
    expect(after.turns.filter((t) => t.role === 'user')).toHaveLength(1);
    expect(after.turns[0]).toMatchObject({
      intent: 'ask',
      intentCorrected: false,
      jobId: 'job-ask-2',
    });
  });

  it('a RETRY of a turn the PLANNER read as a plan change re-runs the plan-change submit', async () => {
    // The one way left for a re-run to start a planning run (AMENDMENT 3): the
    // intent it repeats is the planner's own reading, never a person's flip.
    const asked = (await (await ask(askReq({ body: 'split the billing epic' }))).json()) as {
      jobId: string;
      turnId: string;
    };
    getJobMock.mockResolvedValue(redirected);
    submitJobMock.mockResolvedValue({ jobId: 'job-augment-9' });
    await settle(settleReq({ jobId: asked.jobId }));

    submitJobMock.mockClear();
    submitJobMock.mockResolvedValue({ jobId: 'job-augment-10' });
    const body = (await (await ask(askReq({ turnId: asked.turnId }))).json()) as {
      outcome: string;
    };
    expect(body.outcome).toBe('redirected');
    expect((submitJobMock.mock.calls[0] as unknown as [string])[0]).toBe('plan');

    const thread = await openTestSession(activeCtx.current!);
    expect(thread.turns.filter((t) => t.role === 'user')).toHaveLength(1);
    expect(thread.turns.find((t) => t.id === asked.turnId)).toMatchObject({
      intent: 'plan_change',
      intentCorrected: false,
    });
  });
});

describe('an ask WRITES NO WORK ITEM', () => {
  it('leaves the project’s items untouched across submit, settle and correction', async () => {
    const before = await adminDb.workItem.count({ where: { projectId: fx.projectId } });

    const asked = (await (await ask(askReq({ body: 'what is blocked?' }))).json()) as {
      jobId: string;
      turnId: string;
    };
    getJobMock.mockResolvedValue(answered('Nothing is blocked.'));
    await settle(settleReq({ jobId: asked.jobId }));
    await ask(askReq({ turnId: asked.turnId }));

    const after = await adminDb.workItem.count({ where: { projectId: fx.projectId } });
    expect(after).toBe(before);
  });
});

describe('the shipped plan-change path is untouched', () => {
  it('its submit still opens a PLANNING job over the accumulated turns', async () => {
    const { POST: startSession } = await import('@/app/api/ai/plan-change/session/route');
    const { POST: submitRoute } = await import('@/app/api/ai/plan-change/session/submit/route');

    const started = (await (
      await startSession(req('/api/ai/plan-change/session', { body: 'add payments' }))
    ).json()) as { id: string };
    submitJobMock.mockResolvedValue({ jobId: 'job-augment-1' });
    const res = await submitRoute(
      req('/api/ai/plan-change/session/submit', { sessionId: started.id }),
    );
    expect(res.status).toBe(200);

    // ONE planning kind since MOTIR-4304 — the shipped plan-change path is
    // untouched in every other respect, which is what this describe asserts.
    expect((submitJobMock.mock.calls.at(-1) as unknown as [string])[0]).toBe('plan');
    const thread = await openTestSession(activeCtx.current!);
    // Its turns carry no intent — the shipped path decides none, and nothing
    // back-filled one onto them.
    expect(thread.turns.filter((t) => t.role === 'user').every((t) => t.intent === null)).toBe(
      true,
    );
  });
});

// MOTIR-6023 / MOTIR-6026 — the ask door addresses the conversation it is GIVEN.
describe('POST /api/ai/ask — the cards a turn is for (MOTIR-13780)', () => {
  it('lands the turn on a conversation about those cards, and asks for an offer to confirm', async () => {
    const a = await createTestWorkItem(fx, { kind: 'story', title: 'Exports' });
    const b = await createTestWorkItem(fx, { kind: 'task', title: 'CSV' });
    const res = await ask(
      askReq({ body: 'What does this block?', targetKeys: [a.identifier, ' ', b.identifier] }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: { targetKeys: string[] } };
    expect([...body.session.targetKeys].sort()).toEqual([a.identifier, b.identifier].sort());
    expect(submitJobMock).toHaveBeenCalledTimes(1);
    expect((submitJobMock.mock.calls[0] as unknown[])[0]).toBe('ask_project');
    expect(JSON.stringify(submitJobMock.mock.calls[0])).toContain('"confirmPlanOffer":true');
  });

  it.each([['ACME-1'], [[1]], [{ key: 'ACME-1' }]])('400s on %j', async (targetKeys) => {
    const res = await ask(askReq({ body: 'Why?', targetKeys }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('BAD_REQUEST');
    expect(submitJobMock).not.toHaveBeenCalled();
  });

  it('400s on more cards than a conversation may be about', async () => {
    const targetKeys = Array.from({ length: 200 }, (_, i) => `ACME-${i + 1}`);
    const res = await ask(askReq({ body: 'Why?', targetKeys }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe(
      new TooManyPlanChangeTargetsError(200, 1).code,
    );
    expect(await adminDb.planChangeSession.count()).toBe(0);
  });

  it('404s on a card the caller cannot read, writing nothing', async () => {
    const res = await ask(askReq({ body: 'Why?', targetKeys: ['NOPE-404'] }));
    expect(res.status).toBe(404);
    expect(await adminDb.planChangeSession.count()).toBe(0);
    expect(submitJobMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/ai/ask — a NAMED session', () => {
  it('lands a new turn on the session the body names, not a newer one', async () => {
    const older = await openTestSession(activeCtx.current!);
    await adminDb.planChangeSession.update({
      where: { id: older.id },
      data: { lastActivityAt: new Date(Date.now() - 3 * 60 * 60 * 1000) },
    });

    const res = await ask(askReq({ body: 'what is blocked?', sessionId: older.id }));

    expect(res.status).toBe(200);
    const turns = await adminDb.planChangeTurn.findMany({ where: { sessionId: older.id } });
    expect(turns.map((t) => t.body)).toContain('what is blocked?');
  });

  it('re-runs a turn on the session the body names', async () => {
    const res1 = await ask(askReq({ body: 'why is billing late?' }));
    const { session: held } = (await res1.json()) as { session: { id: string } };
    const turn = await adminDb.planChangeTurn.findFirstOrThrow({
      where: { sessionId: held.id, role: 'user' },
    });

    const res = await ask(askReq({ turnId: turn.id, sessionId: held.id }));

    expect(res.status).toBe(200);
    expect(
      await adminDb.planChangeTurn.count({ where: { sessionId: held.id, role: 'user' } }),
    ).toBe(1);
  });

  it('a settle with no conversation to continue is 404, not a new session', async () => {
    const res = await settle(settleReq({ jobId: 'job-nowhere' }));
    expect(res.status).toBe(404);
    expect(await adminDb.planChangeSession.count()).toBe(0);
  });

  it('the AI ceiling refuses before any turn is written', async () => {
    rateLimited.current = new Response(JSON.stringify({ code: 'RATE_LIMITED' }), { status: 429 });
    expect((await ask(askReq({ body: 'why?' }))).status).toBe(429);
    expect(await adminDb.planChangeTurn.count()).toBe(0);
  });
});
