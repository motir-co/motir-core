// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { PlanChangeSessionDto } from '@/lib/dto/planChange';

// A STREAM THAT BREAKS SAYS NOTHING ABOUT THE RUN (MOTIR-12980). The overlay showed a
// failure for a plan that went on and succeeded, because core's relay reported its own
// lost connection as an `error` frame and the rail took that for the job's end.
//
// The rail's REAL stream client and REAL job-status reader run here, over a scripted
// `fetch`: what each subscribe answers, and what the job's own record says.

const { open, readSession, submitAsk, settleAsk, fetchReview, submitAnchored, resumeAnchored } =
  vi.hoisted(() => ({
    open: vi.fn(),
    readSession: vi.fn(),
    submitAsk: vi.fn(),
    settleAsk: vi.fn(),
    fetchReview: vi.fn(),
    submitAnchored: vi.fn(),
    resumeAnchored: vi.fn(),
  }));

vi.mock('@/lib/planning/planChangeClient', () => ({
  findResumableSession: async () => ({ session: await open(), earlier: null }),
  appendPlanChangeTurn: vi.fn(),
  submitPlanChange: vi.fn(),
  resumeContextualSession: resumeAnchored,
  submitContextualPlan: submitAnchored,
  resubmitContextualPlan: vi.fn(),
  submitAskTurn: submitAsk,
  rerunAskTurn: vi.fn(),
  settleAskJob: settleAsk,
  getPlanChangeSession: readSession,
}));

vi.mock('@/lib/planning/planEditsClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/planning/planEditsClient')>();
  return { ...actual, streamAskJob: async () => {} };
});

vi.mock('@/lib/planning/planReviewClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/planning/planReviewClient')>();
  return { ...actual, fetchPlanReview: fetchReview };
});

import { usePlanChangeConversation } from '@/lib/hooks/usePlanChangeConversation';
import { planReview, planReviewItem } from '../helpers/planReview';

const REVIEW = planReview([
  planReviewItem({ planItemId: 'pi_1', nodeId: 'pi_1', kind: 'story', title: 'Recurring' }),
]);

function session(body: string): PlanChangeSessionDto {
  return {
    id: 's1',
    projectId: 'p1',
    targetKeys: [],
    turnCount: 1,
    lastJobId: null,
    lastSubmittedAt: null,
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    origin: 'conversation',
    createdAt: '2026-07-27T09:00:00.000Z',
    updatedAt: '2026-07-27T10:00:00.000Z',
    turns: [
      {
        id: 't0',
        seq: 0,
        role: 'user',
        body,
        jobId: null,
        question: null,
        isAnswer: false,
        intent: null,
        intentCorrected: false,
        citations: [],
        authorId: 'u1',
        createdAt: '2026-07-27T10:00:00.000Z',
      },
    ],
    workItemRefs: {},
  };
}

const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const status = (s: string) => frame('status', { jobId: 'job-1', status: s });
const proposed = (seq: number) => frame('pass', { jobId: 'job-1', seq, proposed: seq });
const error = (code: string) => frame('error', { code, message: code });

/** An SSE answer that sends `frames` and ends. */
const streams =
  (...frames: string[]) =>
  () =>
    new Response(frames.join(''), { headers: { 'content-type': 'text/event-stream' } });
/** An SSE answer whose read rejects after `frames` — the relay losing motir-ai. */
const breaksAfter =
  (...frames: string[]) =>
  () => {
    let i = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (i < frames.length) controller.enqueue(new TextEncoder().encode(frames[i++]));
          else controller.error(new TypeError('network error'));
        },
      }),
    );
  };
const refuses = (code: number, body: unknown = { code: 'MOTIR_AI_UNAVAILABLE' }) =>
  vi.fn(() => Response.json(body, { status: code }));
const jobReads = (s: string) => () => Response.json({ status: s, result: null });

