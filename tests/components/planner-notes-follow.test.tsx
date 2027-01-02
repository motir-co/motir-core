// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { narrationEntry, narrationRead, narrationSession } from '../helpers/planNarration';
import { PlanChangeRail } from '@/components/planning/PlanChangeRail';
import { PlanReviewRail } from '@/components/planning/PlanReviewRail';
import { PLAN_NARRATION_READ_WINDOW } from '@/lib/plans/planNarration';
import { indexPlanReview } from '@/lib/planning/planChangeDiff';
import { parsePlanningLaunch } from '@/lib/planning/launcher';
import type { ConversationNoteDto } from '@/lib/dto/conversationNote';
import type { PlanChangeSessionDto } from '@/lib/dto/planChange';
import type { PlanNarrationReadDto } from '@/lib/dto/plans';
import type { PlanReviewDto } from '@/lib/dto/planReview';
import type { SharpenSessionDto } from '@/lib/dto/sharpen';
import type { PlanChangeConversationState } from '@/lib/hooks/usePlanChangeConversation';

// THE TRANSCRIPT FOLLOWS THE PLANNER'S NOTES (Bug MOTIR-13944), on the planning chat
// and on the plan page: a reader at the bottom is kept at the newest note, one who
// scrolled up is left alone. happy-dom has no layout, so each test states the
// region's height and reads back the `scrollTop` the rail wrote.

const grill = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/components/planning/useGrillSession', async (original) => {
  const actual = await original<typeof import('@/components/planning/useGrillSession')>();
  return {
    ...actual,
    useGrillSession: (...args: Parameters<typeof actual.useGrillSession>) => {
      const real = actual.useGrillSession(...args);
      return grill.session ? { ...real, session: grill.session, pending: true } : real;
    },
  };
});

const AT = '2026-10-09T10:00:00.000Z';
const S = narrationSession('s-a', 'author', 'Move token refresh into SessionStore');
const CLIENT_HEIGHT = 300;

/** The window the review read returns once `newest` notes are written. */
function windowTo(newest: number): PlanNarrationReadDto {
  const first = Math.max(1, newest - PLAN_NARRATION_READ_WINDOW + 1);
  return narrationRead(
    [S],
    Array.from({ length: newest - first + 1 }, (_, i) =>
      narrationEntry(first + i, 's-a', `Note ${first + i}.`),
    ),
  );
}

function size(el: HTMLElement, scrollHeight: number) {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: CLIENT_HEIGHT });
}

function readerScrollsTo(el: HTMLElement, top: number) {
  el.scrollTop = top;
  fireEvent.scroll(el);
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200 })),
  );
});

