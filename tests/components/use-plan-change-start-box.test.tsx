// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { PlanChangeSessionDto } from '@/lib/dto/planChange';

// TYPED IN THE BOX A CARD'S PLAN BUTTON OPENED (Bug MOTIR-13780). `door: 'ask'` takes the
// ask door carrying the cards the conversation is for, and never the contextual planning
// submit; `door: 'start'` (the box's bare Start) plans at once. With no door, a thread
// about a card that has only asked keeps asking. Only the HTTP clients are mocked.

const {
  openSession,
  resumeContextual,
  submitContextualPlan,
  submitAsk,
  rerunAsk,
  settleAsk,
  streamAsk,
  streamContextual,
  streamAugment,
  fetchReview,
  getSession,
} = vi.hoisted(() => ({
  openSession: vi.fn(),
  resumeContextual: vi.fn(),
  submitContextualPlan: vi.fn(),
  submitAsk: vi.fn(),
  rerunAsk: vi.fn(),
  settleAsk: vi.fn(),
  streamAsk: vi.fn(),
  streamContextual: vi.fn(),
  streamAugment: vi.fn(),
  fetchReview: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock('@/lib/planning/planChangeClient', () => ({
  findResumableSession: async (...a: unknown[]) => ({
    session: await (openSession as (...args: unknown[]) => unknown)(...a),
    earlier: null,
  }),
  resumeContextualSession: (...a: unknown[]) => resumeContextual(...a),
  getPlanChangeSession: (...a: unknown[]) => getSession(...a),
  recordPlannerTurn: vi.fn(async () => SESSION),
  submitContextualPlan: (...a: unknown[]) => submitContextualPlan(...a),
  resubmitContextualPlan: vi.fn(),
  submitPlanChange: vi.fn(),
  submitAskTurn: (...a: unknown[]) => submitAsk(...a),
  rerunAskTurn: (...a: unknown[]) => rerunAsk(...a),
  settleAskJob: (...a: unknown[]) => settleAsk(...a),
}));

vi.mock('@/lib/planning/planEditsClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/planning/planEditsClient')>();
  return {
    ...actual,
    streamAskJob: (...a: unknown[]) => streamAsk(...a),
    streamAugmentJob: (...a: unknown[]) => streamAugment(...a),
    streamContextualPlanJob: (...a: unknown[]) => streamContextual(...a),
  };
});

vi.mock('@/lib/planning/planReviewClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/planning/planReviewClient')>();
  return {
    ...actual,
    fetchPlanReview: (...a: unknown[]) => fetchReview(...a),
  };
});

import { usePlanChangeConversation } from '@/lib/hooks/usePlanChangeConversation';
import { planReview, planReviewItem } from '../helpers/planReview';

const SESSION = {
  id: 's1',
  projectId: 'p1',
  turnCount: 1,
  targetKeys: ['MOTIR-1'],
  lastJobId: null,
  lastSubmittedAt: null,
  lastActivityAt: '2026-01-01T00:00:00.000Z',
  origin: 'conversation',
  createdAt: '2026-08-20T09:00:00.000Z',
  updatedAt: '2026-08-20T10:00:00.000Z',
  turns: [],
  workItemRefs: {},
} as unknown as PlanChangeSessionDto;

const userTurn = (body: string, intent: 'ask' | null, seq = 0) => ({
  id: `t${seq}`,
  seq,
  role: 'user',
  body,
  jobId: null,
  question: null,
  isAnswer: false,
  intent,
  intentCorrected: false,
  citations: [],
  authorId: 'u1',
  createdAt: '2026-08-20T10:00:00.000Z',
});
const threadOf = (...turns: unknown[]) =>
  ({ ...SESSION, turnCount: turns.length, turns }) as unknown as PlanChangeSessionDto;

const REVIEW = planReview([
  planReviewItem({ planItemId: 'pi_1', nodeId: 'pi_1', kind: 'task', title: 'CSV writer' }),
]);

const TARGETS = [
  { id: 'wi-1', identifier: 'MOTIR-1', title: 'A card', kind: 'story' },
  { id: 'wi-2', identifier: 'MOTIR-2', title: 'Another', kind: 'task' },
] as unknown as Parameters<ReturnType<typeof usePlanChangeConversation>['send']>[1] & object[];

