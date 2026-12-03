import { describe, expect, it } from 'vitest';
import {
  hasRunModelChoice,
  toHostedModelOverrideColumns,
  toProjectHostedModelLayer,
  toProjectPlannerModelsDto,
  toProjectRunModelsReadyDto,
} from '@/lib/mappers/projectHostedAgentSettingsMappers';
import type { HostedModelOffer, OrgHostedModelLayer } from '@/lib/hosted/resolveHostedModel';
import type { ProjectPlannerModelOverridesRead } from '@/lib/ai/types';
import type { ProjectHostedModelOverridesRow } from '@/lib/repositories/projectRepository';

// THE PROJECT MODEL-OVERRIDE MAPPERS (MOTIR-6993, widened by MOTIR-12498) — pure, so
// every row shape is pinned here: the run side's project → org → platform order for
// each of the six functions, a withdrawn choice, Design run following the difficulty,
// and the planning side's motir-ai answer mapped to rows or a locked list.

const NONE: ProjectHostedModelOverridesRow = {
  hostedModelTrivial: null,
  hostedModelLow: null,
  hostedModelMedium: null,
  hostedModelHigh: null,
  hostedReviewModel: null,
  hostedDesignModel: null,
};
const NO_LEVELS = { trivial: null, low: null, medium: null, high: null };

const offer = (over: Partial<HostedModelOffer> = {}): HostedModelOffer => ({
  models: ['m-project', 'm-org', 'm-platform', 'm-default'],
  default: 'm-default',
  defaultsByDifficulty: { ...NO_LEVELS, high: 'm-platform' },
  reviewAgentDefault: 'm-platform',
  designRunDefault: 'm-platform',
  ...over,
});

const ORG: OrgHostedModelLayer = {
  levels: { ...NO_LEVELS, high: 'm-org' },
  review: 'm-org',
  design: 'm-org',
};

const rowOf = (dto: ReturnType<typeof toProjectRunModelsReadyDto>, key: string) => {
  if (dto.state !== 'ready') throw new Error('not ready');
  return dto.rows.find((r) => r.key === key)!;
};

describe('toProjectRunModelsReadyDto', () => {
  it('a project choice wins for every run function, the org one is what it inherits', () => {
    const row = {
      ...NONE,
      hostedModelHigh: 'm-project',
      hostedReviewModel: 'm-project',
      hostedDesignModel: 'm-project',
    };
    const dto = toProjectRunModelsReadyDto(
      row,
      offer(),
      [{ id: 'm-project', provider: 'P' }],
      ORG,
      true,
    );
    expect(dto).toMatchObject({
      state: 'ready',
      canEdit: true,
      offered: [{ id: 'm-project', provider: 'P' }],
    });
    for (const key of ['high', 'review', 'design']) {
      expect(rowOf(dto, key)).toEqual({
        key,
        model: 'm-project',
        withdrawn: false,
        effectiveModel: 'm-project',
        effectiveSource: 'project',
        inheritedModel: 'm-org',
        inheritedSource: 'org',
      });
    }
  });

  it('with no project or org choice a row inherits the platform default', () => {
    const dto = toProjectRunModelsReadyDto(NONE, offer(), [], null, false);
    for (const key of ['high', 'review', 'design']) {
      expect(rowOf(dto, key)).toMatchObject({
        model: null,
        effectiveModel: 'm-platform',
        effectiveSource: 'platform',
        inheritedSource: 'platform',
      });
    }
    // A level with no platform level default falls to motir-ai's single default.
    expect(rowOf(dto, 'low')).toMatchObject({
      effectiveModel: 'm-default',
      effectiveSource: 'platform',
    });
  });

  it('a withdrawn project choice is flagged and the row shows what jobs use instead', () => {
    const dto = toProjectRunModelsReadyDto(
      { ...NONE, hostedReviewModel: 'm-gone' },
      offer(),
      [],
      ORG,
      true,
    );
    expect(rowOf(dto, 'review')).toMatchObject({
      model: 'm-gone',
      withdrawn: true,
      effectiveModel: 'm-org',
      effectiveSource: 'org',
    });
  });

  it('Design run with no design model at any layer follows the difficulty', () => {
    const dto = toProjectRunModelsReadyDto(NONE, offer({ designRunDefault: null }), [], null, true);
    expect(rowOf(dto, 'design')).toMatchObject({
      effectiveModel: null,
      effectiveSource: 'by_difficulty',
      inheritedModel: null,
      inheritedSource: 'by_difficulty',
    });
  });

  it('answers null models and sources when nothing is offered', () => {
    const empty = offer({ models: [], default: null, defaultsByDifficulty: NO_LEVELS });
    const dto = toProjectRunModelsReadyDto(
      { ...NONE, hostedModelLow: 'm-gone' },
      empty,
      [],
      null,
      true,
    );
    expect(rowOf(dto, 'low')).toMatchObject({
      model: 'm-gone',
      withdrawn: true,
      effectiveModel: null,
      effectiveSource: null,
      inheritedSource: null,
    });
    expect(rowOf(dto, 'review')).toMatchObject({ effectiveModel: null, effectiveSource: null });
  });
});

