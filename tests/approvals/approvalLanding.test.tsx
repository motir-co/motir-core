// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import {
  announceGateDecided,
  announceGateStateDecided,
  coverApprovalRows,
  finishOwnSettle,
  useOwnSettle,
} from '@/lib/approvals/decidedGates';
import {
  APPROVAL_LANDING_HOLD_MS,
  approvalLandingVariant,
  landsOnDecision,
  useLandingTimeout,
} from '@/lib/approvals/approvalLanding';
import type { ApprovalGateDTO, ApprovalGateKindDTO } from '@/lib/dto/approvalGate';

// THE APPROVE LANDS — the shared rules and the row's settle in the decided-gate store (Story
// MOTIR-12503; design `design/workbench/design-notes.md` § 46.2, § 46.3, § 46.5). The store is
// module-level, as it is in the product, so every case uses its own gate id.

let seq = 0;
function gate(
  state: ApprovalGateDTO['state'],
  kind: ApprovalGateKindDTO = 'design_result',
): ApprovalGateDTO {
  seq += 1;
  return {
    id: `gate-land-${seq}`,
    workItemId: 'wi-1',
    kind,
    subjectId: 'ev-1',
    state,
    decidedById: state === 'awaiting' ? null : 'user-2',
    decidedAt: state === 'awaiting' ? null : '2026-12-03T10:00:00.000Z',
    noteMd: null,
    supersededCause: null,
    subjectVersion: '9840d00ea1b2',
    decidedByLabel: null,
    routedToId: 'user-2',
    decidedUnderAuthority: null,
    decisionSource: null,
    outcomeRef: null,
    confirmedRecord: null,
    refusalVerdict: null,
    offersRefusalVerdict: false,
    replanOwed: null,
    chosenOption: null,
    createdAt: '2026-12-03T09:00:00.000Z',
    updatedAt: '2026-12-03T09:00:00.000Z',
  };
}

function Probe({ gateId }: { gateId: string }) {
  return <output data-testid="settle">{useOwnSettle(gateId) ?? 'none'}</output>;
}
const settle = () => screen.getByTestId('settle').textContent;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('which press lands, and how loud (§ 46.3)', () => {
  it('an approve and a choice land; a refusal of any kind does not', () => {
    expect(landsOnDecision('approve')).toBe(true);
    expect(landsOnDecision('choose')).toBe(true);
    expect(landsOnDecision('request_changes')).toBe(false);
    expect(landsOnDecision('overturn')).toBe(false);
    expect(landsOnDecision('decline')).toBe(false);
  });

  it('a choice and manual work take the QUIET variant; every other kind the full one', () => {
    expect(approvalLandingVariant('decision_choice')).toBe('quiet');
    expect(approvalLandingVariant('manual_work')).toBe('quiet');
    for (const kind of [
      'design_result',
      'plan_approval',
      'pull_request_approval',
      'decision_approval',
      'decision_confirmation',
      'acceptance_result',
    ] as ApprovalGateKindDTO[]) {
      expect(approvalLandingVariant(kind)).toBe('full');
    }
  });
});

describe('the row settles on the overlay’s CLOSE, never under it (§ 46.2)', () => {
  it('an own approval announced under a cover is HELD, then released as the cover lifts', () => {
    const g = gate('approved');
    render(<Probe gateId={g.id} />);
    const uncover = coverApprovalRows('approval-overlay');

    act(() => announceGateDecided({ gate: g, filesKept: null, ownPress: true }));
    expect(settle()).toBe('none');

    act(() => uncover());
    expect(settle()).toBe('full');
  });

  it('with nothing covering the list (Mark done on the row) it plays at once, quiet for manual work', () => {
    const g = gate('approved', 'manual_work');
    render(<Probe gateId={g.id} />);

    act(() => announceGateDecided({ gate: g, filesKept: null, ownPress: true }));
    expect(settle()).toBe('quiet');
  });

  it('a cover that lifts with nothing held releases nothing', () => {
    const g = gate('approved');
    render(<Probe gateId={g.id} />);
    act(() => coverApprovalRows('approval-overlay')());
    expect(settle()).toBe('none');
  });

  it('two covers: only the LAST one lifting releases it', () => {
    const g = gate('approved');
    render(<Probe gateId={g.id} />);
    const lowerUncover = coverApprovalRows('approval-overlay');
    const upperUncover = coverApprovalRows('planning-workspace');

    act(() => announceGateDecided({ gate: g, filesKept: null, ownPress: true }));
    act(() => upperUncover());
    expect(settle()).toBe('none');
    // A second call for a cover already lifted changes nothing.
    act(() => upperUncover());
    expect(settle()).toBe('none');
    act(() => lowerUncover());
    expect(settle()).toBe('full');
  });

  it('a released settle is played ONCE: finished, a remount finds nothing', () => {
    const g = gate('approved');
    act(() => announceGateDecided({ gate: g, filesKept: null, ownPress: true }));
    const first = render(<Probe gateId={g.id} />);
    expect(settle()).toBe('full');

    act(() => finishOwnSettle(g.id));
    expect(settle()).toBe('none');
    // Finishing twice is harmless.
    act(() => finishOwnSettle(g.id));
    first.unmount();

    render(<Probe gateId={g.id} />);
    expect(settle()).toBe('none');
  });

  it('a released settle nobody played expires after the landing’s hold (a close onto another list)', () => {
    vi.useFakeTimers();
    const g = gate('approved');
    act(() => announceGateDecided({ gate: g, filesKept: null, ownPress: true }));
    act(() => vi.advanceTimersByTime(APPROVAL_LANDING_HOLD_MS));

    render(<Probe gateId={g.id} />);
    expect(settle()).toBe('none');
  });

  it('the expiry of a settle already played changes nothing', () => {
    vi.useFakeTimers();
    const g = gate('approved');
    render(<Probe gateId={g.id} />);
    act(() => announceGateDecided({ gate: g, filesKept: null, ownPress: true }));
    act(() => finishOwnSettle(g.id));
    act(() => vi.advanceTimersByTime(APPROVAL_LANDING_HOLD_MS));
    expect(settle()).toBe('none');
  });
});