beforeEach(() => {
  openSession.mockResolvedValue(null);
  resumeContextual.mockResolvedValue({ session: null });
  submitContextualPlan.mockResolvedValue({ jobId: 'job-1', planId: 'plan-1', session: SESSION });
  streamContextual.mockResolvedValue(undefined);
  streamAugment.mockResolvedValue(undefined);
  streamAsk.mockResolvedValue(undefined);
  fetchReview.mockResolvedValue(null);
  submitAsk.mockResolvedValue({ jobId: 'ask-1', turnId: 't1', session: SESSION });
  settleAsk.mockResolvedValue({ outcome: 'answered', session: SESSION });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function mount(held: PlanChangeSessionDto | null = null) {
  resumeContextual.mockResolvedValue({ session: held });
  const hook = renderHook(() => usePlanChangeConversation({ anchorId: 'wi-1' }));
  await waitFor(() => expect(hook.result.current.state.phase).not.toBe('loading'));
  const send = (text: string, opts?: Parameters<typeof hook.result.current.send>[2]) =>
    act(async () => {
      await hook.result.current.send(text, TARGETS, opts);
    });
  return { ...hook, send };
}

describe('the box a card’s Plan button opened', () => {
  it('typed text is asked about the card and plans nothing', async () => {
    const { result, send } = await mount();
    await send('What does this block?', { door: 'ask', grillMe: true });

    expect(submitContextualPlan).not.toHaveBeenCalled();
    expect(submitAsk).toHaveBeenCalledTimes(1);
    const args = submitAsk.mock.calls[0]!;
    expect(args[0]).toBe('What does this block?');
    expect(args[2]).toBe(false);
    // No conversation yet, so the switch rides the send that opens it.
    expect(args[3]).toBeNull();
    expect(args[7]).toBe(true);
    expect(args[8]).toEqual(['MOTIR-1', 'MOTIR-2']);
    expect(settleAsk).toHaveBeenCalledWith('ask-1', expect.anything(), 's1');
    expect(result.current.state.errorCode).toBeNull();
    expect(result.current.state.planId).toBeNull();
  });

  it('a bare Start plans at once, also after a question', async () => {
    const { send } = await mount(threadOf(userTurn('What does this block?', 'ask')));
    await send('Plan MOTIR-1', { door: 'start' });
    expect(submitContextualPlan).toHaveBeenCalledTimes(1);
    expect(submitContextualPlan.mock.calls[0]).toContain('Plan MOTIR-1');
    expect(submitAsk).not.toHaveBeenCalled();
  });

  it('a later message stays on the held conversation, without the switch', async () => {
    const { send } = await mount(threadOf(userTurn('What does this block?', 'ask')));
    await send('Keep it to the API.', { door: 'ask', grillMe: true });
    const args = submitAsk.mock.calls[0]!;
    expect(args[3]).toBe('s1');
    expect(args[7]).toBe(false);
  });
});

describe('a send that names no door', () => {
  it('keeps asking on a card’s thread that has only asked', async () => {
    const { send } = await mount(threadOf(userTurn('What does this block?', 'ask')));
    await send('Keep it to the API.');
    expect(submitAsk).toHaveBeenCalledTimes(1);
    expect(submitContextualPlan).not.toHaveBeenCalled();
  });

  it('plans on a card’s thread that has planned, and on a new one', async () => {
    const planned = await mount(
      threadOf(userTurn('What does this block?', 'ask'), userTurn('Plan MOTIR-1', null, 1)),
    );
    await planned.send('Also the PDF.');
    cleanup();
    const fresh = await mount();
    await fresh.send('Fix the export.');
    expect(submitContextualPlan).toHaveBeenCalledTimes(2);
    expect(submitAsk).not.toHaveBeenCalled();
  });
});

describe('Retry after an ask about a card', () => {
  const lost = () => submitAsk.mockRejectedValueOnce(new Error('offline'));

  it('says it again when the server kept nothing', async () => {
    const { result, send } = await mount(threadOf(userTurn('Why?', 'ask')));
    lost();
    await send('Keep it to the API.', { door: 'ask' });
    expect(result.current.state.errorCode).toBeTruthy();
    getSession.mockResolvedValue(threadOf(userTurn('Why?', 'ask')));
    await act(async () => {
      await result.current.retry();
    });
    expect(submitAsk).toHaveBeenCalledTimes(2);
    expect(submitAsk.mock.calls[1]![0]).toBe('Keep it to the API.');
    expect(submitAsk.mock.calls[1]![3]).toBe('s1');
    expect(submitAsk.mock.calls[1]![8]).toEqual(['MOTIR-1', 'MOTIR-2']);
    expect(rerunAsk).not.toHaveBeenCalled();
    expect(submitContextualPlan).not.toHaveBeenCalled();
    expect(result.current.state.errorCode).toBeNull();
  });

  it('re-runs the turn the server kept, rather than saying it twice', async () => {
    const { result, send } = await mount(threadOf(userTurn('Why?', 'ask')));
    lost();
    await send('Keep it to the API.', { door: 'ask' });
    getSession.mockResolvedValue(
      threadOf(userTurn('Why?', 'ask'), userTurn('Keep it to the API.', 'ask', 1)),
    );
    rerunAsk.mockResolvedValue({ jobId: 'ask-2', turnId: 't1', session: SESSION });
    await act(async () => {
      await result.current.retry();
    });
    expect(rerunAsk).toHaveBeenCalledTimes(1);
    expect(rerunAsk.mock.calls[0]![0]).toBe('t1');
    expect(submitAsk).toHaveBeenCalledTimes(1);
    expect(submitContextualPlan).not.toHaveBeenCalled();
  });
});

describe('a waiting plan keeps its own door', () => {
  it('the message goes to the conversation, naming no cards', async () => {
    const { result, send } = await mount();
    fetchReview.mockResolvedValue(REVIEW);
    await send('Plan MOTIR-1', { door: 'start' });
    await waitFor(() => expect(result.current.state.phase).toBe('review'));
    await send('Why a new card?', { door: 'ask' });
    expect(submitContextualPlan).toHaveBeenCalledTimes(1);
    expect(submitAsk).toHaveBeenCalledTimes(1);
    expect(submitAsk.mock.calls[0]![3]).toBe('s1');
    expect(submitAsk.mock.calls[0]![8]).toBeUndefined();
  });
});