describe('toProjectPlannerModelsDto', () => {
  const read = (
    over: Partial<ProjectPlannerModelOverridesRead> = {},
  ): ProjectPlannerModelOverridesRead => ({
    known: true,
    qualifies: true,
    offered: [{ id: 'p-1', provider: 'A' }],
    functions: [
      {
        function: 'planning',
        override: { model: 'p-1', offered: true, updatedAt: 'x', updatedByCoreUserId: 'u' },
        inherited: { model: 'p-org', source: 'org' },
        effective: { model: 'p-1', source: 'project' },
      },
      {
        function: 'guide',
        override: { model: 'p-gone', offered: false, updatedAt: 'x', updatedByCoreUserId: 'u' },
        inherited: { model: 'p-2', source: 'function_default' },
        effective: { model: 'p-2', source: 'function_default' },
      },
      {
        function: 'debug',
        override: null,
        inherited: { model: 'p-3', source: 'audience' },
        effective: { model: 'p-3', source: 'audience' },
      },
      {
        function: 'ask',
        override: null,
        inherited: { model: 'p-4', source: 'fallback' },
        effective: { model: 'p-4', source: 'fallback' },
      },
    ],
    ...over,
  });

  it('maps the planning row and its sources', () => {
    const dto = toProjectPlannerModelsDto(read(), ['planning'], true);
    expect(dto).toEqual({
      state: 'ready',
      canEdit: true,
      offered: [{ id: 'p-1', provider: 'A' }],
      rows: [
        {
          key: 'planning',
          model: 'p-1',
          withdrawn: false,
          effectiveModel: 'p-1',
          effectiveSource: 'project',
          inheritedModel: 'p-org',
          inheritedSource: 'org',
        },
      ],
    });
  });

  it('maps every platform-side source to platform and flags a withdrawn choice', () => {
    const dto = toProjectPlannerModelsDto(read(), ['guide', 'debug', 'ask'], false);
    if (dto.state !== 'ready') throw new Error('not ready');
    expect(dto.rows.map((r) => [r.key, r.withdrawn, r.effectiveSource])).toEqual([
      ['guide', true, 'platform'],
      ['debug', false, 'platform'],
      ['ask', false, 'platform'],
    ]);
  });

  it('below the tier the list is locked and carries no model id', () => {
    expect(toProjectPlannerModelsDto(read({ qualifies: false }), ['planning'], true)).toEqual({
      state: 'locked',
      keptChoices: true,
    });
    expect(toProjectPlannerModelsDto(read({ qualifies: false }), ['debug', 'ask'], true)).toEqual({
      state: 'locked',
      keptChoices: false,
    });
  });
});

describe('the run-side columns', () => {
  it('writes only the keys the patch names, a null as a reset; planning keys are ignored', () => {
    expect(
      toHostedModelOverrideColumns({
        trivial: 'a',
        medium: null,
        review: 'r',
        design: null,
        planning: 'p',
      }),
    ).toEqual({
      hostedModelTrivial: 'a',
      hostedModelMedium: null,
      hostedReviewModel: 'r',
      hostedDesignModel: null,
    });
    expect(toHostedModelOverrideColumns({})).toEqual({});
  });

  it('builds the project layer and tells whether any choice is kept', () => {
    const row = { ...NONE, hostedModelLow: 'l', hostedReviewModel: 'r' };
    expect(toProjectHostedModelLayer(row)).toEqual({
      levels: { ...NO_LEVELS, low: 'l' },
      review: 'r',
      design: null,
    });
    expect(hasRunModelChoice(row)).toBe(true);
    expect(hasRunModelChoice(NONE)).toBe(false);
  });
});
