// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import type { IssueRowData } from '@/app/(authed)/items/_components/issueRows';
import type { WorkflowDto } from '@/lib/dto/workflows';
import type { WorkspaceMemberDTO } from '@/lib/dto/workspaces';

// Inline STATUS + ASSIGNEE edits on the /items rows (Subtask 2.5.5). The cells
// REUSE the detail page's gated Server Actions + shared pickers, so — exactly
// like issue-detail-fields.test — we stub those actions, the router, and the
// toast, then assert that opening a cell reveals the SHARED picker and a pick
// calls the SHARED action (legal-target listing itself is covered by the 2.4.4
// StatusPicker tests). Driven through the real IssueListTable so the
// IssueInlineEditProvider wiring is exercised end-to-end.
const { updateSpy, statusSpy, refreshSpy, pushSpy, toastSpy } = vi.hoisted(() => ({
  updateSpy: vi.fn(),
  statusSpy: vi.fn(),
  refreshSpy: vi.fn(),
  pushSpy: vi.fn(),
  toastSpy: vi.fn(),
}));
vi.mock('@/app/(authed)/items/[key]/edit/actions', () => ({
  updateIssueAction: updateSpy,
  changeStatusAction: statusSpy,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushSpy, refresh: refreshSpy }),
  usePathname: () => '/items',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ toast: toastSpy }) }));

import { IssueListTable } from '@/app/(authed)/items/_components/IssueListTable';
import { ProjectAccessProvider } from '@/app/(authed)/_components/ProjectAccessProvider';
import { EMPTY_FILTER } from '@/lib/issues/issueListFilter';
import { planRowDestination } from '@/lib/planning/planDestination';

