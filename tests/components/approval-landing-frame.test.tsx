// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { ApprovalGateControl, type GateVerb } from '@/components/approvals/ApprovalGateControl';
import { APPROVAL_LANDING_HOLD_MS } from '@/lib/approvals/approvalLanding';
import type { GateRefusal } from '@/lib/approvalGates/refusals';
import type { ApprovalGateDTO, ApprovalGateKindDTO, GateDecision } from '@/lib/dto/approvalGate';

// THE APPROVE LANDS ON THE FRAME (Story MOTIR-12503; design
// `design/workbench/design-notes.md` § 46.1, § 46.3, § 46.5, § 46.6 and
// `approval-overlay--approve-lands.mock.html` panels A2–A4, K1, M1, N1).
//
// The frame is mounted under a HOST that does what the overlay does on success: re-render it
// with the decided gate the press returned. The motion is CSS; what is asserted is the
// attributes the CSS keys on — `data-approval-landed` on the frame, `data-approval-pill` on
// band 1's pill, `data-approval-record` on the decided record — and that they appear only for
// this frame's own successful Approve, and leave once the landing is over.

const AWAITING: ApprovalGateDTO = {
  id: 'gate-land',
  workItemId: 'wi-1',
  kind: 'design_result',
  subjectId: 'ev-1',
  state: 'awaiting',
  decidedById: null,
  decidedAt: null,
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

function decided(state: ApprovalGateDTO['state'], kind: ApprovalGateKindDTO = 'design_result') {
  return {
    ...AWAITING,
    kind,
    state,
    decidedById: 'user-2',
    decidedByLabel: 'Ada L.',
    decidedAt: '2026-12-03T10:00:00.000Z',
  };
}

const VERBS: GateVerb[] = [
  { decision: 'request_changes', label: 'Request changes', variant: 'secondary', confirms: false },
  { decision: 'approve', label: 'Approve', variant: 'primary', confirms: false },
];
const CHOICE_VERBS: GateVerb[] = [
  {
    decision: 'choose',
    optionId: 'opt-a',
    label: 'Option A',
    variant: 'secondary',
    confirms: false,
  },
];

/**
 * The overlay's part: decide, and on success re-render the frame with the decided gate. A
 * refusal leaves the gate as `onRefusal` says (a winner elsewhere may have decided it).
 */
function Host({
  initial = AWAITING,
  verbs = VERBS,
  answer,
}: {
  initial?: ApprovalGateDTO;
  verbs?: GateVerb[];
  answer: (
    decision: GateDecision,
  ) => Promise<{ gate: ApprovalGateDTO; refusal: GateRefusal | null }>;
}) {
  const [gate, setGate] = useState(initial);
  return (
    <ApprovalGateControl
      gate={gate}
      canDecide
      kindLabel="Design result"
      subjectMeta="version 9840d00e"
      port={<div data-testid="the-port">the subject, rendered</div>}
      verbs={verbs}
      consequence="Approving moves ACME-12 to Done."
      confirmConsequences={['records it']}
      onDecide={async (decision) => {
        const { gate: next, refusal } = await answer(decision);
        setGate(next);
        return refusal;
      }}
    />
  );
}

const frame = () => document.querySelector('[data-approval-landed]') as HTMLElement | null;
const record = () => document.querySelector('[data-approval-record]') as HTMLElement | null;
const pill = () => document.querySelector('[data-approval-pill]') as HTMLElement | null;

function reduceMotion(matches: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: matches && query === '(prefers-reduced-motion: reduce)',
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a successful Approve lands (§ 46.1)', () => {
  it('lands FULL on the decided render: the frame, band 1’s pill and the record strip', async () => {
    renderWithIntl(<Host answer={async () => ({ gate: decided('approved'), refusal: null })} />);
    expect(frame()).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    await waitFor(() => expect(frame()?.getAttribute('data-approval-landed')).toBe('full'));
    expect(pill()?.textContent).toMatch(/approved/i);
    expect(record()).toBeTruthy();
    // With motion, no held outline.
    expect(frame()?.hasAttribute('data-approval-held')).toBe(false);
  });

  it('the record’s wash ending ends the landing: the frame at rest is shipped `E` (A4)', async () => {
    renderWithIntl(<Host answer={async () => ({ gate: decided('approved'), refusal: null })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(frame()).toBeTruthy());

    // A port's own animation, or the record's ARRIVAL, bubbling up does not end it.
    fireEvent.animationEnd(screen.getByTestId('the-port'), { animationName: 'approval-band-wash' });
    fireEvent.animationEnd(record()!, { animationName: 'approval-band-arrive' });
    expect(frame()).toBeTruthy();

    fireEvent.animationEnd(record()!, { animationName: 'approval-band-wash' });
    expect(frame()).toBeNull();
    expect(pill()).toBeNull();
    expect(record()).toBeNull();
    // The decided state stays — the landing only ever decorated it.
    expect(screen.getByText(/approved/i)).toBeTruthy();
  });

  it('with no animationend at all, the landing still clears after its hold', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderWithIntl(<Host answer={async () => ({ gate: decided('approved'), refusal: null })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(frame()).toBeTruthy());

    // The landed render arrived from a promise outside any act scope: flush its passive
    // effects (the hold's timer) before moving the clock, or the timer starts after it.
    await act(async () => {});
    act(() => vi.advanceTimersByTime(APPROVAL_LANDING_HOLD_MS));
    expect(frame()).toBeNull();
  });

  it('a choice answered lands QUIET (K1): the record washes, the pill takes no pop', async () => {
    renderWithIntl(
      <Host
        initial={{ ...AWAITING, kind: 'decision_choice' }}
        verbs={CHOICE_VERBS}
        answer={async () => ({ gate: decided('approved', 'decision_choice'), refusal: null })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Option A' }));
    await waitFor(() => expect(frame()?.getAttribute('data-approval-landed')).toBe('quiet'));
  });
});

describe('reduced motion (§ 46.6, M1)', () => {
  it('the frame paints `E` with the record’s held outline, removed after 1200 ms', async () => {
    reduceMotion(true);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderWithIntl(<Host answer={async () => ({ gate: decided('approved'), refusal: null })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(frame()?.hasAttribute('data-approval-held')).toBe(true));

    // The landed render arrived from a promise outside any act scope: flush its passive
    // effects (the hold's timer) before moving the clock, or the timer starts after it.
    await act(async () => {});
    act(() => vi.advanceTimersByTime(APPROVAL_LANDING_HOLD_MS));
    expect(document.querySelector('[data-approval-held]')).toBeNull();
    expect(frame()).toBeNull();
  });
});

describe('what never lands (§ 46.5, N1)', () => {
  it('Request changes reaches its record with no landing', async () => {
    renderWithIntl(
      <Host answer={async () => ({ gate: decided('changes_requested'), refusal: null })} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));
    await waitFor(() => expect(screen.getByText(/changes requested/i)).toBeTruthy());
    expect(frame()).toBeNull();
    expect(record()).toBeNull();
  });

  it('an Approve that finds the gate WITHDRAWN under it does not land', async () => {
    renderWithIntl(
      <Host
        answer={async () => ({
          gate: {
            ...decided('superseded'),
            supersededCause: 'withdrawn',
            decidedById: null,
            decidedByLabel: null,
          },
          refusal: null,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await act(async () => {});
    expect(frame()).toBeNull();
    expect(pill()).toBeNull();
    expect(record()).toBeNull();
  });

  it('a refusal — already decided, even by a winner who ALSO approved — does not land', async () => {
    renderWithIntl(
      <Host
        answer={async () => ({
          gate: decided('approved'),
          refusal: { tag: 'APPROVAL_GATE_ALREADY_DECIDED' } as GateRefusal,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.getAllByText(/approved/i).length).toBeGreaterThan(0));
    await act(async () => {});
    expect(frame()).toBeNull();
  });

  it('a send that THROWS does not land', async () => {
    renderWithIntl(
      <Host
        answer={async () => {
          throw new Error('network');
        }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await act(async () => {});
    expect(frame()).toBeNull();
  });

  it('a press still IN FLIGHT shows the pending phase and no landing (A2)', async () => {
    renderWithIntl(<Host answer={() => new Promise(() => {})} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.getByText(/recording/i)).toBeTruthy());
    expect(frame()).toBeNull();
    expect(pill()).toBeNull();
  });

  it('a gate already approved when the frame mounts paints still — and so does a remount', () => {
    const view = renderWithIntl(
      <Host
        initial={decided('approved')}
        answer={async () => ({ gate: AWAITING, refusal: null })}
      />,
    );
    expect(frame()).toBeNull();
    view.unmount();
    renderWithIntl(
      <Host
        initial={decided('approved')}
        answer={async () => ({ gate: AWAITING, refusal: null })}
      />,
    );
    expect(frame()).toBeNull();
  });

  it('an approve whose gate does not turn approved (a re-asked merge) has nothing to land on', async () => {
    renderWithIntl(<Host answer={async () => ({ gate: AWAITING, refusal: null })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await act(async () => {});
    expect(frame()).toBeNull();
  });
});
