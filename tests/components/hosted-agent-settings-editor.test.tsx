// @vitest-environment happy-dom
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { ToastProvider } from '@/components/ui/Toast';
import {
  faceOf,
  HostedAgentSettingsEditor,
} from '@/app/(authed)/settings/project/hosted-agent/_components/HostedAgentSettingsEditor';
import {
  toProjectPlannerModelsDto,
  toProjectRunModelsReadyDto,
} from '@/lib/mappers/projectHostedAgentSettingsMappers';
import type {
  ProjectHostedAgentSettingsDto,
  ProjectModelListDto,
} from '@/lib/dto/projectHostedAgentSettings';
import type { ProjectPlannerModelOverridesRead } from '@/lib/ai/types';
import type { ProjectHostedModelOverridesRow } from '@/lib/repositories/projectRepository';
import type { HostedModelOffer, OrgHostedModelLayer } from '@/lib/hosted/resolveHostedModel';

// HostedAgentSettingsEditor (Story MOTIR-6989 · MOTIR-6995, widened by MOTIR-12498) —
// the Motir agent room's model card, per `design/settings/hosted-agent--model-
// overrides.mock.html` (MOTIR-12497). Driven under happy-dom (DB-free): the editor is
// a client island over `GET / PATCH /api/projects/[key]/hosted-agent-settings`, so
// global fetch is stubbed and every list is built by the SHIPPED mappers — the same
// rules the server answers with — so the fixtures cannot drift from the route.
// Panels: 1 ready · 2 choosing · 3 withdrawn · 4 read-only · 5 locked ·
// 6 unreadable · 7 loading · the empty face · a failed save.

const OFFER: HostedModelOffer = {
  models: ['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5-5'],
  default: 'claude-opus-5-5',
  defaultsByDifficulty: {
    trivial: 'claude-sonnet-5-5',
    low: 'claude-sonnet-5-5',
    medium: 'claude-opus-5-5',
    high: 'claude-opus-5-5',
  },
  reviewAgentDefault: null,
  designRunDefault: null,
};

const NONE: ProjectHostedModelOverridesRow = {
  hostedModelTrivial: null,
  hostedModelLow: null,
  hostedModelMedium: null,
  hostedModelHigh: null,
  hostedReviewModel: null,
  hostedDesignModel: null,
};

const ORG: OrgHostedModelLayer = {
  levels: { trivial: null, low: null, medium: null, high: null },
  review: 'claude-opus-5',
  design: null,
};

function plannerRead(guide: string | null = null): ProjectPlannerModelOverridesRead {
  return {
    known: true,
    qualifies: true,
    offered: [
      { id: 'plan-a', provider: 'anthropic' },
      { id: 'plan-b', provider: 'anthropic' },
    ],
    functions: (['planning', 'guide', 'debug', 'ask'] as const).map((fn) => ({
      function: fn,
      override:
        fn === 'guide' && guide
          ? {
              model: guide,
              offered: guide !== 'plan-gone',
              updatedAt: 'x',
              updatedByCoreUserId: 'u',
            }
          : null,
      inherited: { model: 'plan-a', source: 'audience' as const },
      effective:
        fn === 'guide' && guide && guide !== 'plan-gone'
          ? { model: guide, source: 'project' as const }
          : { model: 'plan-a', source: 'audience' as const },
    })),
  };
}

function settings(
  row: Partial<ProjectHostedModelOverridesRow> = {},
  opts: { offer?: HostedModelOffer; guide?: string | null; canEdit?: boolean } = {},
): ProjectHostedAgentSettingsDto {
  const offer = opts.offer ?? OFFER;
  const canEdit = opts.canEdit ?? true;
  const planner = plannerRead(opts.guide ?? null);
  return {
    organization: { name: 'Acme', planName: 'Pro' },
    planning: toProjectPlannerModelsDto(planner, ['planning'], canEdit),
    assist: toProjectPlannerModelsDto(planner, ['guide', 'debug', 'ask'], canEdit),
    runs: toProjectRunModelsReadyDto(
      { ...NONE, ...row },
      offer,
      offer.models.map((id) => ({ id, provider: 'anthropic' })),
      ORG,
      canEdit,
    ),
    noDifficulty: offer.default ? { effective: offer.default, source: 'platform_default' } : null,
  };
}

