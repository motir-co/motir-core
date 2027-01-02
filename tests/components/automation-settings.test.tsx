// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { AutomationRuleSummaryDto } from '@/lib/dto/automationRules';
import type { WorkflowStatusDto } from '@/lib/dto/workflows';
import type { WorkspaceMemberDTO } from '@/lib/dto/workspaces';
import type { ProjectFoldersDto } from '@/lib/dto/folders';
import { decodeFilterParam } from '@/lib/filters/ast';
import { AUTOMATION_TRIGGER_TYPES } from '@/lib/automation/registry';
import { EDITOR_READY_ACTION_TYPES } from '@/app/(authed)/settings/project/automation/_components/AutomationRuleEditor';
import { ToastProvider } from '@/components/ui/Toast';
import { renderWithIntl } from '../helpers/renderWithIntl';

// Subtask 6.6.5 — the automation settings UI under happy-dom. The card's
// component AC: the list renders its states (rows / empty / cap / auto-disabled
// banner), the editor's When/If/Then is registry-driven (every trigger + action
// the 6.6.1 registries expose appears, with the If group the REUSED 6.1.4
// condition builder), validation gates Save with per-row messages, and the
// enable/disable + delete + create mutations call the 6.6.1 routes.

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/settings/project/automation',
}));

import { AutomationSettings } from '@/app/(authed)/settings/project/automation/_components/AutomationSettings';

let fetchMock: ReturnType<typeof vi.fn>;

