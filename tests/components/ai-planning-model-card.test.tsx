// @vitest-environment happy-dom
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { ToastProvider } from '@/components/ui/Toast';
import { AiPlanningSettingsEditor } from '@/app/(authed)/settings/project/ai-planning/_components/AiPlanningSettingsEditor';
import { toProjectPlannerModelsDto } from '@/lib/mappers/projectHostedAgentSettingsMappers';
import type { ProjectAiSettingsDto } from '@/lib/dto/projectAiSettings';
import type { ProjectHostedAgentSettingsDto } from '@/lib/dto/projectHostedAgentSettings';
import type { ProjectPlannerModelOverridesRead } from '@/lib/ai/types';

// The AI planning room's PLANNING MODEL card (MOTIR-12498), per
// `design/ai-settings/ai-planning-settings--planning-model.mock.html` (MOTIR-12497):
// one row — the model that plans this project — read from and written to
// `/api/projects/[key]/hosted-agent-settings`, with its staged change joining the
// page's ONE Save footer. Fixtures go through the shipped planner mapper, so the
// card is fed exactly what the route answers.

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/settings/project/ai-planning',
  useSearchParams: () => new URLSearchParams(),
}));

const SETTINGS: ProjectAiSettingsDto = {
  aiAutoPlanEnabled: false,
  aiAutoPlanThreshold: 5,
  aiSprintPlanningEnabled: false,
  aiSprintLengthDays: 2,
  aiGenerateExplanations: false,
  aiRecordPlanningMistakes: true,
  aiFinalCheck: true,
  aiPlanningCadence: 'subtask',
};

function read(
  over: { qualifies?: boolean; stored?: string | null; org?: string | null } = {},
): ProjectPlannerModelOverridesRead {
  const qualifies = over.qualifies ?? true;
  const offered = ['plan-a', 'plan-b', 'plan-c'];
  const stored = over.stored ?? null;
  const org = over.org === undefined ? 'plan-b' : over.org;
  const inherited =
    qualifies && org
      ? { model: org, source: 'org' as const }
      : { model: 'plan-a', source: 'audience' as const };
  return {
    known: true,
    qualifies,
    offered: offered.map((id) => ({ id, provider: 'anthropic' })),
    functions: (['planning', 'guide', 'debug', 'ask'] as const).map((fn) => ({
      function: fn,
      override:
        fn === 'planning' && stored
          ? {
              model: stored,
              offered: offered.includes(stored),
              updatedAt: 'x',
              updatedByCoreUserId: 'u',
            }
          : null,
      inherited,
      effective:
        fn === 'planning' && qualifies && stored && offered.includes(stored)
          ? { model: stored, source: 'project' as const }
          : inherited,
    })),
  };
}

function modelDto(
  over: Parameters<typeof read>[0] & { canEdit?: boolean; planName?: string | null } = {},
): ProjectHostedAgentSettingsDto {
  const r = read(over);
  const canEdit = over.canEdit ?? true;
  return {
    organization: { name: 'Acme', planName: over.planName === undefined ? 'Pro' : over.planName },
    planning: toProjectPlannerModelsDto(r, ['planning'], canEdit),
    assist: toProjectPlannerModelsDto(r, ['guide', 'debug', 'ask'], canEdit),
    runs: { state: 'unreadable' },
    noDifficulty: null,
  };
}

const ok = (body: unknown) =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
const fail = (status: number) =>
  ({ ok: false, status, json: async () => ({}) }) as unknown as Response;

let settingsFetch: ReturnType<typeof vi.fn>;
let modelFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  settingsFetch = vi.fn().mockResolvedValue(ok(SETTINGS));
  modelFetch = vi.fn().mockResolvedValue(ok(modelDto()));
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    String(url).endsWith('/hosted-agent-settings')
      ? (modelFetch as unknown as typeof fetch)(url, init)
      : (settingsFetch as unknown as typeof fetch)(url, init),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function render(ui: ReactElement) {
  return renderWithIntl(<ToastProvider>{ui}</ToastProvider>);
}

async function mount(props: { isAdmin?: boolean; aiConfigured?: boolean } = {}) {
  render(
    <AiPlanningSettingsEditor
      projectKey="PROD"
      projectName="motir"
      settings={SETTINGS}
      isAdmin={props.isAdmin ?? true}
      aiConfigured={props.aiConfigured ?? true}
      canViewLessons
      pause={null}
    />,
  );
  await act(async () => {});
}

