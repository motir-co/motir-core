// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useStatusHeld } from '@/components/issues/useStatusHeld';
import type { HeldTransitionDTO } from '@/lib/dto/approvalGate';
import type { WorkflowStatusDto } from '@/lib/dto/workflows';
import type { PlanHeldByPlanDTO, PlanHoldDTO } from '@/lib/dto/plans';

// The status control's HELD state (Story MOTIR-4887 · MOTIR-5528 · MOTIR-5530's
// coverage floor) — seeded from the read, folded forward by a refusal and a move,
// and REPLACED when a new read arrives (the quick view moving to another item).

const statuses: WorkflowStatusDto[] = [
  {
    id: 's1',
    projectId: 'p',
    key: 'in_review',
    label: 'In Review',
    category: 'in_progress',
    color: null,
    position: 'a0',
    isInitial: true,
  },
  {
    id: 's2',
    projectId: 'p',
    key: 'approved',
    label: 'Approved',
    category: 'in_progress',
    color: null,
    position: 'a1',
    isInitial: false,
  },
  {
    id: 's3',
    projectId: 'p',
    key: 'done',
    label: 'Done',
    category: 'done',
    color: null,
    position: 'a2',
    isInitial: false,
  },
];

const held = (over: Partial<HeldTransitionDTO>): HeldTransitionDTO => ({
  statusKey: 'done',
  statusLabel: 'Done',
  waitingOn: 'decision',
  kind: 'design_result',
  gateId: 'g1',
  canDecide: true,
  routedToLabel: 'Ada',
  ...over,
});