beforeAll(() => {
  const proto = window.HTMLElement.prototype as unknown as Record<string, unknown>;
  proto['hasPointerCapture'] = vi.fn(() => false);
  proto['setPointerCapture'] = vi.fn();
  proto['releasePointerCapture'] = vi.fn();
  proto['scrollIntoView'] = vi.fn();
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    // Echo a plausible rule back for the writes the UI reconciles.
    if (method === 'DELETE') return { ok: true, status: 204, json: async () => ({}) };
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    return {
      ok: true,
      status: 200,
      json: async () => ({ rule: rule({ id: 'saved-1', name: (body.name as string) ?? 'Saved' }) }),
    };
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const STATUSES: WorkflowStatusDto[] = [
  {
    id: 's1',
    projectId: 'p',
    key: 'todo',
    label: 'To Do',
    category: 'todo',
    color: null,
    position: 'a',
    isInitial: true,
  },
  {
    id: 's2',
    projectId: 'p',
    key: 'review',
    label: 'In Review',
    category: 'in_progress',
    color: null,
    position: 'b',
    isInitial: false,
  },
  {
    id: 's3',
    projectId: 'p',
    key: 'done',
    label: 'Done',
    category: 'done',
    color: null,
    position: 'c',
    isInitial: false,
  },
];
const MEMBERS: WorkspaceMemberDTO[] = [
  {
    userId: 'u1',
    name: 'Zhu Yue',
    email: 'zhuyue@motir.co',
    workspaceRole: 'manager',
    customRole: null,
  },
  {
    userId: 'u2',
    name: 'Bo Philips',
    email: 'bo@motir.co',
    workspaceRole: 'member',
    customRole: null,
  },
];

function rule(over: Partial<AutomationRuleSummaryDto> = {}): AutomationRuleSummaryDto {
  return {
    id: 'r1',
    name: 'Bug verification handoff',
    enabled: true,
    trigger: { type: 'transitioned', fromStatusId: null, toStatusId: 'done' },
    condition: null,
    conditionError: null,
    actions: [{ type: 'transition', toStatusId: 'review' }],
    owner: { id: 'u1', name: 'Zhu Yue' },
    consecutiveFailureCount: 0,
    autoDisableThreshold: 10,
    createdAt: '2026-06-12T00:00:00.000Z',
    updatedAt: '2026-06-12T00:00:00.000Z',
    lastRun: null,
    ...over,
  };
}

function renderSettings(rules: AutomationRuleSummaryDto[], folders?: ProjectFoldersDto): void {
  const ui: ReactElement = (
    <ToastProvider>
      <AutomationSettings
        projectKey="PROD"
        currentUserName="Zhu Yue"
        initialRules={rules}
        statuses={STATUSES}
        members={MEMBERS}
        sprints={[]}
        customFields={[]}
        components={[]}
        folders={folders}
        referencedLabels={[]}
      />
    </ToastProvider>
  );
  renderWithIntl(ui);
}

describe('AutomationRuleList — states', () => {
  it('renders a row per rule with owner, trigger pill, and the never-run state', () => {
    renderSettings([
      rule(),
      rule({ id: 'r2', name: 'Auto-watch', trigger: { type: 'field_changed', field: 'assignee' } }),
    ]);
    expect(screen.getByText('Bug verification handoff')).toBeTruthy();
    expect(screen.getByText('Auto-watch')).toBeTruthy();
    expect(screen.getByText('When transitioned')).toBeTruthy();
    expect(screen.getByText('When field changed')).toBeTruthy();
    expect(screen.getAllByText('Never run').length).toBe(2);
  });

  it('renders the empty state with a Create rule action', () => {
    renderSettings([]);
    expect(screen.getByText('No rules yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create rule' })).toBeTruthy();
  });

  it('shows the auto-disabled banner + Re-enable for a failure-disabled rule', () => {
    renderSettings([rule({ enabled: false, consecutiveFailureCount: 10 })]);
    expect(screen.getByText(/disabled automatically after 10 consecutive failures/)).toBeTruthy();
    expect(screen.getByText('Auto-disabled · 10 failures')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Re-enable' })).toBeTruthy();
  });

  it('renders the enable switch as the design-system Switch, not a local copy (MOTIR-5735)', () => {
    renderSettings([rule({ enabled: false })]);
    const sw = screen.getByRole('switch', { name: /Enabled — Bug verification handoff/ });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    // The Switch-scoped OFF tokens — the local copy painted `--el-surface` on
    // `--el-muted` for the knob, the same hex as its track.
    expect(sw.className).toContain('border-(--el-switch-off-border)');
    expect(sw.querySelector('span')!.className).toContain('bg-(--el-switch-knob-off)');
  });

  it('renders the last run for every execution status, a plan-held run as a no-op (MOTIR-6340)', () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    renderSettings([
      rule({ id: 'ok', name: 'Ok', lastRun: { status: 'success', at } }),
      rule({ id: 'bad', name: 'Bad', lastRun: { status: 'failure', at } }),
      rule({ id: 'gated', name: 'Gated', lastRun: { status: 'no_actions', at } }),
      rule({ id: 'held', name: 'Held', lastRun: { status: 'plan_held', at } }),
      rule({ id: 'rel', name: 'Rel', lastRun: { status: 'held_for_release', at } }),
    ]);
    expect(screen.getByText(/^Ran /)).toBeTruthy();
    expect(screen.getByText(/^Failed · /)).toBeTruthy();
    expect(screen.getByText(/^No actions · /)).toBeTruthy();
    for (const words of [/^Held by a plan · /, /^Held for a release · /]) {
      const held = screen.getByText(words);
      // A held run is not a failure, so it takes the muted no-op line, never the danger one.
      expect(held.className).toContain('text-(--el-text-muted)');
      expect(held.className).not.toContain('--el-danger');
    }
  });

  it('disables Create at the 100-rule cap', () => {
    const many = Array.from({ length: 100 }, (_, i) => rule({ id: `r${i}`, name: `Rule ${i}` }));
    renderSettings(many);
    const createButtons = screen.getAllByRole('button', { name: 'Create rule' });
    expect(createButtons.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });
});

describe('AutomationSettings — list mutations call the 6.6.1 routes', () => {
  it('toggling a rule PUTs the /enabled route', async () => {
    renderSettings([rule()]);
    fireEvent.click(screen.getByRole('switch', { name: /Enabled — Bug verification handoff/ }));
    // Flush the fetch resolution INSIDE act, so the state updates it
    // triggers land in the test rather than after it.
    await act(async () => {});
    const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/enabled'));
    expect(call).toBeTruthy();
    expect(call![1].method).toBe('PUT');
    expect(JSON.parse(call![1].body)).toEqual({ enabled: false });
  });

  it('deleting a rule DELETEs after confirm', async () => {
    renderSettings([rule()]);
    fireEvent.click(screen.getByRole('button', { name: /Actions for Bug verification handoff/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete rule' }));
    // Flush the fetch resolution INSIDE act, so the state updates it
    // triggers land in the test rather than after it.
    await act(async () => {});
    const call = fetchMock.mock.calls.find(([, init]) => (init?.method ?? 'GET') === 'DELETE');
    expect(call).toBeTruthy();
    expect(String(call![0])).toContain('/automation-rules/r1');
  });

  // Regression for MOTIR-1553 (same defect as the saved-filter row menu): the
  // rule's Delete menuitem must colour its LABEL + icon with `--el-danger` (the
  // on-surface red hue), NOT `--el-danger-text` (the on-fill ink — #fff in the
  // default palette, which painted white-on-white and hid Delete). A
  // presence-only assertion could not catch the invisibility.
  it('styles the Delete menuitem with the on-surface danger token, not the on-fill ink (MOTIR-1553)', () => {
    renderSettings([rule()]);
    fireEvent.click(screen.getByRole('button', { name: /Actions for Bug verification handoff/ }));
    const del = screen.getByRole('menuitem', { name: 'Delete' });
    expect(del.className).toContain('text-(--el-danger)');
    expect(del.className).not.toContain('text-(--el-danger-text)');
    const icon = del.querySelector('svg');
    expect(icon).toBeTruthy();
    expect(icon!.getAttribute('class') ?? '').toContain('text-(--el-danger)');
    expect(icon!.getAttribute('class') ?? '').not.toContain('text-(--el-danger-text)');
  });
});

describe('AutomationRuleEditor — registry-driven when/if/then', () => {
  function openCreate(): void {
    renderSettings([]);
    fireEvent.click(screen.getByRole('button', { name: 'Create rule' }));
  }

  it('renders the three blocks and the reused condition builder', () => {
    openCreate();
    expect(screen.getByText('When')).toBeTruthy();
    expect(screen.getByText('If')).toBeTruthy();
    expect(screen.getByText('Then')).toBeTruthy();
    // The If group is the SAME 6.1.4 builder (its "Add condition" affordance).
    expect(screen.getByRole('button', { name: 'Add condition' })).toBeTruthy();
  });

  it('the trigger picker renders EVERY registered trigger (registry-driven)', () => {
    openCreate();
    fireEvent.click(screen.getByRole('combobox', { name: 'Trigger' }));
    const expected: Record<string, string> = {
      created: 'Item created',
      transitioned: 'Item transitioned',
      field_changed: 'Field value changed',
      commented: 'Item commented',
    };
    for (const type of AUTOMATION_TRIGGER_TYPES) {
      expect(screen.getByRole('option', { name: expected[type] })).toBeTruthy();
    }
  });

  it('the action picker renders the editor-ready actions (registry-driven; Epic-5 actions gated until their editors land)', () => {
    openCreate();
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Action type' }));
    const expected: Record<string, string> = { transition: 'Transition', set_field: 'Set field' };
    for (const type of EDITOR_READY_ACTION_TYPES) {
      expect(screen.getByRole('option', { name: expected[type] })).toBeTruthy();
    }
    // The four 6.6.3 Epic-5 actions (add_watcher / add_comment / add_label /
    // set_custom_field) are NOT offered yet — their config editors are a 6.6.5
    // follow-up, so the picker gates them out (the backend fully supports them).
    expect(screen.queryByRole('option', { name: 'Add comment' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Add watcher' })).toBeNull();
  });

  it('gates Save: a nameless, action-less rule surfaces the validation messages', () => {
    openCreate();
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    expect(screen.getByText('Give the rule a name.')).toBeTruthy();
    expect(screen.getByText('Add at least one action.')).toBeTruthy();
    // No write fired while incomplete.
    expect(fetchMock.mock.calls.some(([, init]) => init && init.method !== 'GET')).toBe(false);
  });

  it('creates a rule: fills name + a transition action, POSTs the payload', async () => {
    openCreate();
    fireEvent.change(screen.getByRole('textbox', { name: 'Rule name' }), {
      target: { value: 'Move to review' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));
    // The default action is "transition" — set its target status. The option's
    // value is the status KEY ('review'), the unit the engine + updateStatus use.
    fireEvent.click(screen.getByRole('combobox', { name: 'Target status' }));
    fireEvent.click(screen.getByRole('option', { name: 'In Review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    // Flush the fetch resolution INSIDE act, so the state updates it
    // triggers land in the test rather than after it.
    await act(async () => {});
    const call = fetchMock.mock.calls.find(([, init]) => (init?.method ?? 'GET') === 'POST');
    expect(call).toBeTruthy();
    const body = JSON.parse(call![1].body) as Record<string, unknown>;
    expect(body.name).toBe('Move to review');
    expect(body.triggerType).toBe('created');
    expect(body.actions).toEqual([{ type: 'transition', toStatusId: 'review' }]);
  });

  it('offers the Folder condition over the project folders, and the saved rule carries it (MOTIR-5378)', async () => {
    renderSettings([], {
      truncated: false,
      folders: [
        { id: 'f-parked', parentFolderId: null, name: 'Parked', position: 'a0', path: ['Parked'] },
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create rule' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Rule name' }), {
      target: { value: 'Skip parked work' },
    });
    // The If block is the SAME builder, so it gains the same Folder row.
    fireEvent.click(screen.getByRole('button', { name: 'Add condition' }));
    const row = screen.getByRole('group', { name: 'Condition 1' });
    fireEvent.click(within(row).getByRole('combobox', { name: 'Field' }));
    fireEvent.click(screen.getByRole('option', { name: 'Folder' }));
    fireEvent.focus(within(row).getByRole('combobox', { name: 'Folder values' }));
    fireEvent.click(screen.getByRole('option', { name: 'Parked' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Target status' }));
    fireEvent.click(screen.getByRole('option', { name: 'In Review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await act(async () => {});

    const call = fetchMock.mock.calls.find(([, init]) => (init?.method ?? 'GET') === 'POST');
    expect(call).toBeTruthy();
    const body = JSON.parse(call![1].body) as { condition: string | null };
    const decoded = decodeFilterParam(body.condition ?? '');
    expect(decoded.ok ? decoded.ast : decoded).toEqual({
      combinator: 'and',
      conditions: [{ field: 'folder', operator: 'is_any_of', value: ['f-parked'] }],
    });
  });
});
