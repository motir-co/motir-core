// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import en from '@/messages/en.json';
import type {
  ApprovalGateDTO,
  ApprovalGateKindDTO,
  ApprovalQueueRowDto,
  PlanApprovalSubjectSummaryDTO,
} from '@/lib/dto/approvalGate';

// THE ROW'S SETTLE (Story MOTIR-12503; design `design/workbench/design-notes.md` § 46.2,
// § 46.3, § 46.5, § 46.6 and `approval-overlay--approve-lands.mock.html` panels R1, K1, M1,
// N1). The Waiting on you row plays its settle ONCE, when the overlay closes over this tab's
// own approval — or at once for Mark done, pressed on the row itself — and never for a
// decision seen elsewhere. The motion is CSS; what is asserted is `data-approval-settled`
// (and the held outline under reduced motion), and that the row still ends on its existing
// pill.

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh }),
  usePathname: () => '/workbench',
  useSearchParams: () => new URLSearchParams('tab=approvals'),
}));
vi.mock('@/lib/navigation/shallowUrl', () => ({ shallowPush: vi.fn(), shallowReplace: vi.fn() }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
const { decideApprovalGateAction } = vi.hoisted(() => ({ decideApprovalGateAction: vi.fn() }));
vi.mock('@/app/(authed)/items/[key]/approvalGateActions', () => ({
  decideApprovalGateAction,
  approveAndMergeAction: vi.fn(),
  retryApproveAndMergeMemberAction: vi.fn(),
}));

const { ApprovalRow } = await import('@/components/approvals/ApprovalRow');
const { announceGateDecided, announceGateStateDecided, coverApprovalRows } =
  await import('@/lib/approvals/decidedGates');
const { APPROVAL_LANDING_HOLD_MS } = await import('@/lib/approvals/approvalLanding');

let seq = 0;
function waiting(kind: ApprovalGateKindDTO = 'design_result'): ApprovalQueueRowDto {
  seq += 1;
  return {
    // A fresh gate per test: the decided-gates store is page-global.
    gateId: `gate-settle-${seq}`,
    kind,
    state: 'awaiting',
    canDecide: true,
    routedToName: 'Mara S.',
    waitingSince: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    workItem: {
      id: 'wi-31',
      key: 31,
      identifier: 'ACME-31',
      title: 'Ship the export',
      kind: 'task',
      type: kind === 'manual_work' ? 'manual' : 'design',
    },
    subject:
      kind === 'manual_work'
        ? { kind: 'manual_work', todos: null, stamp: 'v1.row-stamp' }
        : ({ kind: 'design_result' } as ApprovalQueueRowDto['subject']),
  } as ApprovalQueueRowDto;
}

function planRow(): ApprovalQueueRowDto {
  seq += 1;
  const subject: PlanApprovalSubjectSummaryDTO = {
    kind: 'plan_approval',
    planId: 'plan-41',
    sessionId: 'session-41',
    sessionHasTurns: true,
    title: 'Gate plan approval like every other approval',
    projectName: 'Motir',
    targets: [{ key: 'MOTIR-6010', title: 'Refine AI planning' }],
    proposalCount: 6,
    author: { source: 'native', harness: null, origin: 'user' },
    held: null,
    approving: false,
  };
  return {
    gateId: `gate-settle-plan-${seq}`,
    kind: 'plan_approval',
    state: 'awaiting',
    canDecide: true,
    routedToName: 'Yue',
    waitingSince: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    workItem: null,
    subject,
  };
}

function approved(row: ApprovalQueueRowDto): ApprovalGateDTO {
  return {
    id: row.gateId,
    workItemId: 'wi-31',
    kind: row.kind,
    subjectId: 'subject-1',
    state: 'approved',
    decidedById: 'user-2',
    decidedAt: '2026-12-03T10:00:00.000Z',
    noteMd: null,
    supersededCause: null,
    subjectVersion: 'v1',
    decidedByLabel: 'Ada L.',
    routedToId: 'user-2',
    decidedUnderAuthority: null,
    decisionSource: null,
    outcomeRef: 'done',
    confirmedRecord: null,
    refusalVerdict: null,
    offersRefusalVerdict: false,
    replanOwed: null,
    chosenOption: null,
    createdAt: '2026-12-03T09:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
  };
}

const rowEl = (row: ApprovalQueueRowDto) => screen.getByTestId(`approval-row-${row.gateId}`);

function reduceMotion() {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: query === '(prefers-reduced-motion: reduce)',
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

beforeEach(() => {
  decideApprovalGateAction.mockReset();
  refresh.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the row settles when the overlay closes over this tab’s own Approve (R1)', () => {
  it('settled under the overlay it is still; as the overlay closes it plays the FULL settle once', () => {
    const row = waiting();
    renderWithIntl(<ApprovalRow record={{ section: 'awaiting', row }} routedToReader />);
    const uncover = coverApprovalRows('approval-overlay');

    act(() => announceGateDecided({ gate: approved(row), filesKept: null, ownPress: true }));
    // Settled to its pill under the overlay — and not playing where nobody sees it.
    expect(rowEl(row).querySelector('[data-approval-pill]')?.textContent).toBe(
      en.approvalGate.state.approved,
    );
    expect(rowEl(row).hasAttribute('data-approval-settled')).toBe(false);

    act(() => uncover());
    expect(rowEl(row).getAttribute('data-approval-settled')).toBe('full');
    expect(rowEl(row).hasAttribute('data-approval-held')).toBe(false);

    // The pill's pop bubbling up does not end it; the row's own wash does.
    fireEvent.animationEnd(rowEl(row).querySelector('[data-approval-pill]')!, {
      animationName: 'approval-band-wash',
    });
    expect(rowEl(row).getAttribute('data-approval-settled')).toBe('full');
    fireEvent.animationEnd(rowEl(row), { animationName: 'approval-pill-land' });
    expect(rowEl(row).getAttribute('data-approval-settled')).toBe('full');
    fireEvent.animationEnd(rowEl(row), { animationName: 'approval-band-wash' });
    expect(rowEl(row).hasAttribute('data-approval-settled')).toBe(false);
    // …and it ends on its existing pill.
    expect(rowEl(row).querySelector('[data-approval-pill]')?.textContent).toBe(
      en.approvalGate.state.approved,
    );
  });

  it('a remount after the settle played does not play it again', () => {
    const row = waiting();
    const view = renderWithIntl(<ApprovalRow record={{ section: 'awaiting', row }} />);
    act(() => announceGateDecided({ gate: approved(row), filesKept: null, ownPress: true }));
    fireEvent.animationEnd(rowEl(row), { animationName: 'approval-band-wash' });
    view.unmount();

    renderWithIntl(<ApprovalRow record={{ section: 'awaiting', row }} />);
    expect(rowEl(row).hasAttribute('data-approval-settled')).toBe(false);
  });

  it('under reduced motion it holds the success outline for 1200 ms instead (M1)', () => {
    reduceMotion();
    vi.useFakeTimers();
    const row = waiting();
    renderWithIntl(<ApprovalRow record={{ section: 'awaiting', row }} />);

    act(() => announceGateDecided({ gate: approved(row), filesKept: null, ownPress: true }));
    expect(rowEl(row).hasAttribute('data-approval-held')).toBe(true);

    act(() => vi.advanceTimersByTime(APPROVAL_LANDING_HOLD_MS));
    expect(rowEl(row).hasAttribute('data-approval-held')).toBe(false);
    expect(rowEl(row).hasAttribute('data-approval-settled')).toBe(false);
  });
});

describe('Mark done on the row lands QUIET, at once (K1)', () => {
  it('the press settles the row to *Marked done* and plays the quiet settle', async () => {
    const row = waiting('manual_work');
    decideApprovalGateAction.mockResolvedValue({
      ok: true,
      gate: approved(row),
      filesKept: null,
      statusWritten: 'done',
    });
    renderWithIntl(<ApprovalRow record={{ section: 'awaiting', row }} routedToReader />);

    fireEvent.click(screen.getByRole('button', { name: en.workbench.approvals.markDone }));

    await waitFor(() => expect(rowEl(row).getAttribute('data-approval-settled')).toBe('quiet'));
    expect(screen.getByText(en.approvalGate.manualWork.state.markedDone)).toBeTruthy();
  });

  it('a refused Mark done settles nothing and plays nothing', async () => {
    const row = waiting('manual_work');
    decideApprovalGateAction.mockResolvedValue({
      ok: false,
      refusal: { tag: 'APPROVAL_GATE_ALREADY_DECIDED' },
    });
    renderWithIntl(<ApprovalRow record={{ section: 'awaiting', row }} routedToReader />);

    fireEvent.click(screen.getByRole('button', { name: en.workbench.approvals.markDone }));
    await act(async () => {});
    expect(rowEl(row).hasAttribute('data-approval-settled')).toBe(false);
  });
});

describe('what never settles (N1)', () => {
  it('a decision seen ELSEWHERE settles to its pill, still', () => {
    const row = waiting();
    renderWithIntl(<ApprovalRow record={{ section: 'awaiting', row }} />);
    act(() => announceGateDecided({ gate: approved(row), filesKept: null }));
    expect(rowEl(row).querySelector('[data-approval-pill]')).toBeTruthy();
    expect(rowEl(row).hasAttribute('data-approval-settled')).toBe(false);
  });

  it('this tab’s own press on a gate that came back WITHDRAWN settles still', () => {
    const row = waiting();
    renderWithIntl(<ApprovalRow record={{ section: 'awaiting', row }} />);
    act(() =>
      announceGateDecided({
        gate: {
          ...approved(row),
          state: 'superseded',
          supersededCause: 'withdrawn',
          decidedById: null,
          decidedByLabel: null,
        },
        filesKept: null,
        ownPress: true,
      }),
    );
    expect(rowEl(row).hasAttribute('data-approval-settled')).toBe(false);
    expect(rowEl(row).hasAttribute('data-approval-held')).toBe(false);
  });

  it('a row already decided on load (the room’s own records) paints still', () => {
    const row = waiting();
    renderWithIntl(
      <ApprovalRow
        record={
          {
            section: 'decided',
            row: { ...row, state: 'approved', decidedAt: '2026-12-03T10:00:00.000Z' },
          } as never
        }
      />,
    );
    expect(rowEl(row).hasAttribute('data-approval-settled')).toBe(false);
  });
});

describe('a PLAN’s row (§ 46.3, full)', () => {
  it('this tab’s own plan approve settles it as the planning surface closes', () => {
    const row = planRow();
    renderWithIntl(<ApprovalRow record={{ section: 'awaiting', row }} />);
    const uncover = coverApprovalRows('planning-workspace');

    act(() => announceGateStateDecided(row.gateId, 'approved', true));
    expect(rowEl(row).hasAttribute('data-approval-settled')).toBe(false);

    act(() => uncover());
    expect(rowEl(row).getAttribute('data-approval-settled')).toBe('full');
    expect(rowEl(row).querySelector('[data-approval-pill]')).toBeTruthy();
  });
});