function ok(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}
function fail(status: number, body: unknown = {}) {
  return { ok: false, status, json: async () => body } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue(ok(settings()));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function render(ui: ReactElement) {
  return renderWithIntl(<ToastProvider>{ui}</ToastProvider>);
}

async function mount(canConfigure = true) {
  render(<HostedAgentSettingsEditor projectKey="PROD" canConfigure={canConfigure} />);
  await act(async () => {});
}

async function click(el: Element) {
  await act(async () => {
    fireEvent.click(el);
  });
}

const select = (fn: string) =>
  screen.getByRole('combobox', { name: `Model for ${fn}` }) as HTMLButtonElement;
const source = (key: string) => screen.getByTestId(`hosted-agent-source-${key}`).textContent;
const saveButton = () => screen.getByTestId('hosted-agent-save') as HTMLButtonElement;
const patchCalls = () =>
  fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
const patchBody = (i = 0) =>
  JSON.parse((patchCalls()[i]![1] as RequestInit).body as string) as Record<string, unknown>;

describe('HostedAgentSettingsEditor — ready (panel 1)', () => {
  it('reads the settings and shows nine rows in two groups', async () => {
    await mount();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/PROD/hosted-agent-settings',
      expect.objectContaining({ headers: { accept: 'application/json' } }),
    );
    expect(screen.getAllByRole('combobox').map((c) => c.getAttribute('aria-label'))).toEqual([
      'Model for Guide',
      'Model for Debug',
      'Model for Ask',
      'Model for Review agent',
      'Model for Trivial',
      'Model for Low',
      'Model for Medium',
      'Model for High',
      'Model for Design run',
    ]);
    expect(screen.getByText('Motir AI')).toBeTruthy();
    expect(select('Low').textContent).toContain('claude-sonnet-5-5');
    expect(source('low')).toBe('Inherits platform default');
    expect(source('review')).toBe('Inherits from organisation');
    expect(select('Review agent').textContent).toContain('claude-opus-5');
    // Design run with no choice at any layer follows the difficulty.
    expect(source('design')).toBe('Follows difficulty');
    expect(select('Design run').textContent).toContain('Follows the work item’s difficulty');
    expect(screen.getByTestId('hosted-agent-no-difficulty').textContent).toContain(
      'claude-opus-5-5',
    );
    expect(screen.getByTestId('hosted-agent-precedence').textContent).toBe(
      'Which model a job uses, first match wins: the person’s pick on Run (runs only) → this project’s choice → Acme’s choice → the platform default.',
    );
    expect(saveButton().disabled).toBe(true);
    expect(screen.queryByTestId('hosted-agent-readonly-banner')).toBeNull();
  });
});

