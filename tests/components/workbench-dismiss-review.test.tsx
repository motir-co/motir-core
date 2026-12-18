// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import type { FixDetailDto, WorkItemFixReasonDto } from '@/lib/dto/fixReason';
import type { HomeWorkItemRowDto } from '@/lib/dto/home';
import type { OpenRepairRunDto } from '@/lib/dto/workItemRepair';
import type { WorkflowDto } from '@/lib/dto/workflows';

// DISMISS THE REVIEW ON A TO FIX ROW (MOTIR-12999; `design/workbench/design-notes.md` § 46,
// W1–W8): who sees the control and on which rows, what a press opens, what a submitted
// reason does and each refusal. The server's side (who may, at which version) is
// `tests/services/homeServiceToFix.test.ts`.

const push = vi.fn();
const reread = vi.fn();
const toast = vi.fn();
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), prefetch: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/workbench',
  useSearchParams: () => new URLSearchParams(),
}));

import { WorkbenchList } from '@/app/(authed)/workbench/_components/WorkbenchList';
import { WorkbenchFixLine } from '@/app/(authed)/workbench/_components/WorkbenchFixLine';
import { toWorkbenchRowViews } from '@/app/(authed)/workbench/_components/workbenchRows';

afterEach(() => {
  cleanup();
  push.mockReset();
  reread.mockReset();
  toast.mockReset();
  vi.unstubAllGlobals();
});

const VERSION = 'motir/core#12@abc123';
const WORKFLOW = {
  statuses: [{ key: 'implemented', label: 'Implemented', category: 'in_progress' }],
} as unknown as WorkflowDto;
const dismiss = en.approvalGate.reviewPath.dismiss;

function detail(over: Partial<FixDetailDto> = {}): FixDetailDto {
  return {
    groupKey: null,
    repair: 'fix',
    check: null,
    queueReason: null,
    base: null,
    reviewerName: null,
    notePreview: 'The header row is dropped',
    gate: 'agent_review',
    reviewRef: null,
    lastHeardAt: null,
    ranByName: null,
    branch: null,
    branches: null,
    pushed: null,
    continueKey: null,
    diedReason: null,
    affected: 1,
    total: 1,
    fixing: false,
    raisedHeads: null,
    ...over,
  };
}

function row(
  identifier: string,
  reason: WorkItemFixReasonDto,
  fixDetail: FixDetailDto,
  over: Partial<HomeWorkItemRowDto> = {},
): HomeWorkItemRowDto {
  return {
    id: `wi_${identifier}`,
    kind: 'task',
    type: null,
    key: 1,
    identifier,
    title: `Title of ${identifier}`,
    status: 'implemented',
    ciState: null,
    fixReason: reason,
    fixDetail,
    priority: 'medium',
    assigneeId: 'u1',
    reporterId: 'u1',
    executor: null,
    storyPoints: null,
    estimateMinutes: null,
    updatedAt: '2026-09-27T00:00:00.000Z',
    completedAt: null,
    project: { id: 'p1', identifier: 'MOTIR', name: 'Motir' },
    viewerIsAssignee: true,
    viewerIsReporter: false,
    canContinueHosted: false,
    fixGroupKind: null,
    fixMembers: [],
    resumeState: null,
    resumeRunId: null,
    resumeMembers: [],
    groupHead: null,
    groupMembers: [],
    canFixHosted: false,
    canDismissReview: false,
    reviewVersion: null,
    repairRun: null,
    ...over,
  };
}

const MAY = { canDismissReview: true, reviewVersion: VERSION };

function list(rows: HomeWorkItemRowDto[], viewerId = 'u1') {
  return (
    <WorkbenchList
      rows={toWorkbenchRowViews(rows, WORKFLOW, [], false)}
      label="To fix"
      tab="to-fix"
      pagination={{ total: rows.length, page: 1, pageSize: 25 }}
      empty={<p>Nothing to fix</p>}
      viewerId={viewerId}
      reread={reread}
    />
  );
}

const control = (key: string) => screen.queryByTestId(`workbench-dismiss-review-${key}`);