describe('useStatusHeld', () => {
  it('seeds its lines from the read, and an undefined read holds nothing', () => {
    const { result } = renderHook(() => useStatusHeld([held({})], statuses));
    expect(result.current.lines).toEqual([
      expect.objectContaining({ statusKey: 'done', gateRaised: true, canDecide: true }),
    ]);
    expect(result.current.held).toEqual([{ statusKey: 'done', waitingOn: 'decision' }]);

    const empty = renderHook(() => useStatusHeld(undefined, statuses));
    expect(empty.result.current.lines).toEqual([]);
  });

  it('a refusal adds (or replaces) that status’s line, labelled from the workflow; a move drops it', () => {
    const { result } = renderHook(() => useStatusHeld([held({})], statuses));

    act(() =>
      result.current.onRefused('approved', {
        itemKey: 'PROD-1',
        kind: 'pull_request_approval',
        waitingOn: 'decision',
        gateRaised: false,
        canDecide: false,
        routedToLabel: null,
      }),
    );
    expect(result.current.lines.map((l) => [l.statusKey, l.statusLabel, l.gateRaised])).toEqual([
      ['done', 'Done', true],
      ['approved', 'Approved', false],
    ]);

    // An unknown key labels itself rather than rendering blank.
    act(() =>
      result.current.onRefused('shipped', {
        itemKey: 'PROD-1',
        kind: 'design_result',
        waitingOn: 'merge',
        gateRaised: true,
        canDecide: false,
        routedToLabel: null,
      }),
    );
    expect(result.current.lines.at(-1)).toMatchObject({
      statusKey: 'shipped',
      statusLabel: 'shipped',
    });

    act(() => result.current.onMoved('done'));
    expect(result.current.lines.map((l) => l.statusKey)).toEqual(['approved', 'shipped']);
  });

  it('a NEW read replaces the folded state rather than being ignored', () => {
    const first = [held({})];
    const { result, rerender } = renderHook(({ read }) => useStatusHeld(read, statuses), {
      initialProps: { read: first },
    });
    act(() => result.current.onMoved('done'));
    expect(result.current.lines).toEqual([]);

    // Same array identity → nothing resets.
    rerender({ read: first });
    expect(result.current.lines).toEqual([]);

    // A new read (another item, or a fresh server render) → its lines.
    rerender({ read: [held({ statusKey: 'approved', statusLabel: 'Approved', gateId: null })] });
    expect(result.current.lines).toEqual([
      expect.objectContaining({ statusKey: 'approved', gateRaised: false }),
    ]);
  });

  it('never shows a line for the status the card ALREADY has, whatever moved it', () => {
    const read = [held({}), held({ statusKey: 'approved', statusLabel: 'Approved' })];
    const { result, rerender } = renderHook(({ status }) => useStatusHeld(read, statuses, status), {
      initialProps: { status: 'in_review' },
    });
    expect(result.current.lines.map((l) => l.statusKey)).toEqual(['done', 'approved']);

    // An approval repaints the page to Done in place — no call through the hook.
    rerender({ status: 'done' });
    expect(result.current.lines.map((l) => l.statusKey)).toEqual(['approved']);
    expect(result.current.held).toEqual([{ statusKey: 'approved', waitingOn: 'decision' }]);
  });

  // ── A PLAN HOLD (Story MOTIR-6017 · MOTIR-6267) ─────────────────────────────
  const withPlanning: WorkflowStatusDto[] = [
    { ...statuses[0]!, id: 's0', key: 'planning', label: 'Planning', category: 'todo' },
    ...statuses,
  ];
  const hold = (over: Partial<PlanHeldByPlanDTO> = {}): PlanHeldByPlanDTO => ({
    kind: 'plan',
    itemKey: 'PROD-1',
    workItemId: 'wi_1',
    planId: 'pln_1',
    planStatus: 'planned',
    stoppedWayOn: null,
    sessionId: 'pcs_1',
    anchorKey: 'PROD-1',
    ...over,
  });

  it('a plan hold locks EVERY option but the current one, tagged as the plan’s', () => {
    const { result } = renderHook(() =>
      useStatusHeld([held({})], withPlanning, 'planning', hold()),
    );
    expect(result.current.plan).toMatchObject({ planId: 'pln_1' });
    expect(result.current.held).toEqual([
      { statusKey: 'in_review', waitingOn: 'plan' },
      { statusKey: 'approved', waitingOn: 'plan' },
      { statusKey: 'done', waitingOn: 'plan' },
    ]);
    // The gate's own line is still there, for the notice to say beneath the plan.
    expect(result.current.lines.map((l) => l.statusKey)).toEqual(['done']);
  });

  it('no plan hold → no plan, and only the gate’s own locks', () => {
    const { result } = renderHook(() => useStatusHeld([held({})], withPlanning, 'planning', null));
    expect(result.current.plan).toBeNull();
    expect(result.current.held).toEqual([{ statusKey: 'done', waitingOn: 'decision' }]);

    const bare = renderHook(() => useStatusHeld(undefined, withPlanning, 'planning'));
    expect(bare.result.current.plan).toBeNull();
    expect(bare.result.current.held).toEqual([]);
  });

  it('a PLAN_TARGET_HELD refusal folds the plan in; a move that went through drops it', () => {
    const { result } = renderHook(() => useStatusHeld(undefined, withPlanning, 'planning', null));
    act(() => result.current.onPlanHeldRefused(hold({ planStatus: 'generating' })));
    expect(result.current.plan).toMatchObject({ planStatus: 'generating' });
    expect(result.current.held).toHaveLength(3);

    act(() => result.current.onMoved('in_review'));
    expect(result.current.plan).toBeNull();
    expect(result.current.held).toEqual([]);
  });

  // Bug MOTIR-13462 — the way on can change with nothing else in the hold moving: a closed
  // conversation can no longer be resumed.
  it('a newer read whose only change is how a stopped plan is finished replaces the folded plan', () => {
    const { result, rerender } = renderHook(
      ({ read }) => useStatusHeld(undefined, withPlanning, 'planning', read),
      { initialProps: { read: hold({ planStatus: 'stopped', stoppedWayOn: 'resume' }) } },
    );
    act(() =>
      result.current.onPlanHeldRefused(hold({ planStatus: 'stopped', stoppedWayOn: 'resume' })),
    );
    rerender({ read: hold({ planStatus: 'stopped', stoppedWayOn: 'discard' }) });
    expect(result.current.plan).toMatchObject({ stoppedWayOn: 'discard' });
  });

  it('the hold drops at READ time once the card is no longer at Planning, whatever moved it', () => {
    const { result, rerender } = renderHook(
      ({ status }) => useStatusHeld(undefined, withPlanning, status, hold()),
      { initialProps: { status: 'planning' } },
    );
    expect(result.current.plan).not.toBeNull();

    rerender({ status: 'in_review' });
    expect(result.current.plan).toBeNull();
    expect(result.current.held).toEqual([]);
  });

  it('a refusal while the page still shows an OLDER status stands there, until the card shows anything else', () => {
    // The plan took the card after render: the server says Planning, the page says In Review.
    const { result, rerender } = renderHook(
      ({ status }) => useStatusHeld(undefined, withPlanning, status, null),
      { initialProps: { status: 'in_review' } },
    );
    act(() => result.current.onPlanHeldRefused(hold()));
    expect(result.current.plan).toMatchObject({ planId: 'pln_1' });
    expect(result.current.held.map((h) => h.statusKey)).toEqual(['planning', 'approved', 'done']);

    rerender({ status: 'done' });
    expect(result.current.plan).toBeNull();
  });

  it('a NEW read of the plan replaces the folded one', () => {
    const { result, rerender } = renderHook(
      ({ plan }) => useStatusHeld(undefined, withPlanning, 'planning', plan),
      { initialProps: { plan: null as PlanHoldDTO | null } },
    );
    expect(result.current.plan).toBeNull();
    rerender({ plan: hold({ planStatus: 'stale' }) });
    expect(result.current.plan).toMatchObject({ planStatus: 'stale' });
    rerender({ plan: null });
    expect(result.current.plan).toBeNull();
  });

  // ── The story gate's top-up (Story MOTIR-6017 · MOTIR-6269's coverage floor) ──

  it('a plan with NO session and NO anchor is still a distinct read — the null fields sign too', () => {
    const { result, rerender } = renderHook(
      ({ plan }) => useStatusHeld(undefined, withPlanning, 'planning', plan),
      { initialProps: { plan: hold() } },
    );
    expect(result.current.plan).toMatchObject({ sessionId: 'pcs_1' });
    // Only the session and the anchor change: a new read all the same.
    rerender({ plan: hold({ sessionId: null, anchorKey: null }) });
    expect(result.current.plan).toMatchObject({ sessionId: null, anchorKey: null });
  });

  it('a gate read with no gate row and no routed-to label signs as its own read', () => {
    const bare = held({ gateId: null, routedToLabel: null });
    const { result, rerender } = renderHook(({ read }) => useStatusHeld(read, statuses), {
      initialProps: { read: [bare] },
    });
    act(() => result.current.onMoved('done'));
    expect(result.current.lines).toEqual([]);
    // Same CONTENT, fresh identity → nothing resets.
    rerender({ read: [{ ...bare }] });
    expect(result.current.lines).toEqual([]);
  });

  it('a refusal with no current status stands until a move; a move INTO Planning keeps the plan', () => {
    const { result } = renderHook(() => useStatusHeld(undefined, withPlanning));
    act(() => result.current.onPlanHeldRefused(hold()));
    expect(result.current.plan).toMatchObject({ planId: 'pln_1' });

    // Arriving at Planning is not leaving it — the hold is about leaving.
    act(() => result.current.onMoved('planning'));
    expect(result.current.plan).toMatchObject({ planId: 'pln_1' });

    act(() => result.current.onMoved('in_review'));
    expect(result.current.plan).toBeNull();
  });
});