beforeAll(() => {
  // Radix Popover (the DatePicker dialog) needs a few browser APIs happy-dom lacks.
  const proto = window.HTMLElement.prototype as unknown as Record<string, unknown>;
  proto['scrollIntoView'] = vi.fn();
  proto['hasPointerCapture'] = vi.fn(() => false);
  proto['setPointerCapture'] = vi.fn();
  proto['releasePointerCapture'] = vi.fn();
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const members: WorkspaceMemberDTO[] = [
  {
    userId: 'u_ada',
    name: 'Ada Lovelace',
    email: 'ada@example.com',
    workspaceRole: 'member',
    customRole: null,
  },
  {
    userId: 'u_grace',
    name: 'Grace Hopper',
    email: 'grace@example.com',
    workspaceRole: 'manager',
    customRole: null,
  },
];

const workflow: WorkflowDto = {
  statuses: [
    {
      id: 's1',
      projectId: 'p1',
      key: 'todo',
      label: 'To Do',
      category: 'todo',
      color: null,
      position: 'a0',
      isInitial: true,
    },
    {
      id: 's2',
      projectId: 'p1',
      key: 'in_progress',
      label: 'In Progress',
      category: 'in_progress',
      color: null,
      position: 'a1',
      isInitial: false,
    },
    {
      id: 's3',
      projectId: 'p1',
      key: 'done',
      label: 'Done',
      category: 'done',
      color: null,
      position: 'a2',
      isInitial: false,
    },
  ],
  // `open` policy → every status is a legal target, so the picker lists them all.
  transitions: [],
  policyMode: 'open',
};

function row(over: Partial<IssueRowData> & { identifier: string }): IssueRowData {
  return {
    id: `wi_${over.identifier}`,
    title: 'An issue',
    kind: 'task',
    type: null,
    status: 'todo',
    ciState: null,
    fixReason: null,
    obsolescence: null,
    statusLabel: 'To Do',
    statusCategory: 'todo',
    assigneeId: null,
    assigneeName: null,
    updatedAt: '2026-06-01T00:00:00.000Z',
    hasDescription: false,
    priority: 'medium',
    reporterName: 'Owner',
    dueDate: null,
    dueLabel: null,
    estimateMinutes: null,
    storyPoints: null,
    estimateLabel: null,
    storyPointsLabel: null,
    hasChildren: false,
    pendingDecision: null,
    pendingRoutedToName: null,
    ...over,
  };
}

function renderTable(rows: IssueRowData[], editable = true) {
  return render(
    <IssueListTable
      rows={rows}
      sort={{ column: 'key', direction: 'asc' }}
      filter={EMPTY_FILTER}
      pagination={{ total: rows.length, page: 1, pageSize: 50 }}
      workflow={editable ? workflow : undefined}
      members={editable ? members : undefined}
    />,
  );
}

describe('Inline row edits (Subtask 2.5.5)', () => {
  it('STATUS cell opens the shared StatusPicker and commits via changeStatusAction', async () => {
    statusSpy.mockResolvedValue({ ok: true, updatedAt: '2026-06-02T00:00:00.000Z' });
    renderTable([row({ identifier: 'PROD-1', id: 'wi_1', status: 'todo', statusLabel: 'To Do' })]);

    // The status value is a button (not just a Pill) when editable.
    const trigger = screen.getByRole('button', { name: 'Edit Status' });
    fireEvent.click(trigger);

    // autoOpen → the shared StatusPicker combobox is open with its options.
    fireEvent.click(screen.getByRole('option', { name: 'In Progress' }));

    expect(statusSpy).toHaveBeenCalledWith({ id: 'wi_1', toStatusKey: 'in_progress' });
    expect(updateSpy).not.toHaveBeenCalled();

    // The action above resolves asynchronously; flush that pass so its
    // state update lands inside the test rather than after it.
    await act(async () => {});
  });

  it('a status move an approval HOLDS reverts and says so ON the status cell, with its door — not a toast (MOTIR-5529)', async () => {
    statusSpy.mockResolvedValue({
      ok: false,
      error: 'held',
      field: 'status',
      code: 'APPROVAL_GATE_PENDING',
      gate: {
        itemKey: 'PROD-1',
        kind: 'design_result',
        waitingOn: 'decision',
        gateRaised: true,
        canDecide: true,
        routedToLabel: 'Ada Lovelace',
      },
    });
    renderTable([row({ identifier: 'PROD-1', id: 'wi_1', status: 'todo', statusLabel: 'To Do' })]);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Status' }));
    fireEvent.click(screen.getByRole('option', { name: 'In Progress' }));
    await act(async () => {});

    expect(toastSpy).not.toHaveBeenCalled();
    const notice = screen.getByTestId('status-held-notice');
    expect(notice.textContent).toContain("Status can't be moved to In Progress directly");
    expect(screen.getByRole('link', { name: 'Review & approve' }).getAttribute('href')).toBe(
      '/items?approval=PROD-1&approvalKind=design_result',
    );
    // Reverted: the cell reads its old status again.
    expect(screen.getByRole('button', { name: 'Edit Status' }).textContent).toContain('To Do');

    // Esc closes it.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('status-held-notice')).toBeNull();
  });

  it('a status move a PLAN holds reverts and shows the plan line ON the status cell, with Review plan — not a toast (MOTIR-6268)', async () => {
    const plan = {
      itemKey: 'PROD-1',
      workItemId: 'wi_1',
      planId: 'pln_a',
      planStatus: 'planned' as const,
      stoppedWayOn: null,
      sessionId: 'pcs_1',
      anchorKey: 'PROD-9',
    };
    statusSpy.mockResolvedValue({
      ok: false,
      error: 'held',
      field: 'status',
      code: 'PLAN_TARGET_HELD',
      plan,
    });
    renderTable([row({ identifier: 'PROD-1', id: 'wi_1', status: 'todo', statusLabel: 'To Do' })]);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Status' }));
    fireEvent.click(screen.getByRole('option', { name: 'In Progress' }));
    await act(async () => {});

    expect(toastSpy).not.toHaveBeenCalled();
    const notice = screen.getByTestId('status-held-notice');
    expect(notice.textContent).toContain("Status can't be changed while a plan is open.");
    expect(notice.textContent).toContain('This plan is waiting for approval.');
    expect(screen.getByRole('link', { name: 'Review plan' }).getAttribute('href')).toBe(
      planRowDestination({ ...plan, host: '/items' }).href,
    );
    // Reverted: the cell reads its old status again.
    expect(screen.getByRole('button', { name: 'Edit Status' }).textContent).toContain('To Do');

    // Esc closes it.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('status-held-notice')).toBeNull();
  });

  it('a MARKED card’s reopen reverts and shows the mark’s one line ON the status cell, with Open item — not a toast (MOTIR-6682)', async () => {
    statusSpy.mockResolvedValue({
      ok: false,
      error: 'marked',
      field: 'status',
      code: 'MARKED_CARD_CANNOT_REOPEN',
      mark: 'deprecated',
    });
    renderTable([
      row({
        identifier: 'PROD-1',
        id: 'wi_1',
        status: 'done',
        statusLabel: 'Done',
        statusCategory: 'done',
        obsolescence: 'deprecated',
      }),
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Status' }));
    fireEvent.click(screen.getByRole('option', { name: 'To Do' }));
    await act(async () => {});

    expect(toastSpy).not.toHaveBeenCalled();
    const notice = screen.getByTestId('status-held-notice');
    expect(notice.closest('[data-list-held]')).toBeTruthy();
    expect(notice.textContent).toContain(
      'This item is marked Deprecated. Clear the mark to reopen this item.',
    );
    expect(screen.getByRole('link', { name: 'Open item' }).getAttribute('href')).toBe(
      '/items/PROD-1#obsolescence-field',
    );
    // Reverted: the cell reads its old status again.
    expect(screen.getByRole('button', { name: 'Edit Status' }).textContent).toContain('Done');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('status-held-notice')).toBeNull();
  });

  it('a MERGE hold on the list row carries no door, and any OTHER refusal still toasts (MOTIR-5529)', async () => {
    statusSpy.mockResolvedValueOnce({
      ok: false,
      error: 'held',
      field: 'status',
      code: 'APPROVAL_GATE_PENDING',
      gate: {
        itemKey: 'PROD-1',
        kind: 'pull_request_approval',
        waitingOn: 'merge',
        gateRaised: false,
        canDecide: false,
        routedToLabel: null,
      },
    });
    renderTable([row({ identifier: 'PROD-1', id: 'wi_1', status: 'todo', statusLabel: 'To Do' })]);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Status' }));
    fireEvent.click(screen.getByRole('option', { name: 'In Progress' }));
    await act(async () => {});
    expect(screen.getByTestId('status-held-notice').textContent).toContain(
      'merging the pull request moves it.',
    );
    expect(screen.queryByRole('link', { name: 'Review & approve' })).toBeNull();

    // A click outside closes it; an ordinary refusal then toasts, as before.
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('status-held-notice')).toBeNull();
    statusSpy.mockResolvedValueOnce({ ok: false, error: 'Nope', field: 'status' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit Status' }));
    fireEvent.click(screen.getByRole('option', { name: 'In Progress' }));
    await act(async () => {});
    expect(toastSpy).toHaveBeenCalledWith({ variant: 'error', title: 'Nope' });
    expect(screen.queryByTestId('status-held-notice')).toBeNull();
  });

  it('ASSIGNEE cell opens the shared AssigneePicker and reassigns via updateIssueAction (with expectedUpdatedAt)', async () => {
    updateSpy.mockResolvedValue({ ok: true, updatedAt: '2026-06-02T00:00:00.000Z' });
    renderTable([row({ identifier: 'PROD-1', id: 'wi_1', updatedAt: '2026-06-01T00:00:00.000Z' })]);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Assignee' }));
    fireEvent.click(screen.getByRole('option', { name: /Ada Lovelace/ }));

    expect(updateSpy).toHaveBeenCalledWith({
      id: 'wi_1',
      expectedUpdatedAt: '2026-06-01T00:00:00.000Z',
      assigneeId: 'u_ada',
    });
    expect(statusSpy).not.toHaveBeenCalled();

    // The action above resolves asynchronously; flush that pass so its
    // state update lands inside the test rather than after it.
    await act(async () => {});
  });

  it('ASSIGNEE cell can unassign (null) via updateIssueAction', async () => {
    updateSpy.mockResolvedValue({ ok: true, updatedAt: '2026-06-02T00:00:00.000Z' });
    renderTable([
      row({ identifier: 'PROD-1', id: 'wi_1', assigneeId: 'u_ada', assigneeName: 'Ada Lovelace' }),
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Assignee' }));
    fireEvent.click(screen.getByRole('option', { name: 'Unassigned' }));

    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'wi_1', assigneeId: null }),
    );

    // The action above resolves asynchronously; flush that pass so its
    // state update lands inside the test rather than after it.
    await act(async () => {});
  });

  it('PRIORITY cell opens the shared PriorityPicker and commits via updateIssueAction', async () => {
    updateSpy.mockResolvedValue({ ok: true, updatedAt: '2026-06-02T00:00:00.000Z' });
    renderTable([row({ identifier: 'PROD-1', id: 'wi_1', priority: 'medium' })]);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Priority' }));
    fireEvent.click(screen.getByRole('option', { name: 'High' }));

    expect(updateSpy).toHaveBeenCalledWith({
      id: 'wi_1',
      expectedUpdatedAt: '2026-06-01T00:00:00.000Z',
      priority: 'high',
    });
    expect(statusSpy).not.toHaveBeenCalled();

    // The action above resolves asynchronously; flush that pass so its
    // state update lands inside the test rather than after it.
    await act(async () => {});
  });

  it('ESTIMATE cell commits a new value on blur via updateIssueAction', async () => {
    updateSpy.mockResolvedValue({ ok: true, updatedAt: '2026-06-02T00:00:00.000Z' });
    renderTable([row({ identifier: 'PROD-1', id: 'wi_1', estimateMinutes: null })]);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Estimate' }));
    const input = screen.getByLabelText('Estimate (minutes)');
    fireEvent.change(input, { target: { value: '120' } });
    expect(updateSpy).not.toHaveBeenCalled(); // not per-keystroke
    fireEvent.blur(input);

    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'wi_1', estimateMinutes: 120 }),
    );

    // The action above resolves asynchronously; flush that pass so its
    // state update lands inside the test rather than after it.
    await act(async () => {});
  });

  // (The "DUE cell opens the calendar picker" test was removed with the Due
  // column — Due is no longer a list/tree column, MOTIR-1307. Inline date editing
  // still lives on the detail page's core-fields rail, covered by its own tests.)

  it('opening a control reveals the picker rather than navigating the row', () => {
    renderTable([row({ identifier: 'PROD-1', id: 'wi_1' })]);

    // No picker mounted until the trigger is used (the row link is the only
    // interactive element otherwise).
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Status' }));
    // The shared picker is now open; the click opened the editor, it did not
    // follow the row's detail link.
    expect(screen.getByRole('combobox')).toBeTruthy();
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it('renders read-only cells (no edit trigger) outside a provider', () => {
    renderTable([row({ identifier: 'PROD-1', statusLabel: 'To Do' })], false);

    expect(screen.queryByRole('button', { name: 'Edit Status' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit Assignee' })).toBeNull();
    // The static value is still shown.
    expect(screen.getByText('To Do')).toBeTruthy();
  });
});

describe('read-only inline cells (Story 6.4.6)', () => {
  function renderGated(canEdit: boolean) {
    return render(
      <ProjectAccessProvider permissions={canEdit ? ['work_item:edit'] : []}>
        <IssueListTable
          rows={[row({ identifier: 'PROD-1', id: 'wi_1', status: 'todo', statusLabel: 'To Do' })]}
          sort={{ column: 'key', direction: 'asc' }}
          filter={EMPTY_FILTER}
          pagination={{ total: 1, page: 1, pageSize: 50 }}
          workflow={workflow}
          members={members}
        />
      </ProjectAccessProvider>,
    );
  }

  it('renders every inline cell read-only (no edit triggers) when the actor cannot edit', () => {
    renderGated(false);
    expect(screen.queryByRole('button', { name: 'Edit Status' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit Assignee' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit Priority' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit Estimate' })).toBeNull();
    // the read-only status value is still shown.
    expect(screen.getAllByText('To Do').length).toBeGreaterThan(0);
  });

  it('stays editable when the actor can edit (the provider default path)', () => {
    renderGated(true);
    expect(screen.getByRole('button', { name: 'Edit Status' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Edit Assignee' })).toBeTruthy();
  });
});