describe('who sees Dismiss the review, and on which rows (W1–W4)', () => {
  it('a row the review agent sent back draws it, with the key in its accessible name', () => {
    render(list([row('M-1', 'changes_requested', detail(), MAY)]));
    const button = control('M-1')!;
    expect(button.textContent).toBe(dismiss.button);
    expect(button.getAttribute('aria-label')).toBe('Dismiss the review of M-1');
    // It leads the repairs slot: the command keeps the right edge.
    const slot = button.parentElement!;
    expect(slot.firstElementChild).toBe(button);
    expect(within(slot).getByText('motir fix M-1')).toBeTruthy();
    // Findings link and the command's copy button are still there.
    expect(screen.getByTestId('workbench-fix-copy-M-1')).toBeTruthy();
  });

  it('a reader who may edit but not dismiss sees none (W3)', () => {
    render(
      list([
        row('M-2', 'changes_requested', detail(), { canFixHosted: true, canDismissReview: false }),
      ]),
    );
    expect(control('M-2')).toBeNull();
  });

  it('the server naming no version draws none, whatever the flag says', () => {
    render(list([row('M-3', 'changes_requested', detail(), { canDismissReview: true })]));
    expect(control('M-3')).toBeNull();
  });

  const hosted: OpenRepairRunDto = {
    id: 'run_1',
    label: 'motir fix',
    hosted: true,
    holder: { id: 'u1', name: 'Zhu Yue' },
    byViewer: true,
    startedAt: new Date().toISOString(),
  };

  it.each<[string, HomeWorkItemRowDto]>([
    [
      "a person's Request changes",
      row(
        'A-1',
        'changes_requested',
        detail({ gate: 'pull_request_approval', repair: 'fix' }),
        MAY,
      ),
    ],
    ['red CI', row('A-2', 'ci_failed', detail({ check: 'vitest', gate: null }), MAY)],
    ['a conflict', row('A-3', 'conflicted', detail({ base: 'main', gate: null }), MAY)],
    ['an out-of-date branch', row('A-4', 'out_of_date', detail({ base: 'main', gate: null }), MAY)],
    [
      'a merge-queue failure',
      row('A-5', 'queue_failed', detail({ queueReason: 'CI_FAILURE', gate: null }), MAY),
    ],
    [
      'a dead run',
      row(
        'A-6',
        'run_died',
        detail({
          repair: 'continue',
          gate: null,
          branch: 'b',
          pushed: true,
          lastHeardAt: new Date().toISOString(),
        }),
        MAY,
      ),
    ],
    [
      'a repair already running',
      row('A-7', 'changes_requested', detail(), { ...MAY, repairRun: hosted }),
    ],
    ['a Fixing row', row('A-8', 'changes_requested', detail({ fixing: true }), MAY)],
  ])('is absent on %s', (_name, r) => {
    render(list([r]));
    expect(control(r.identifier)).toBeNull();
  });

  it('is absent on a held (Cleared) row', () => {
    render(
      <WorkbenchFixLine
        itemKey="M-9"
        reason="changes_requested"
        detail={detail()}
        held
        canDismissReview
        reviewVersion={VERSION}
      />,
    );
    expect(control('M-9')).toBeNull();
  });

  it('in Chinese the name and the toast are the design’s', () => {
    expect(zh.workbench.toFix.dismissAria).toBe('驳回 {key} 的审查');
    expect(zh.workbench.toFix.dismiss.toastTitle).toBe('审查已驳回');
    expect(zh.workbench.toFix.dismiss.toastBody).toBe(
      '{key} 已离开“待修复”。你将在相同的提交上收到审批请求。',
    );
  });
});

describe('pressing it (W5, W6)', () => {
  async function submitReason(reason = 'Out of scope for this card.') {
    fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
    await act(async () => {
      fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    });
  }

  it('opens the shipped dialog and does not open the work item', () => {
    render(list([row('M-11', 'changes_requested', detail(), MAY)]));
    fireEvent.click(control('M-11')!);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText(dismiss.title)).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
  });

  it('Cancel closes it and changes nothing', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(list([row('M-12', 'changes_requested', detail(), MAY)]));
    fireEvent.click(control('M-12')!);
    fireEvent.click(screen.getByRole('button', { name: dismiss.cancel }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reread).not.toHaveBeenCalled();
  });

  it('a submitted reason dismisses at the version the row showed, then re-reads the list', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    render(list([row('M-13', 'changes_requested', detail(), MAY)]));
    fireEvent.click(control('M-13')!);
    await submitReason();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/work-items/M-13/review-dismissal',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ subjectVersion: VERSION, reason: 'Out of scope for this card.' }),
      }),
    );
    await waitFor(() => expect(reread).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    // The toast announces it.
    expect(toast).toHaveBeenCalledWith({
      variant: 'success',
      title: 'Review dismissed',
      description: 'M-13 left To fix. Your approval is asked at the same commits.',
    });
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    ['REVIEW_DISMISSAL_STALE', dismiss.stale],
    ['REVIEW_SENDBACK_ALREADY_DISMISSED', dismiss.already],
    ['NO_STANDING_REVIEW_SENDBACK', dismiss.notStanding],
  ])(
    '%s: the dialog says so, keeps the reason, and its link re-reads the list',
    async (code, words) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ code }), { status: 409 })),
      );
      render(list([row('M-14', 'changes_requested', detail(), MAY)]));
      fireEvent.click(control('M-14')!);
      await submitReason('My reason');
      expect(await screen.findByRole('alert')).toBeTruthy();
      expect(screen.getByText(words)).toBeTruthy();
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('My reason');
      expect(reread).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: dismiss.reread }));
      expect(reread).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('dialog')).toBeNull();
    },
  );

  it('any other failure says nothing changed and offers no re-read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    render(list([row('M-15', 'changes_requested', detail(), MAY)]));
    fireEvent.click(control('M-15')!);
    await submitReason();
    expect((await screen.findByRole('alert')).textContent).toContain(dismiss.error);
    expect(screen.queryByRole('button', { name: dismiss.reread })).toBeNull();
    expect(reread).not.toHaveBeenCalled();
  });
});

describe('an entry that stands for several work items (W7)', () => {
  it('draws the control for the head only', () => {
    const member = row('M-17', 'changes_requested', detail(), MAY);
    const head = row('M-16', 'changes_requested', detail({ total: 1 }), {
      ...MAY,
      fixGroupKind: 'prs',
      fixMembers: [member],
    });
    render(list([head]));
    expect(control('M-16')).toBeTruthy();
    expect(control('M-17')).toBeNull();
    expect(control('M-16')!.getAttribute('aria-label')).toBe('Dismiss the review of M-16');
  });
});
