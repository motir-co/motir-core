import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import type { ProjectContext } from '@/lib/projects';
import type { PlanChangeTurnDto } from '@/lib/dto/planChange';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// TYPED IN THE BOX A CARD'S PLAN BUTTON OPENS (Bug MOTIR-13780), on REAL Postgres: the
// turn names the cards its conversation is for, a question is answered, a change waits as
// an offer for that card, and only its Confirm plans. Mocked: only the motir-ai boundary.

const submitJobMock = vi.fn();
const jobs = new Map<string, unknown>();
vi.mock('@/lib/ai/motirAiClient', () => ({
  submitJob: (...args: unknown[]) => submitJobMock(...args),
  getJob: async (jobId: string) =>
    jobs.get(jobId) ?? { jobId, status: 'running', result: null, error: null },
  streamJob: vi.fn(),
}));

const { aiAskService } = await import('@/lib/services/aiAskService');
const { planOfferStartService } = await import('@/lib/services/planOfferStartService');
const { contextualPlanningService } = await import('@/lib/services/contextualPlanningService');
const { workItemsService } = await import('@/lib/services/workItemsService');
const T = { timeout: 120_000 };

let fx: WorkItemFixture;
let jobSeq = 0;

beforeEach(async () => {
  await truncateAuthTables();
  jobs.clear();
  jobSeq = 0;
  submitJobMock.mockReset();
  submitJobMock.mockImplementation(async () => ({ jobId: `job-${++jobSeq}` }));
  vi.stubEnv('MOTIR_AI_URL', 'http://motir-ai.test');
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'token');
  fx = await makeWorkItemFixture();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

function ctxOf(userId: string): ProjectContext {
  return { userId, workspaceId: fx.workspaceId, projectId: fx.projectId, project: fx.project };
}
const owner = () => ctxOf(fx.ownerId);

async function task(title = 'CSV export') {
  return workItemsService.createWorkItem({ projectId: fx.projectId, kind: 'task', title }, fx.ctx);
}

const REQUEST = 'Plan the CSV export through the API only.';

/** Type `body` in the box a card's Plan button opened, and settle its job with `ask`. */
async function typed(
  keys: string[],
  body: string,
  ask: Record<string, unknown>,
  sessionId?: string,
) {
  const submitted = await aiAskService.submitTurn(body, owner(), {
    targetKeys: keys,
    ...(sessionId ? { sessionId } : {}),
  });
  if (!('jobId' in submitted) || !submitted.jobId) throw new Error('not an ask');
  const jobId = submitted.jobId;
  jobs.set(jobId, { jobId, status: 'succeeded', result: { ask }, error: null });
  const settled = await aiAskService.settle(jobId, owner(), { sessionId: submitted.session.id });
  return { jobId, sessionId: submitted.session.id, settled };
}

const answerWith = (extra: Record<string, unknown> = {}) => ({
  intent: 'ask',
  answer: 'Here is how the export works.',
  citations: [],
  ...extra,
});
const planOffer = (targetKey?: string, extra: Record<string, unknown> = {}) => ({
  kind: 'plan',
  requestText: REQUEST,
  ...(targetKey ? { targetKey } : {}),
  immediate: false,
  ...extra,
});

function lastAnswer(turns: readonly PlanChangeTurnDto[]): PlanChangeTurnDto {
  return turns.filter((t) => t.role === 'assistant').at(-1)!;
}

async function plansOf(sessionId: string) {
  return adminDb.plan.findMany({ where: { sessionId } });
}

async function turnsOf(sessionId: string) {
  return adminDb.planChangeTurn.findMany({ where: { sessionId }, orderBy: { seq: 'asc' } });
}

/** How many plan-edit jobs were submitted (every submit that is not an ask). */
function planSubmits(): number {
  return submitJobMock.mock.calls.filter((c) => c[0] !== 'ask_project').length;
}

/** The context bag of the last `ask_project` submit. */
function lastAskContext(): Record<string, unknown> {
  const call = submitJobMock.mock.calls.filter((c) => c[0] === 'ask_project').at(-1)!;
  const bag = call.find(
    (arg: unknown) => typeof arg === 'object' && arg !== null && 'grillMe' in arg,
  );
  return bag as Record<string, unknown>;
}

async function locksOf(sessionId: string) {
  return adminDb.planTargetLock.count({ where: { sessionId } });
}

describe('a typed question', () => {
  it('is answered on a conversation about the card, and nothing is planned', T, async () => {
    const card = await task();
    const before = (await adminDb.workItem.findUniqueOrThrow({ where: { id: card.id } })).status;
    const { sessionId, settled } = await typed([card.identifier], 'What is this?', answerWith());

    expect(settled.outcome).toBe('answered');
    expect(settled.session.targetKeys).toEqual([card.identifier]);
    expect(settled.session.turns.map((t) => [t.role, t.intent])).toEqual([
      ['user', 'ask'],
      ['assistant', null],
    ]);
    expect(lastAskContext()['confirmPlanOffer']).toBe(true);
    expect(planSubmits()).toBe(0);
    expect(await plansOf(sessionId)).toHaveLength(0);
    // The card is left as it stands: not taken, not moved.
    expect(await locksOf(sessionId)).toBe(0);
    const after = await adminDb.workItem.findUniqueOrThrow({ where: { id: card.id } });
    expect(after.status).toBe(before);
  });

  it('the next message resumes the card’s conversation', T, async () => {
    const card = await task();
    const first = await typed([card.identifier], 'What is this?', answerWith());
    const second = await typed([card.identifier], 'And why?', answerWith());
    expect(second.sessionId).toBe(first.sessionId);
    expect(lastAskContext()['confirmPlanOffer']).toBe(true);
    const third = await typed([card.identifier], 'Really?', answerWith(), first.sessionId);
    expect(third.sessionId).toBe(first.sessionId);
  });

  it('does not land on the project conversation the client still holds', T, async () => {
    const card = await task();
    const project = await aiAskService.submitTurn('What is blocked?', owner(), {});
    expect(lastAskContext()['confirmPlanOffer']).toBeUndefined();
    const held = project.session.id;
    const { sessionId } = await typed([card.identifier], 'What is this?', answerWith(), held);
    expect(sessionId).not.toBe(held);
    expect(await turnsOf(held)).toHaveLength(1);
  });

  it(
    'a submit that fails still leaves the turn a question, and a re-run asks again',
    T,
    async () => {
      const card = await task();
      submitJobMock.mockRejectedValueOnce(new Error('motir-ai is down'));
      await expect(
        aiAskService.submitTurn('What is this?', owner(), { targetKeys: [card.identifier] }),
      ).rejects.toThrow('motir-ai is down');
      const row = await adminDb.planChangeTurn.findFirstOrThrow({ where: { role: 'user' } });
      expect(row.intent).toBe('ask');
      expect(row.anchorKey).toBe(card.identifier);

      const again = await aiAskService.resubmit(row.id, owner(), { sessionId: row.sessionId });
      expect('jobId' in again && again.jobId).toBeTruthy();
      expect(lastAskContext()['confirmPlanOffer']).toBe(true);
      expect(planSubmits()).toBe(0);
      expect(await turnsOf(row.sessionId)).toHaveLength(1);
    },
  );

  it('refuses a card the caller cannot find, writing nothing', T, async () => {
    await expect(
      aiAskService.submitTurn('Why?', owner(), { targetKeys: ['PROD-9999'] }),
    ).rejects.toThrow();
    expect(await adminDb.planChangeSession.count()).toBe(0);
  });
});

describe('a typed change', () => {
  it('waits as an offer for the card, and only Confirm plans it, once', T, async () => {
    const card = await task();
    // Even a planner that marks it `immediate` and names no card starts nothing.
    const { sessionId, settled } = await typed(
      [card.identifier],
      'Keep it to the API, no UI.',
      answerWith({ offer: planOffer(undefined, { immediate: true }) }),
    );
    const offer = lastAnswer(settled.session.turns);
    expect(settled.outcome).toBe('answered');
    expect(offer.offer?.state).toBe('undecided');
    expect(offer.offer?.kind === 'plan' && offer.offer.targetKey).toBe(card.identifier);
    expect(planSubmits()).toBe(0);
    expect(await plansOf(sessionId)).toHaveLength(0);

    const started = await planOfferStartService.confirmPlanOffer(owner(), {
      conversationId: sessionId,
      offerTurnId: offer.id,
    });
    expect(planSubmits()).toBe(1);
    expect(started.sessionId).toBe(sessionId);
    expect(await plansOf(sessionId)).toHaveLength(1);
    const asked = (await turnsOf(sessionId)).filter((t) => t.role === 'user');
    expect(asked.map((t) => t.body)).toEqual(['Keep it to the API, no UI.', REQUEST]);
    // Planning takes the card; asking had not.
    expect(await locksOf(sessionId)).toBe(1);
  });

  it('left unconfirmed, the card can still be started from the same conversation', T, async () => {
    const card = await task();
    const { sessionId } = await typed(
      [card.identifier],
      'Keep it to the API, no UI.',
      answerWith({ offer: planOffer(card.identifier) }),
    );
    const started = await contextualPlanningService.planFromWorkItem(
      { anchorId: card.id, prompt: `Plan ${card.identifier}`, sessionId },
      owner(),
    );
    expect(started.session.id).toBe(sessionId);
    expect(planSubmits()).toBe(1);
    expect(await plansOf(sessionId)).toHaveLength(1);
  });
});

describe('"plan this now" in the project conversation', () => {
  it('still starts at once', T, async () => {
    const card = await task();
    const submitted = await aiAskService.submitTurn(`plan ${card.identifier} now`, owner(), {});
    if (!('jobId' in submitted) || !submitted.jobId) throw new Error('not an ask');
    jobs.set(submitted.jobId, {
      status: 'succeeded',
      result: { ask: answerWith({ offer: planOffer(card.identifier, { immediate: true }) }) },
    });
    await aiAskService.settle(submitted.jobId, owner(), { sessionId: submitted.session.id });
    expect(planSubmits()).toBe(1);
  });
});