async function click(el: Element) {
  await act(async () => {
    fireEvent.click(el);
  });
}

const trigger = () =>
  screen.getByRole('combobox', { name: 'Model for Planning' }) as HTMLButtonElement;
const source = () => screen.getByTestId('ai-planning-model-source-planning').textContent;
const saveButton = () => screen.getByTestId('ai-planning-save') as HTMLButtonElement;
const modelPatches = () =>
  modelFetch.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
const settingsPatches = () =>
  settingsFetch.mock.calls.filter(
    ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH',
  );

async function pick(id: string) {
  await click(trigger());
  await click(screen.getByRole('option', { name: new RegExp(id) }));
}

describe('Planning model card — ready', () => {
  it('reads the project route and shows the inherited org choice, between Planner and Planning mistakes', async () => {
    await mount();
    expect(modelFetch).toHaveBeenCalledWith(
      '/api/projects/PROD/hosted-agent-settings',
      expect.objectContaining({ headers: { accept: 'application/json' } }),
    );
    const card = screen.getByTestId('ai-planning-model');
    expect(card.textContent).toContain('Planning model');
    expect(card.textContent).toContain(
      'Planning uses Acme’s choice, or the platform default, unless this project overrides it.',
    );
    expect(trigger().textContent).toContain('plan-b');
    expect(source()).toBe('Inherits from organisation');
    expect(screen.getByTestId('ai-planning-model-precedence').textContent).toBe(
      'Which model plans this project, first match wins: this project’s choice → Acme’s choice → the platform default.',
    );
    const planner = screen.getByTestId('ai-planning-planner');
    const mistakes = screen.getByText('Planning mistakes');
    expect(planner.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.compareDocumentPosition(mistakes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
  });

  it('a model-only change dirties the page and Save sends ONLY the model', async () => {
    await mount();
    await pick('plan-c');
    expect(source()).toBe('Project override');
    expect(screen.getByTestId('ai-planning-model-staged-planning').textContent).toBe(
      'Not saved yet',
    );
    expect(saveButton().disabled).toBe(false);
    modelFetch.mockResolvedValueOnce(ok(modelDto({ stored: 'plan-c' })));
    await click(saveButton());
    await waitFor(() => expect(modelPatches()).toHaveLength(1));
    expect(JSON.parse((modelPatches()[0]![1] as RequestInit).body as string)).toEqual({
      planning: 'plan-c',
    });
    expect(settingsPatches()).toHaveLength(0);
    await waitFor(() => expect(screen.getByText('AI planning settings saved')).toBeTruthy());
    expect(screen.queryByTestId('ai-planning-model-staged-planning')).toBeNull();
    expect(saveButton().disabled).toBe(true);
  });

  it('a settings change and a model change save together, settings first', async () => {
    await mount();
    await click(screen.getByRole('switch', { name: 'Draft a why for each item' }));
    await pick('plan-c');
    modelFetch.mockResolvedValueOnce(ok(modelDto({ stored: 'plan-c' })));
    await click(saveButton());
    await waitFor(() => expect(modelPatches()).toHaveLength(1));
    expect(settingsPatches()).toHaveLength(1);
    await waitFor(() => expect(screen.getByText('AI planning settings saved')).toBeTruthy());
  });

  it('when the settings save but the model does not, it says so and keeps the model staged', async () => {
    await mount();
    await click(screen.getByRole('switch', { name: 'Draft a why for each item' }));
    await pick('plan-c');
    modelFetch.mockResolvedValueOnce(fail(422));
    await click(saveButton());
    await waitFor(() =>
      expect(
        screen.getByText("Your AI planning settings weren't saved. Please try again."),
      ).toBeTruthy(),
    );
    expect(source()).toBe('Project override');
    expect(saveButton().disabled).toBe(false);
  });

  it('a failed model-only save says so; a network failure too', async () => {
    await mount();
    await pick('plan-c');
    modelFetch.mockResolvedValueOnce(fail(503));
    await click(saveButton());
    await waitFor(() =>
      expect(
        screen.getByText("Your AI planning settings weren't saved. Please try again."),
      ).toBeTruthy(),
    );
    modelFetch.mockRejectedValueOnce(new Error('offline'));
    await click(saveButton());
    expect(saveButton().disabled).toBe(false);
    expect(modelPatches()).toHaveLength(2);
  });

  it('Reset stages a null; picking the inherited model is a reset; Cancel drops the staged change', async () => {
    modelFetch.mockResolvedValueOnce(ok(modelDto({ stored: 'plan-c' })));
    await mount();
    expect(source()).toBe('Project override');
    await pick('plan-b');
    expect(source()).toBe('Inherits from organisation');
    await click(screen.getByRole('button', { name: 'Cancel' }));
    expect(source()).toBe('Project override');
    await click(screen.getByTestId('ai-planning-model-reset-planning'));
    modelFetch.mockResolvedValueOnce(ok(modelDto()));
    await click(saveButton());
    await waitFor(() => expect(modelPatches()).toHaveLength(1));
    expect(JSON.parse((modelPatches()[0]![1] as RequestInit).body as string)).toEqual({
      planning: null,
    });
  });

  it('a withdrawn stored choice is flagged with its fallback', async () => {
    modelFetch.mockResolvedValueOnce(ok(modelDto({ stored: 'plan-gone' })));
    await mount();
    expect(screen.getByTestId('ai-planning-model-withdrawn-chip-planning').textContent).toBe(
      'No longer offered',
    );
    expect(screen.getByTestId('ai-planning-model-withdrawn-planning').textContent).toBe(
      'This project’s choice, plan-gone, is no longer offered, so Planning uses Acme’s choice, plan-b. Reset to clear it.',
    );
  });

  it('a member without ai:configure sees the value, disabled', async () => {
    modelFetch.mockResolvedValueOnce(ok(modelDto({ canEdit: false })));
    await mount({ isAdmin: false });
    expect(trigger().disabled).toBe(true);
    expect(trigger().textContent).toContain('plan-b');
    expect(screen.queryByTestId('ai-planning-model-reset-planning')).toBeNull();
  });
});

describe('Planning model card — locked, unreadable, loading', () => {
  it('below the tier: the lock, no control and no model id; the rest of the page still saves', async () => {
    modelFetch.mockResolvedValueOnce(
      ok({
        ...modelDto({ qualifies: false, stored: 'plan-c', planName: 'Standard' }),
      }),
    );
    await mount();
    const locked = screen.getByTestId('ai-planning-model-locked');
    expect(locked.textContent).toContain('Choosing models is part of Pro and above');
    expect(locked.textContent).toContain('Acme is on Standard.');
    expect(screen.getByTestId('ai-planning-model-locked-not-applying')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Model for Planning' })).toBeNull();
    expect(screen.getByTestId('ai-planning-model').textContent).not.toMatch(/plan-[abc]/);
    await click(screen.getByRole('switch', { name: 'Draft a why for each item' }));
    await click(saveButton());
    await waitFor(() => expect(settingsPatches()).toHaveLength(1));
    expect(modelPatches()).toHaveLength(0);
  });

  it('unreadable: a callout with Try again, which re-reads', async () => {
    modelFetch.mockResolvedValueOnce(fail(503));
    await mount();
    expect(screen.getByTestId('ai-planning-model-unavailable').textContent).toContain(
      'The rest of this page still saves.',
    );
    await click(screen.getByTestId('ai-planning-model-unavailable-retry'));
    expect(screen.queryByTestId('ai-planning-model-unavailable')).toBeNull();
    expect(source()).toBe('Inherits from organisation');
  });

  it('a network failure and an unreadable list read the same', async () => {
    modelFetch.mockRejectedValueOnce(new Error('offline'));
    await mount();
    expect(screen.getByTestId('ai-planning-model-unavailable')).toBeTruthy();
    cleanup();
    modelFetch.mockResolvedValueOnce(ok({ ...modelDto(), planning: { state: 'unreadable' } }));
    await mount();
    expect(screen.getByTestId('ai-planning-model-unavailable')).toBeTruthy();
  });

  it('holds a loading row while the read is in flight', async () => {
    modelFetch.mockReturnValueOnce(new Promise(() => {}));
    await mount();
    expect(trigger().disabled).toBe(true);
    expect(screen.getByTestId('ai-planning-model-loading')).toBeTruthy();
  });
});