afterEach(() => {
  cleanup();
  grill.session = null;
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

// ── THE PLANNING CHAT ────────────────────────────────────────────────────────

const LAUNCH = parsePlanningLaunch({ mode: 'replan', from: 'project' });

function session(notes: ConversationNoteDto[] = []): PlanChangeSessionDto {
  return {
    id: 's1',
    projectId: 'p1',
    targetKeys: [],
    turnCount: 1,
    lastJobId: 'job-1',
    lastSubmittedAt: null,
    lastActivityAt: AT,
    origin: 'conversation',
    createdAt: AT,
    updatedAt: AT,
    turns: [
      {
        id: 't0',
        seq: 0,
        role: 'user',
        body: 'Add recurring invoices.',
        jobId: 'job-1',
        question: null,
        isAnswer: false,
        intent: null,
        intentCorrected: false,
        citations: [],
        authorId: 'u1',
        createdAt: AT,
      },
    ],
    workItemRefs: {},
    notes,
  };
}

const BASE: PlanChangeConversationState = {
  phase: 'streaming',
  session: session(),
  progress: null,
  review: null,
  liveReview: null,
  liveVersion: 0,
  liveFailing: false,
  discardedReview: null,
  decided: null,
  jobId: 'job-1',
  planId: 'plan_1',
  approved: null,
  errorCode: null,
  outOfCredits: false,
  stopping: false,
  stopped: false,
  queued: [],
  earlier: null,
  reopened: null,
  readOnly: false,
  acts: [],
};

const onShowEarlierNarration = vi.fn();

function chat(over: Partial<PlanChangeConversationState> = {}) {
  return (
    <PlanChangeRail
      launch={LAUNCH}
      projectName="PayFlow"
      state={{ ...BASE, ...over }}
      index={indexPlanReview(null)}
      targets={[]}
      onSend={vi.fn()}
      onRetry={vi.fn()}
      onCorrectTurn={vi.fn()}
      onApprove={vi.fn()}
      onDiscard={vi.fn()}
      onAddTarget={vi.fn()}
      onRemoveTarget={vi.fn()}
      onShowEarlierNarration={onShowEarlierNarration}
    />
  );
}

const withNotes = (newest: number, earlier: PlanNarrationReadDto['entries'] = []) => ({
  narration: windowTo(newest),
  narrationKept: { planId: 'plan_1', live: ['s-a'], earlier, loadingEarlier: false },
});

describe('the planning chat follows the planner’s notes', () => {
  it.each([
    ['while the read still carries every note', 50],
    ['once the read carries only the newest 100', 100],
    ['far past the window', 340],
  ])('keeps a reader at the bottom at the newest note %s', (_when, newest) => {
    const view = renderWithIntl(chat(withNotes(newest)));
    const log = screen.getByRole('log');
    size(log, 1000);
    view.rerender(chat(withNotes(newest + 1)));
    expect(screen.getByText(`Note ${newest + 1}.`)).toBeTruthy();
    expect(log.scrollTop).toBe(1000);
  });

  it('leaves a reader who scrolled up, and follows again once they are back at the bottom', () => {
    const view = renderWithIntl(chat(withNotes(100)));
    const log = screen.getByRole('log');
    size(log, 1000);
    readerScrollsTo(log, 200);
    view.rerender(chat(withNotes(101)));
    expect(log.scrollTop).toBe(200);

    readerScrollsTo(log, 1000 - CLIENT_HEIGHT);
    size(log, 1040);
    view.rerender(chat(withNotes(102)));
    expect(log.scrollTop).toBe(1040);
  });

  it('does not move when earlier notes are paged in above', () => {
    const view = renderWithIntl(chat(withNotes(120)));
    const log = screen.getByRole('log');
    size(log, 1000);
    log.scrollTop = 0;
    fireEvent.click(screen.getByTestId('plan-narration-earlier'));
    expect(onShowEarlierNarration).toHaveBeenCalledTimes(1);
    view.rerender(chat(withNotes(120, windowTo(20).entries)));
    expect(screen.getByText('Note 1.')).toBeTruthy();
    expect(log.scrollTop).toBe(0);
  });

  it('follows a note stored on the conversation', () => {
    const view = renderWithIntl(chat({ phase: 'idle', jobId: null, planId: null }));
    const log = screen.getByRole('log');
    size(log, 1000);
    const notes = [{ jobId: 'job-1', body: 'Searching the work items.' }];
    view.rerender(chat({ phase: 'idle', jobId: null, planId: null, session: session(notes) }));
    expect(screen.getByText('Searching the work items.')).toBeTruthy();
    expect(log.scrollTop).toBe(1000);
  });

  it('follows the notes Grill me writes while it reads, and only for a reader at the bottom', () => {
    const reading = (bodies: string[]): SharpenSessionDto => ({
      id: 'sh1',
      scope: { kind: 'work_item', key: 'MOTIR-9' } as unknown as SharpenSessionDto['scope'],
      status: 'open',
      endReason: null,
      pendingQuestion: null,
      settled: [],
      assumptions: [],
      writeBack: null,
      inFlight: { turnId: 'st1', jobId: 'sj1' },
      turns: [],
      notes: bodies.map((body) => ({ jobId: 'sj1', body })),
      createdAt: AT,
      updatedAt: AT,
      lastActivityAt: AT,
    });
    const conversing = { jobPhase: 'conversation' } as Partial<PlanChangeConversationState>;
    grill.session = reading(['Reading the card.']);
    const view = renderWithIntl(chat(conversing));
    const log = screen.getByRole('log');
    size(log, 1000);
    grill.session = reading(['Reading the card.', 'Reading the service.']);
    view.rerender(chat(conversing));
    expect(screen.getByText('Reading the service.')).toBeTruthy();
    expect(log.scrollTop).toBe(1000);

    readerScrollsTo(log, 100);
    grill.session = reading(['Reading the card.', 'Reading the service.', 'Reading the tests.']);
    view.rerender(chat(conversing));
    expect(log.scrollTop).toBe(100);
  });
});

// ── THE PLAN PAGE ────────────────────────────────────────────────────────────

function page(newest: number, over: Partial<PlanReviewDto> = {}) {
  const review: PlanReviewDto = {
    id: 'plan_1',
    projectId: 'proj_1',
    status: 'generating',
    title: 'Session hardening',
    summary: null,
    itemCount: 2,
    createdAt: AT,
    plannedAt: null,
    decidedAt: null,
    decidedByName: null,
    decisionReason: null,
    origin: 'user',
    createdByName: null,
    authorSource: null,
    authorHarness: null,
    authorModel: null,
    history: [],
    items: [],
    stale: false,
    staleCount: 0,
    arrivalLevelSize: 1,
    arrivalLevelTotal: 1,
    revision: null,
    narration: windowTo(newest),
    ...over,
  };
  return (
    <PlanReviewRail
      review={review}
      onApprove={() => {}}
      onDecline={() => {}}
      busy={false}
      errorCode={null}
    />
  );
}

const transcript = () => screen.getByTestId('plan-review-transcript');

describe('the plan page follows the planner’s notes', () => {
  it.each([1, 100])('keeps a reader at the bottom at the newest note (from %i)', (newest) => {
    const view = renderWithIntl(page(newest));
    size(transcript(), 1000);
    view.rerender(page(newest + 1));
    expect(screen.getByText(`Note ${newest + 1}.`)).toBeTruthy();
    expect(transcript().scrollTop).toBe(1000);
  });

  it('leaves a reader who scrolled up, follows again at the bottom, and moves no focus or page', () => {
    const view = renderWithIntl(page(1));
    const intoView = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    size(transcript(), 1000);
    readerScrollsTo(transcript(), 200);
    view.rerender(page(2));
    expect(transcript().scrollTop).toBe(200);

    readerScrollsTo(transcript(), 1000 - CLIENT_HEIGHT);
    size(transcript(), 1040);
    view.rerender(page(3));
    expect(transcript().scrollTop).toBe(1040);
    expect(document.activeElement).toBe(document.body);
    expect(intoView).not.toHaveBeenCalled();
    intoView.mockRestore();
  });

  it('does not move when earlier notes are paged in above', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ entries: windowTo(20).entries, earlierCount: 0 })),
    );
    renderWithIntl(page(120));
    size(transcript(), 1000);
    transcript().scrollTop = 0;
    await act(async () => {
      fireEvent.click(screen.getByTestId('plan-narration-earlier'));
    });
    expect(screen.getByText('Note 1.')).toBeTruthy();
    expect(transcript().scrollTop).toBe(0);
  });

  it('goes to the latest turn when a revision lands, and follows its notes from there', () => {
    const view = renderWithIntl(page(3, { status: 'planned' }));
    size(transcript(), 1000);
    readerScrollsTo(transcript(), 100);
    const revision = { heldBy: 'job-2' } as unknown as PlanReviewDto['revision'];
    view.rerender(page(3, { status: 'planned', revision }));
    expect(transcript().scrollTop).toBe(1000);
    size(transcript(), 1040);
    view.rerender(page(4, { status: 'planned', revision }));
    expect(transcript().scrollTop).toBe(1040);
  });
});
