// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import en from '@/messages/en.json';

// THE DISCARD CONFIRMATION (Bug MOTIR-13020; design § 43.4): its body lines follow what the
// discard will do — how many proposals, whether a plan waits, whether work is held — and a
// refusal turns the same dialog into a plain notice.

const { discardPlanSession } = vi.hoisted(() => ({ discardPlanSession: vi.fn() }));
vi.mock('@/lib/planning/planChangeClient', () => ({ discardPlanSession }));

const { DiscardPlanSessionDialog } = await import('@/components/planning/DiscardPlanSessionDialog');
const { PlanEditsClientError } = await import('@/lib/planning/planEditsClient');
const t = en.workbench.planningSession.discard;

type Summary = {
  itemCount: number;
  keptPlanTitle: string | null;
  hasKeptPlan: boolean;
  holdsWork: boolean;
};
const SUMMARY: Summary = {
  itemCount: 3,
  keptPlanTitle: null,
  hasKeptPlan: false,
  holdsWork: false,
};

function mount(summary = SUMMARY) {
  const cbs = { onClose: vi.fn(), onDiscarded: vi.fn(), onRefusedClosed: vi.fn() };
  renderWithIntl(<DiscardPlanSessionDialog open sessionId="s1" summary={summary} {...cbs} />, {
    locale: 'en',
    messages: en,
  });
  return cbs;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the body follows the consequence', () => {
  it('no plan waiting: the session ends; no held line, no kept line', () => {
    mount();
    expect(screen.getByTestId('discard-session-consequence').textContent).toBe(t.ends);
    expect(screen.queryByTestId('discard-session-holds')).toBeNull();
    expect(screen.queryByTestId('discard-session-kept')).toBeNull();
  });

  it('a waiting plan and held work add their lines', () => {
    mount({ itemCount: 0, keptPlanTitle: 'Billing', hasKeptPlan: true, holdsWork: true });
    expect(screen.getByTestId('discard-session-consequence').textContent).toBe(t.backlog);
    expect(screen.getByTestId('discard-session-holds')).toBeTruthy();
    expect(screen.getByTestId('discard-session-kept').textContent).toContain('Billing');
  });

  it('an untitled waiting plan still reads', () => {
    mount({ itemCount: 1, keptPlanTitle: null, hasKeptPlan: true, holdsWork: false });
    expect(screen.getByTestId('discard-session-kept').textContent).toContain('…');
  });
});

describe('confirming', () => {
  it('reports the outcome', async () => {
    discardPlanSession.mockResolvedValue({ sessionId: 's1', outcome: 'cleared' });
    const cbs = mount();
    await act(async () => {
      fireEvent.click(screen.getByTestId('discard-session-confirm'));
    });
    expect(cbs.onDiscarded).toHaveBeenCalledWith('cleared');
  });

  it('a second click while in flight sends one request', async () => {
    let done!: (v: unknown) => void;
    discardPlanSession.mockReturnValue(new Promise((r) => (done = r)));
    mount();
    const btn = screen.getByTestId('discard-session-confirm');
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(discardPlanSession).toHaveBeenCalledTimes(1);
    await act(async () => done({ sessionId: 's1', outcome: 'ended' }));
  });

  it('a failure offers Try again; the resumed refusal reads in its own words and closes', async () => {
    discardPlanSession.mockRejectedValueOnce(new Error('x'));
    const cbs = mount();
    await act(async () => {
      fireEvent.click(screen.getByTestId('discard-session-confirm'));
    });
    expect(screen.getByTestId('discard-session-confirm').textContent).toContain(t.retry);
    discardPlanSession.mockRejectedValueOnce(
      new PlanEditsClientError(409, 'RESUME_ALREADY_STARTED'),
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('discard-session-confirm'));
    });
    expect(screen.getByTestId('discard-session-refused').getAttribute('data-refusal')).toBe(
      'resumed',
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('discard-session-refused-close'));
    });
    expect(cbs.onRefusedClosed).toHaveBeenCalled();
  });

  it('Keep it closes without a request', () => {
    const cbs = mount();
    fireEvent.click(screen.getByTestId('discard-session-keep'));
    expect(cbs.onClose).toHaveBeenCalled();
    expect(discardPlanSession).not.toHaveBeenCalled();
  });

  it('Escape means Keep it', () => {
    const cbs = mount();
    fireEvent.keyDown(screen.getByTestId('discard-session-dialog'), { key: 'Escape' });
    expect(cbs.onClose).toHaveBeenCalled();
  });
});
