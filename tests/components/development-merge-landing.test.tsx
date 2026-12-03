// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import en from '@/messages/en.json';
import { DevelopmentSectionBody } from '@/components/github/DevelopmentSection';
import {
  MergeOutcomeProvider,
  rowKey,
  type RowMergeOutcome,
} from '@/components/github/MergeOutcomeSlot';
import type {
  DevelopmentGateActions,
  DevelopmentGateRead,
} from '@/components/github/DevelopmentGateFrame';
import type { ApprovalGateDTO } from '@/lib/dto/approvalGate';
import type { LinkedPullRequestDto } from '@/lib/dto/github';
import { APPROVAL_LANDING_HOLD_MS } from '@/lib/approvals/approvalLanding';
import { AWAITING_MERGE_GATE, CORE_PR, GATEWAY_PR, recordDto } from '../helpers/howToTestFixtures';

// THE APPROVE-AND-MERGE ROWS LAND (Story MOTIR-12503; design
// `design/workbench/design-notes.md` § 46.4, § 46.5 rule 6, § 46.6 and
// `approval-overlay--approve-lands.mock.html` panels P1–P3, M1). *Merging* sweeps while the
// press is in flight; each pull request this tab's press merged lands on its own row, top to
// bottom 80 ms apart; a queued row only arrives; and a merge seen rather than made here paints
// still. The motion is CSS; what is asserted is the attributes it keys on.

const { refreshSpy } = vi.hoisted(() => ({ refreshSpy: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshSpy }) }));

const pra = en.approvalGate.pullRequestApproval;
const fill = (text: string, vars: Record<string, string | number>) =>
  text.replace(/\{(\w+)\}/g, (_, key: string) => String(vars[key]));