describe('HostedAgentSettingsEditor — choosing (panel 2)', () => {
  it('marks the inherited model and stages an override on its own list', async () => {
    await mount();
    await click(select('Review agent'));
    const options = screen.getAllByRole('option');
    expect(options[0]!.textContent).toContain('Inherited from Acme');
    await click(options[2]!);
    expect(source('review')).toBe('Project override');
    expect(screen.getByTestId('hosted-agent-staged-review').textContent).toBe('Not saved yet');
    expect(screen.getByTestId('hosted-agent-reset-review').getAttribute('aria-label')).toBe(
      'Reset Review agent to inherit',
    );
    expect(screen.getByTestId('hosted-agent-footer-hint').textContent).toBe('Unsaved changes');

    await click(select('Guide'));
    const plannerOptions = screen.getAllByRole('option');
    expect(plannerOptions.map((o) => o.textContent)).toEqual([
      expect.stringContaining('plan-a'),
      expect.stringContaining('plan-b'),
    ]);
    expect(plannerOptions[0]!.textContent).toContain('Platform default');
    await click(plannerOptions[1]!);

    fetchMock.mockResolvedValueOnce(
      ok(settings({ hostedReviewModel: 'claude-sonnet-5-5' }, { guide: 'plan-b' })),
    );
    await click(saveButton());
    expect(patchBody()).toEqual({ review: 'claude-sonnet-5-5', guide: 'plan-b' });
    expect(source('review')).toBe('Project override');
    expect(source('guide')).toBe('Project override');
    expect(screen.queryByTestId('hosted-agent-staged-review')).toBeNull();
    expect(screen.getByText('Motir agent settings saved')).toBeTruthy();
  });

  it('choosing the inherited model IS a reset, and Reset stages a null', async () => {
    fetchMock.mockResolvedValueOnce(ok(settings({ hostedModelHigh: 'claude-opus-5' })));
    await mount();
    expect(source('high')).toBe('Project override');
    await click(select('High'));
    await click(screen.getByRole('option', { name: /claude-opus-5-5/ }));
    expect(source('high')).toBe('Inherits platform default');
    expect(screen.queryByTestId('hosted-agent-reset-high')).toBeNull();
    await click(screen.getByRole('button', { name: 'Cancel' }));
    expect(source('high')).toBe('Project override');
    await click(screen.getByTestId('hosted-agent-reset-high'));
    fetchMock.mockResolvedValueOnce(ok(settings()));
    await click(saveButton());
    expect(patchBody()).toEqual({ high: null });
  });

  it('a failed save keeps the staged change and says it was not saved', async () => {
    await mount();
    await click(select('Low'));
    await click(screen.getAllByRole('option')[0]!);
    fetchMock.mockResolvedValueOnce(fail(422, { code: 'HOSTED_MODEL_NOT_OFFERED' }));
    await click(saveButton());
    expect(screen.getByText('Couldn’t save')).toBeTruthy();
    expect(source('low')).toBe('Project override');
    expect(saveButton().disabled).toBe(false);
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await click(saveButton());
    expect(saveButton().disabled).toBe(false);
  });
});

describe('HostedAgentSettingsEditor — withdrawn (panel 3)', () => {
  it('flags the stored choice and names the struck id and the fallback', async () => {
    fetchMock.mockResolvedValueOnce(
      ok(
        settings(
          { hostedReviewModel: 'claude-opus-4', hostedModelLow: 'claude-opus-4' },
          { guide: 'plan-gone' },
        ),
      ),
    );
    await mount();
    expect(screen.getByTestId('hosted-agent-withdrawn-chip-review').textContent).toBe(
      'No longer offered',
    );
    expect(screen.getByTestId('hosted-agent-withdrawn-review').textContent).toBe(
      'This project’s choice, claude-opus-4, is no longer offered, so Review agent uses Acme’s choice, claude-opus-5. Reset to clear it.',
    );
    expect(screen.getByTestId('hosted-agent-withdrawn-low').textContent).toBe(
      'This project’s choice, claude-opus-4, is no longer offered, so Low uses the platform default, claude-sonnet-5-5. Reset to clear it.',
    );
    expect(screen.getByTestId('hosted-agent-withdrawn-guide')).toBeTruthy();
    await click(screen.getByTestId('hosted-agent-reset-review'));
    expect(screen.queryByTestId('hosted-agent-withdrawn-review')).toBeNull();
  });
});

describe('HostedAgentSettingsEditor — read-only (panel 4)', () => {
  it('a member without ai:configure sees the values, a lock banner, and no controls', async () => {
    fetchMock.mockResolvedValueOnce(
      ok(settings({ hostedModelHigh: 'claude-opus-4' }, { canEdit: false })),
    );
    await mount(false);
    expect(screen.getByTestId('hosted-agent-readonly-banner').textContent).toBe(
      'Only a project admin can change Motir agent settings.',
    );
    expect(select('High').disabled).toBe(true);
    expect(select('Guide').disabled).toBe(true);
    expect(screen.queryByTestId('hosted-agent-reset-high')).toBeNull();
    expect(screen.queryByTestId('hosted-agent-save')).toBeNull();
    expect(screen.getByTestId('hosted-agent-withdrawn-high').textContent).toContain(
      'until a project admin resets it',
    );
  });
});