/** Script the server: each subscribe takes the next answer, the last one repeats. */
function server(subscribes: Array<() => Response>, jobRecords: Array<() => Response> = []) {
  let sub = 0;
  let read = 0;
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/stream')) return subscribes[Math.min(sub++, subscribes.length - 1)]!();
      if (url.includes('/api/ai/jobs/') && jobRecords.length > 0) {
        return jobRecords[Math.min(read++, jobRecords.length - 1)]!();
      }
      return new Response('{}', { status: 500 });
    }),
  );
  return {
    subscribed: () => urls.filter((u) => u.includes('/stream')),
    jobReads: () => urls.filter((u) => /\/api\/ai\/jobs\/[^/]+$/.test(u)),
  };
}

beforeEach(() => {
  open.mockResolvedValue(session('Add recurring invoices.'));
  readSession.mockImplementation(async () => session('Add recurring invoices.'));
  submitAsk.mockImplementation(async (body: string) => ({
    jobId: 'ask-1',
    turnId: 't0',
    session: session(body),
  }));
  settleAsk.mockResolvedValue({
    outcome: 'redirected',
    jobId: 'job-1',
    planId: 'plan-1',
    session: session('Add recurring invoices.'),
  });
  fetchReview.mockResolvedValue(REVIEW);
  resumeAnchored.mockResolvedValue({ session: null, planId: null });
  submitAnchored.mockResolvedValue({
    jobId: 'job-1',
    planId: 'plan-1',
    sessionId: 's1',
    session: session('Split this story.'),
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Send one turn and let the run settle, with the resubscribe backoff fast-forwarded.
 *  Every `errorCode` the rail ever rendered is collected: a failure line that shows
 *  and then goes away is still the bug. */
async function run(anchorId?: string) {
  const errors = new Set<string | null>();
  const hook = renderHook(() => {
    const api = usePlanChangeConversation(anchorId ? { anchorId } : {});
    errors.add(api.state.errorCode);
    return api;
  });
  await waitFor(() => expect(hook.result.current.state.phase).toBe('idle'));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let done = false;
  let sending!: Promise<void>;
  await act(async () => {
    sending = hook.result.current.send('Add recurring invoices.').then(() => {
      done = true;
    });
  });
  for (let i = 0; i < 60 && !done; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
  }
  expect(done).toBe(true);
  await sending;
  return { state: hook.result.current.state, errors };
}

describe.each([
  ['the project stream', undefined, '/api/ai/augment/job-1/stream'],
  ['the anchored stream', 'wi_1', '/api/work-items/wi_1/ai/plan/job-1/stream'],
])('a stream that breaks under a running job — %s', (_name, anchorId, url) => {
  it('is followed again, and the plan is reviewed with no failure line', async () => {
    const seen = server([
      breaksAfter(status('running'), proposed(1)),
      streams(status('running'), proposed(1), proposed(2), status('succeeded')),
    ]);

    const { state, errors } = await run(anchorId);

    expect(seen.subscribed()).toEqual([url, url]);
    expect([...errors]).toEqual([null]);
    expect(state.phase).toBe('review');
    expect(state.review).toEqual(REVIEW);
    expect(state.acts.filter((a) => a.kind === 'proposed')).toHaveLength(2);
  });

  it('an `error` frame while the job runs is not its failure', async () => {
    const seen = server(
      [
        streams(status('running'), proposed(1), error('INTERNAL_ERROR')),
        streams(status('running'), proposed(1), status('succeeded')),
      ],
      [jobReads('running')],
    );

    const { state, errors } = await run(anchorId);

    expect(seen.subscribed()).toHaveLength(2);
    expect([...errors]).toEqual([null]);
    expect(state.phase).toBe('review');
  });
});

describe('what the job says decides, not the stream', () => {
  it('the job SUCCEEDED while the stream was down: straight to the review', async () => {
    const seen = server(
      [breaksAfter(status('running'), proposed(1)), refuses(502)],
      [jobReads('succeeded')],
    );

    const { state, errors } = await run();

    expect(seen.subscribed()).toHaveLength(2);
    expect([...errors]).toEqual([null]);
    expect(state.phase).toBe('review');
    expect(state.review).toEqual(REVIEW);
  });

  it('a re-subscribe answered 5xx while the job runs is tried again, for as long as it runs', async () => {
    const seen = server(
      [
        breaksAfter(status('running')),
        ...Array.from({ length: 20 }, () => refuses(502)),
        streams(status('running'), status('succeeded')),
      ],
      [jobReads('running')],
    );

    const { state, errors } = await run();

    expect(seen.subscribed()).toHaveLength(22);
    expect([...errors]).toEqual([null]);
    expect(state.phase).toBe('review');
  });

  it('a status nobody can read is no verdict: the stream is tried again', async () => {
    server(
      [refuses(502), streams(status('running'), status('succeeded'))],
      [refuses(502), jobReads('running')],
    );
    const { state, errors } = await run();
    expect([...errors]).toEqual([null]);
    expect(state.phase).toBe('review');
  });

  it('a job CANCELED while the stream was down reads as stopped', async () => {
    fetchReview.mockResolvedValue(planReview([]));
    server([breaksAfter(status('running')), refuses(502)], [jobReads('canceled')]);
    const { state } = await run();
    expect(state.errorCode).toBeNull();
    expect(state.stopped).toBe(true);
  });
});

describe('a job that really failed still says so', () => {
  it('with its reason, straight from its stream — the job record is not asked', async () => {
    const seen = server([streams(status('running'), status('failed'), error('AI_JOB_FAILED'))]);
    const { state } = await run();
    expect(state.errorCode).toBe('AI_JOB_FAILED');
    expect(seen.subscribed()).toHaveLength(1);
    expect(seen.jobReads()).toHaveLength(0);
  });

  it('out of credits is still the gate, not an error', async () => {
    server([streams(status('running'), status('failed'), error('MOTIR_AI_OUT_OF_CREDITS'))]);
    const { state } = await run();
    expect(state.outOfCredits).toBe(true);
    expect(state.errorCode).toBeNull();
  });

  it('having failed while the stream was down: the next subscribe brings the reason', async () => {
    const seen = server(
      [
        breaksAfter(status('running')),
        refuses(502),
        streams(status('running'), status('failed'), error('MOTIR_AI_OUT_OF_CREDITS')),
      ],
      [jobReads('failed')],
    );
    const { state } = await run();
    expect(seen.subscribed()).toHaveLength(3);
    expect(state.outOfCredits).toBe(true);
    expect(state.errorCode).toBeNull();
  });

  it('and is shown even when its stream never comes back', async () => {
    const seen = server([breaksAfter(status('running')), refuses(502)], [jobReads('failed')]);
    const { state } = await run();
    expect(seen.subscribed()).toHaveLength(3);
    expect(state.errorCode).toBe('MOTIR_AI_UNAVAILABLE');
  });
});

describe('the overlay closed while the job record was being read', () => {
  it('stops there: no further subscribe, no state written', async () => {
    let answer!: (res: Response) => void;
    const subscribed = vi.fn(() => streams(status('running'), error('INTERNAL_ERROR'))());
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/stream')) return Promise.resolve(subscribed());
        if (url === '/api/ai/jobs/job-1') return new Promise<Response>((r) => (answer = r));
        return Promise.resolve(new Response('{}', { status: 500 }));
      }),
    );
    const hook = renderHook(() => usePlanChangeConversation({}));
    await waitFor(() => expect(hook.result.current.state.phase).toBe('idle'));
    let sending!: Promise<unknown>;
    await act(async () => {
      sending = hook.result.current.send('Add recurring invoices.');
      await vi.waitFor(() => expect(answer).toBeDefined());
    });

    hook.unmount();
    answer(Response.json({ status: 'running' }));
    await sending;

    expect(subscribed).toHaveBeenCalledTimes(1);
    expect(hook.result.current.state.errorCode).toBeNull();
  });
});

describe('when there is nothing left to follow', () => {
  it('a job the server will not answer for ends the run at once', async () => {
    const gone = { code: 'MOTIR_AI_JOB_NOT_FOUND' };
    const seen = server([refuses(404, gone)], [refuses(404, gone)]);
    const { state } = await run();
    expect(seen.subscribed()).toHaveLength(1);
    expect(state.errorCode).toBe('MOTIR_AI_JOB_NOT_FOUND');
  });

  it('a server that answers nothing at all is given up on, after the retries', async () => {
    const seen = server([breaksAfter()], [refuses(502)]);
    const { state } = await run();
    expect(seen.subscribed()).toHaveLength(12);
    expect(state.errorCode).toBe('FAILED');
  });
});