// ── MOTIR-6676 — a MARK holds every status outside the done category ──────────

const markStatuses: WorkflowStatusDto[] = [
  ...statuses,
  {
    id: 's4',
    projectId: 'p',
    key: 'todo',
    label: 'To Do',
    category: 'todo',
    color: null,
    position: 'Z0',
    isInitial: false,
  },
  {
    id: 's5',
    projectId: 'p',
    key: 'cancelled',
    label: 'Cancelled',
    category: 'done',
    color: null,
    position: 'a3',
    isInitial: false,
  },
  // A custom done-category status is finished too — moving to it is not a reopen.
  {
    id: 's6',
    projectId: 'p',
    key: 'shipped',
    label: 'Shipped',
    category: 'done',
    color: null,
    position: 'a4',
    isInitial: false,
  },
];

const heldKeys = (h: { statusKey: string; waitingOn: string }[]) =>
  h.map((x) => `${x.statusKey}:${x.waitingOn}`);

describe('useStatusHeld — the mark (MOTIR-6676)', () => {
  it('a marked done card holds every non-done status; Cancelled and a custom done status stay free', () => {
    const { result } = renderHook(() =>
      useStatusHeld(undefined, markStatuses, 'done', null, 'outdated'),
    );
    expect(result.current.mark).toEqual({ mark: 'outdated', refused: false });
    expect(heldKeys(result.current.held)).toEqual(['in_review:mark', 'approved:mark', 'todo:mark']);
  });

  it('on a marked cancelled card, Done is selectable', () => {
    const { result } = renderHook(() =>
      useStatusHeld(undefined, markStatuses, 'cancelled', null, 'deprecated'),
    );
    expect(result.current.held.map((h) => h.statusKey)).not.toContain('done');
  });

  it('clearing the mark lifts the hold with no new read', () => {
    const { result, rerender } = renderHook(
      ({ mark }: { mark: 'outdated' | null }) =>
        useStatusHeld(undefined, markStatuses, 'done', null, mark),
      { initialProps: { mark: 'outdated' as 'outdated' | null } },
    );
    expect(result.current.held).toHaveLength(3);
    rerender({ mark: null });
    expect(result.current.mark).toBeNull();
    expect(result.current.held).toEqual([]);
  });

  it('a mark AND an awaiting gate: both show, the shared status tagged by the mark', () => {
    const { result } = renderHook(() =>
      useStatusHeld(
        [held({ statusKey: 'approved', statusLabel: 'Approved' })],
        markStatuses,
        'done',
        null,
        'outdated',
      ),
    );
    expect(result.current.mark).not.toBeNull();
    expect(result.current.lines).toHaveLength(1);
    expect(heldKeys(result.current.held).filter((k) => k.startsWith('approved'))).toEqual([
      'approved:mark',
    ]);
  });

  it('a gate on a done-category status still holds by its own reason beside the mark', () => {
    const { result } = renderHook(() =>
      useStatusHeld(
        [held({ statusKey: 'shipped', statusLabel: 'Shipped' })],
        markStatuses,
        'done',
        null,
        'outdated',
      ),
    );
    expect(heldKeys(result.current.held)).toContain('shipped:decision');
  });

  it('a MARKED_CARD_CANNOT_REOPEN refusal folds the mark in as refused; a move drops it', () => {
    const { result } = renderHook(() => useStatusHeld(undefined, markStatuses, 'done'));
    expect(result.current.mark).toBeNull();
    act(() => result.current.onMarkRefused('deprecated'));
    expect(result.current.mark).toEqual({ mark: 'deprecated', refused: true });
    expect(heldKeys(result.current.held)).toContain('todo:mark');
    act(() => result.current.onMoved('cancelled'));
    expect(result.current.mark).toBeNull();
  });

  it('a refused mark stands only while the card shows the status it was refused at', () => {
    const { result, rerender } = renderHook(
      ({ current }: { current: string }) => useStatusHeld(undefined, markStatuses, current),
      { initialProps: { current: 'done' } },
    );
    act(() => result.current.onMarkRefused('outdated'));
    expect(result.current.mark).not.toBeNull();
    rerender({ current: 'cancelled' });
    expect(result.current.mark).toBeNull();
  });

  it('the card’s own mark changing is the newer word — a refusal drops', () => {
    const { result, rerender } = renderHook(
      ({ mark }: { mark: 'outdated' | null }) =>
        useStatusHeld(undefined, markStatuses, 'done', null, mark),
      { initialProps: { mark: null as 'outdated' | null } },
    );
    act(() => result.current.onMarkRefused('deprecated'));
    expect(result.current.mark).toEqual({ mark: 'deprecated', refused: true });
    rerender({ mark: 'outdated' });
    expect(result.current.mark).toEqual({ mark: 'outdated', refused: false });
    rerender({ mark: null });
    expect(result.current.mark).toBeNull();
  });

  it('a new read drops a folded refusal', () => {
    const { result, rerender } = renderHook(
      ({ read }: { read: HeldTransitionDTO[] }) => useStatusHeld(read, markStatuses, 'done'),
      { initialProps: { read: [] as HeldTransitionDTO[] } },
    );
    act(() => result.current.onMarkRefused('outdated'));
    rerender({ read: [held({ statusKey: 'shipped', statusLabel: 'Shipped' })] });
    expect(result.current.mark).toBeNull();
  });

  it('a plan hold still locks everything, tagged as the plan’s', () => {
    const { result } = renderHook(() =>
      useStatusHeld(
        undefined,
        markStatuses,
        'planning',
        {
          kind: 'plan',
          itemKey: 'PROD-1',
          workItemId: 'wi_1',
          planId: 'pln_1',
          planStatus: 'planned',
          stoppedWayOn: null,
          sessionId: 'pcs_1',
          anchorKey: 'PROD-1',
        },
        'outdated',
      ),
    );
    expect(result.current.held.every((h) => h.waitingOn === 'plan')).toBe(true);
  });
});