describe('HostedAgentSettingsEditor — locked (panel 5)', () => {
  const locked = (
    runs: ProjectModelListDto,
    assist: ProjectModelListDto,
    planName: string | null,
  ) =>
    ok({
      ...settings(),
      organization: { name: 'Acme', planName },
      runs,
      assist,
      noDifficulty: null,
    });

  it('shows the lock, no row and no model id, and says kept choices still exist', async () => {
    fetchMock.mockResolvedValueOnce(
      locked(
        { state: 'locked', keptChoices: true },
        { state: 'locked', keptChoices: false },
        'Standard',
      ),
    );
    await mount(false);
    const panel = screen.getByTestId('hosted-agent-locked');
    expect(panel.textContent).toContain('Choosing models is part of Pro and above');
    expect(panel.textContent).toContain('Acme is on Standard.');
    expect(screen.getByTestId('hosted-agent-locked-not-applying').textContent).toBe(
      'This project’s saved choices are kept. They apply again when Acme moves to Pro or above.',
    );
    expect(panel.textContent).toContain('An owner or admin of Acme can change its plan.');
    expect(screen.queryAllByRole('combobox')).toHaveLength(0);
    expect(screen.queryByTestId('hosted-agent-readonly-banner')).toBeNull();
    expect(document.body.textContent).not.toMatch(/claude|plan-a/);
  });

  it('a split between the two lists is locked; without a plan name the body names none', async () => {
    fetchMock.mockResolvedValueOnce(
      locked(settings().runs, { state: 'locked', keptChoices: false }, null),
    );
    await mount();
    expect(screen.getByTestId('hosted-agent-locked').textContent).toContain(
      'On Pro and above, a project admin can choose',
    );
    expect(screen.queryByTestId('hosted-agent-locked-not-applying')).toBeNull();
  });
});

describe('HostedAgentSettingsEditor — unreadable, loading, empty (panels 6, 7)', () => {
  it('a failed read shows one peach callout and no rows, and Try again re-reads', async () => {
    fetchMock.mockResolvedValueOnce(fail(503));
    await mount();
    const callout = screen.getByTestId('hosted-agent-unavailable');
    expect(callout.getAttribute('role')).toBe('status');
    expect(callout.textContent).toContain(
      'Couldn’t reach Motir AI, so no model is shown and none can be changed. Nothing has changed.',
    );
    expect(screen.queryAllByRole('combobox')).toHaveLength(0);
    await click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.queryByTestId('hosted-agent-unavailable')).toBeNull();
    expect(source('low')).toBe('Inherits platform default');
  });

  it('an unreadable list beats a locked one; a network failure reads unreadable too', async () => {
    fetchMock.mockResolvedValueOnce(
      ok({
        ...settings(),
        runs: { state: 'unreadable' },
        assist: { state: 'locked', keptChoices: true },
      }),
    );
    await mount();
    expect(screen.getByTestId('hosted-agent-unavailable')).toBeTruthy();
    expect(screen.queryByTestId('hosted-agent-locked')).toBeNull();
    cleanup();
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await mount();
    expect(screen.getByTestId('hosted-agent-unavailable')).toBeTruthy();
  });

  it('holds loading rows while the read is in flight', async () => {
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    await mount();
    expect(select('Low').disabled).toBe(true);
    expect(select('Low').textContent).toContain('Loading models…');
    expect(screen.getAllByTestId('hosted-agent-loading').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('hosted-agent-save')).toBeNull();
  });

  it('when the run list offers nothing, says there is nothing to choose', async () => {
    fetchMock.mockResolvedValueOnce(
      ok(settings({}, { offer: { ...OFFER, models: [], default: null } })),
    );
    await mount();
    expect(screen.getByTestId('hosted-agent-empty').textContent).toBe(
      'No model can run a work item in Motir agent right now, so there is nothing to choose.',
    );
    expect(select('Low').textContent).toContain('No model available');
    expect(select('Low').disabled).toBe(true);
    expect(screen.queryByTestId('hosted-agent-no-difficulty')).toBeNull();
  });
});

describe('faceOf', () => {
  it('reads loading and failed reads', () => {
    expect(faceOf({ state: 'loading' })).toEqual({ face: 'loading' });
    expect(faceOf({ state: 'failed' })).toEqual({ face: 'unavailable' });
  });
});