const CORE_V = 'moooon/motir-core#131@3f2a91c0000000000000000000000000000000aa';
const GATEWAY_V = 'moooon/motir-gateway#57@aa11bb2000000000000000000000000000000000';
const AWAITING: ApprovalGateDTO = {
  ...AWAITING_MERGE_GATE,
  subjectVersion: [CORE_V, GATEWAY_V].sort().join(','),
};
const APPROVED: ApprovalGateDTO = {
  ...AWAITING,
  state: 'approved',
  decidedById: 'user-2',
  decidedByLabel: 'Ada L.',
  decidedAt: '2026-12-03T10:00:00.000Z',
  outcomeRef: 'approved',
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const rowOf = (title: string) => screen.getByText(title).closest('li')!;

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

describe('a row inside the frame’s outcomes (MergeLandingRow)', () => {
  function renderRow(pr: LinkedPullRequestDto, outcome: RowMergeOutcome | null) {
    const tree = (o: RowMergeOutcome | null, p: LinkedPullRequestDto) => {
      const body = <DevelopmentSectionBody pullRequests={[p]} itemIdentifier="ACME-12" />;
      return o ? (
        <MergeOutcomeProvider value={new Map([[rowKey(p.repo, p.number), o]])}>
          {body}
        </MergeOutcomeProvider>
      ) : (
        body
      );
    };
    const view = render(tree(outcome, pr));
    return {
      row: () => rowOf(pr.title),
      rerender: (o: RowMergeOutcome | null, p: LinkedPullRequestDto) => view.rerender(tree(o, p)),
    };
  }

  it('a merge this press made lands: the row, its stagger, its pill and its glyph', () => {
    const { row } = renderRow(CORE_PR, { kind: 'merged', landing: { staggerMs: 80 } });
    expect(row().getAttribute('data-merge-landed')).toBe('merged');
    expect(row().style.getPropertyValue('--merge-stagger')).toBe('80ms');
    expect(row().querySelector('[data-approval-pill]')?.textContent).toContain(
      en.github.development.prState.merged,
    );
    expect(row().querySelector('[data-merge-glyph]')).toBeTruthy();
    expect(row().hasAttribute('data-approval-held')).toBe(false);
  });

  it('its own wash ends it; a pill’s animation bubbling up does not', () => {
    const { row } = renderRow(CORE_PR, { kind: 'merged', landing: { staggerMs: 0 } });
    fireEvent.animationEnd(row().querySelector('[data-approval-pill]')!, {
      animationName: 'approval-band-wash',
    });
    expect(row().getAttribute('data-merge-landed')).toBe('merged');
    fireEvent.animationEnd(row(), { animationName: 'approval-pill-land' });
    expect(row().getAttribute('data-merge-landed')).toBe('merged');
    fireEvent.animationEnd(row(), { animationName: 'approval-band-wash' });
    expect(row().hasAttribute('data-merge-landed')).toBe(false);
    expect(row().style.getPropertyValue('--merge-stagger')).toBe('');
  });

  it('a queued row only ARRIVES: no pop on its Open pill, and its arrival ends it', () => {
    const { row } = renderRow(CORE_PR, { kind: 'queued', landing: { staggerMs: 0 } });
    expect(row().getAttribute('data-merge-landed')).toBe('queued');
    expect(row().querySelector('[data-approval-pill]')).toBeNull();
    const queued = row().querySelector('[data-merge-queued]')!;
    expect(queued.textContent).toContain(pra.outcome.queued);
    // An animation that is not the arrival does not end it.
    fireEvent.animationEnd(queued, { animationName: 'approval-band-wash' });
    expect(row().getAttribute('data-merge-landed')).toBe('queued');
    fireEvent.animationEnd(queued, { animationName: 'approval-band-arrive' });
    expect(row().hasAttribute('data-merge-landed')).toBe(false);
  });

  it('P3 — the queue merges it while the frame is open: that row lands MERGED, with no stagger', () => {
    const { row, rerender } = renderRow(CORE_PR, { kind: 'queued', landing: { staggerMs: 80 } });
    fireEvent.animationEnd(row().querySelector('[data-merge-queued]')!, {
      animationName: 'approval-band-arrive',
    });
    expect(row().hasAttribute('data-merge-landed')).toBe(false);

    rerender({ kind: 'queued', landing: { staggerMs: 80 } }, { ...CORE_PR, state: 'merged' });
    expect(row().getAttribute('data-merge-landed')).toBe('merged');
    expect(row().style.getPropertyValue('--merge-stagger')).toBe('0ms');
  });

  it('with no animationend, the landing clears after its hold plus its stagger', () => {
    vi.useFakeTimers();
    const { row } = renderRow(CORE_PR, { kind: 'merged', landing: { staggerMs: 80 } });
    act(() => vi.advanceTimersByTime(APPROVAL_LANDING_HOLD_MS));
    expect(row().getAttribute('data-merge-landed')).toBe('merged');
    act(() => vi.advanceTimersByTime(80));
    expect(row().hasAttribute('data-merge-landed')).toBe(false);
  });

  it('under reduced motion a merged row holds the success outline; a queued row gets none (M1)', () => {
    reduceMotion();
    const merged = renderRow(CORE_PR, { kind: 'merged', landing: { staggerMs: 0 } });
    expect(merged.row().hasAttribute('data-approval-held')).toBe(true);
    cleanup();
    const queued = renderRow(CORE_PR, { kind: 'queued', landing: { staggerMs: 0 } });
    expect(queued.row().hasAttribute('data-approval-held')).toBe(false);
  });

  it('a merge SEEN rather than made here — no landing on the outcome — paints still (§ 46.5 rule 6)', () => {
    const merged = renderRow({ ...CORE_PR, state: 'merged' }, { kind: 'merged' });
    expect(merged.row().hasAttribute('data-merge-landed')).toBe(false);
    expect(merged.row().querySelector('[data-approval-pill]')).toBeNull();
    cleanup();
    const queued = renderRow(CORE_PR, { kind: 'queued' });
    expect(queued.row().hasAttribute('data-merge-landed')).toBe(false);
    cleanup();
    const none = renderRow(CORE_PR, null);
    expect(none.row().hasAttribute('data-merge-landed')).toBe(false);
  });

  it('an animation ending on a row that is not landing changes nothing', () => {
    const { row } = renderRow(CORE_PR, null);
    fireEvent.animationEnd(row(), { animationName: 'approval-band-wash' });
    expect(row().hasAttribute('data-merge-landed')).toBe(false);
  });

  it('*Merging* carries the sheen’s hook while the press is in flight (P1)', () => {
    const { row } = renderRow(CORE_PR, { kind: 'merging' });
    expect(row().querySelector('[data-merge-pending]')?.textContent).toContain(pra.outcome.merging);
    expect(row().hasAttribute('data-merge-landed')).toBe(false);
  });
});

describe('the frame’s own press lands its rows top to bottom (P2)', () => {
  function fakeActions(overrides: Record<string, unknown>) {
    return {
      decide: vi.fn(),
      approveAndMerge: vi.fn(),
      retryMember: vi.fn(),
      ...overrides,
    } as unknown as DevelopmentGateActions;
  }

  function renderFrame(
    read: Partial<DevelopmentGateRead> & { gate: ApprovalGateDTO },
    actions: DevelopmentGateActions,
  ) {
    return render(
      <DevelopmentSectionBody
        pullRequests={[CORE_PR, GATEWAY_PR]}
        itemIdentifier="ACME-12"
        manualLinkable
        howToTest={recordDto()}
        mergeGate={{
          canDecide: true,
          routedToLabel: 'Mara S.',
          members: [],
          stamp: 'v1.stamp-on-screen',
          ...read,
        }}
        gateActions={actions}
      />,
    );
  }

  async function press() {
    fireEvent.click(screen.getByRole('button', { name: pra.verb.approveAndMerge }));
    fireEvent.click(
      screen.getByRole('button', {
        name: fill(en.approvalGate.confirm.proceed, { verb: pra.verb.approveAndMerge }),
      }),
    );
  }

  it('Merging sweeps on every row in flight; then #131 merged lands at 0 ms and #57 queued arrives at 80 ms', async () => {
    let answer!: (value: unknown) => void;
    const actions = fakeActions({
      approveAndMerge: vi.fn(() => new Promise((resolve) => (answer = resolve))),
    });
    renderFrame({ gate: AWAITING }, actions);
    await press();

    await waitFor(() => expect(document.querySelectorAll('[data-merge-pending]')).toHaveLength(2));

    await act(async () =>
      answer({
        ok: true,
        gate: APPROVED,
        members: [
          { subjectVersion: CORE_V, pullRequestId: CORE_PR.id, outcome: 'merged' },
          { subjectVersion: GATEWAY_V, pullRequestId: GATEWAY_PR.id, outcome: 'enqueued' },
        ],
      }),
    );

    await waitFor(() =>
      expect(rowOf(CORE_PR.title).getAttribute('data-merge-landed')).toBe('merged'),
    );
    expect(rowOf(CORE_PR.title).style.getPropertyValue('--merge-stagger')).toBe('0ms');
    expect(rowOf(GATEWAY_PR.title).getAttribute('data-merge-landed')).toBe('queued');
    expect(rowOf(GATEWAY_PR.title).style.getPropertyValue('--merge-stagger')).toBe('80ms');
    expect(document.querySelector('[data-merge-pending]')).toBeNull();
    // …and the frame itself lands the approval.
    expect(document.querySelector('[data-approval-landed="full"]')).toBeTruthy();
  });

  it('a refused row gets no motion — the sheen simply stops', async () => {
    const actions = fakeActions({
      approveAndMerge: vi.fn().mockResolvedValue({
        ok: true,
        gate: APPROVED,
        members: [
          { subjectVersion: CORE_V, pullRequestId: CORE_PR.id, outcome: 'merged' },
          {
            subjectVersion: GATEWAY_V,
            pullRequestId: GATEWAY_PR.id,
            outcome: 'refused',
            refusal: { tag: 'MERGE_CONFLICT' },
          },
        ],
      }),
    });
    renderFrame({ gate: AWAITING }, actions);
    await press();

    await waitFor(() =>
      expect(rowOf(CORE_PR.title).getAttribute('data-merge-landed')).toBe('merged'),
    );
    expect(rowOf(GATEWAY_PR.title).hasAttribute('data-merge-landed')).toBe(false);
  });

  it('a Retry merge this tab pressed that merges lands that row alone, with no stagger', async () => {
    const actions = fakeActions({
      approveAndMerge: vi.fn().mockResolvedValue({
        ok: true,
        gate: APPROVED,
        members: [
          { subjectVersion: CORE_V, pullRequestId: CORE_PR.id, outcome: 'merged' },
          {
            subjectVersion: GATEWAY_V,
            pullRequestId: GATEWAY_PR.id,
            outcome: 'refused',
            refusal: { tag: 'MERGE_CONFLICT' },
          },
        ],
      }),
      retryMember: vi.fn().mockResolvedValue({
        ok: true,
        member: { subjectVersion: GATEWAY_V, pullRequestId: GATEWAY_PR.id, outcome: 'merged' },
      }),
    });
    renderFrame({ gate: AWAITING }, actions);
    await press();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: pra.outcome.retry })).toBeTruthy(),
    );

    fireEvent.click(screen.getByRole('button', { name: pra.outcome.retry }));

    await waitFor(() =>
      expect(rowOf(GATEWAY_PR.title).getAttribute('data-merge-landed')).toBe('merged'),
    );
    expect(rowOf(GATEWAY_PR.title).style.getPropertyValue('--merge-stagger')).toBe('0ms');
  });

  it('a Retry merge that is QUEUED arrives; one REFUSED again lands nothing', async () => {
    const pressed = {
      ok: true,
      gate: APPROVED,
      members: [
        {
          subjectVersion: CORE_V,
          pullRequestId: CORE_PR.id,
          outcome: 'refused',
          refusal: { tag: 'MERGE_CONFLICT' },
        },
        {
          subjectVersion: GATEWAY_V,
          pullRequestId: GATEWAY_PR.id,
          outcome: 'refused',
          refusal: { tag: 'MERGE_CONFLICT' },
        },
      ],
    };
    const retryMember = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        member: { subjectVersion: CORE_V, pullRequestId: CORE_PR.id, outcome: 'enqueued' },
      })
      .mockResolvedValueOnce({ ok: false, refusal: { tag: 'MERGE_CONFLICT' } });
    renderFrame(
      { gate: AWAITING },
      fakeActions({ approveAndMerge: vi.fn().mockResolvedValue(pressed), retryMember }),
    );
    await press();
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: pra.outcome.retry })).toHaveLength(2),
    );

    fireEvent.click(screen.getAllByRole('button', { name: pra.outcome.retry })[0]!);
    await waitFor(() =>
      expect(rowOf(CORE_PR.title).getAttribute('data-merge-landed')).toBe('queued'),
    );

    fireEvent.click(screen.getByRole('button', { name: pra.outcome.retry }));
    await waitFor(() => expect(retryMember).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(rowOf(GATEWAY_PR.title).hasAttribute('data-merge-landed')).toBe(false);
  });

  it('rows merged or queued BEFORE the frame mounted paint still', () => {
    renderFrame(
      {
        gate: APPROVED,
        members: [
          {
            subjectVersion: GATEWAY_V,
            pullRequestId: GATEWAY_PR.id,
            queued: true,
            retryable: false,
            exit: null,
            exitAtApprovedHead: false,
            requeueable: false,
            refusal: null,
            retryDecidesGateId: null,
          },
        ],
      },
      fakeActions({}),
    );
    expect(screen.getByText(pra.outcome.queued)).toBeTruthy();
    expect(document.querySelector('[data-merge-landed]')).toBeNull();
    expect(document.querySelector('[data-approval-landed]')).toBeNull();
  });
});