describe('what never settles (§ 46.5)', () => {
  it('a decision seen ELSEWHERE — announced without `ownPress` — settles still', () => {
    const g = gate('approved');
    render(<Probe gateId={g.id} />);
    act(() => announceGateDecided({ gate: g, filesKept: null }));
    expect(settle()).toBe('none');
  });

  it('an own press whose gate came back WITHDRAWN settles still', () => {
    const g = { ...gate('superseded'), supersededCause: 'withdrawn' as const };
    render(<Probe gateId={g.id} />);
    act(() => announceGateDecided({ gate: g, filesKept: null, ownPress: true }));
    expect(settle()).toBe('none');
  });

  it('an own press that sent the work back settles still: only an approval lands', () => {
    const g = gate('changes_requested');
    render(<Probe gateId={g.id} />);
    act(() => announceGateDecided({ gate: g, filesKept: null, ownPress: true }));
    expect(settle()).toBe('none');
  });

  it('the server render has seen no settle', () => {
    const g = gate('approved');
    announceGateDecided({ gate: g, filesKept: null, ownPress: true });
    expect(renderToString(<Probe gateId={g.id} />)).toContain('none');
  });
});

describe('a PLAN’s gate, announced by state alone (MOTIR-6037)', () => {
  it('this tab’s own approve lands the full settle', () => {
    const id = 'gate-plan-own';
    render(<Probe gateId={id} />);
    act(() => announceGateStateDecided(id, 'approved', true));
    expect(settle()).toBe('full');
  });

  it('a re-read (no own press) and a decline settle still', () => {
    render(
      <>
        <Probe gateId="gate-plan-seen" />
      </>,
    );
    act(() => announceGateStateDecided('gate-plan-seen', 'approved'));
    expect(settle()).toBe('none');
    act(() => announceGateStateDecided('gate-plan-declined', 'declined', true));
    cleanup();
    render(<Probe gateId="gate-plan-declined" />);
    expect(settle()).toBe('none');
  });
});

describe('useLandingTimeout — the ceiling every landing clears at', () => {
  function Timer({
    active,
    onDone,
    landingKey,
  }: {
    active: boolean;
    onDone: () => void;
    landingKey?: string;
  }) {
    useLandingTimeout(active, onDone, 100, landingKey);
    return null;
  }

  it('fires once the time passes while active, and never while inactive', () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    const { rerender } = render(<Timer active={false} onDone={onDone} />);
    act(() => vi.advanceTimersByTime(500));
    expect(onDone).not.toHaveBeenCalled();

    rerender(<Timer active onDone={onDone} />);
    act(() => vi.advanceTimersByTime(99));
    expect(onDone).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('turning inactive first cancels it; a new landing key restarts it', () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    const { rerender } = render(<Timer active onDone={onDone} landingKey="queued" />);
    act(() => vi.advanceTimersByTime(60));
    rerender(<Timer active onDone={onDone} landingKey="merged" />);
    act(() => vi.advanceTimersByTime(60));
    expect(onDone).not.toHaveBeenCalled();
    rerender(<Timer active={false} onDone={onDone} landingKey="merged" />);
    act(() => vi.advanceTimersByTime(500));
    expect(onDone).not.toHaveBeenCalled();
  });
});
