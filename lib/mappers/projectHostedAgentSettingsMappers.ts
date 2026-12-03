import type { WorkItemDifficultyDto } from '@/lib/dto/workItems';
import type {
  HostedAgentOfferedModelDto,
  ProjectModelListDto,
  ProjectModelRowDto,
  ProjectModelSourceDto,
  ProjectPlannerModelKeyDto,
  ProjectRunModelKeyDto,
  UpdateProjectHostedAgentSettingsInput,
} from '@/lib/dto/projectHostedAgentSettings';
import { PROJECT_RUN_MODEL_KEYS } from '@/lib/dto/projectHostedAgentSettings';
import type { ProjectPlannerModelOverridesRead, ProjectPlannerModelSource } from '@/lib/ai/types';
import {
  resolveHostedModel,
  resolveReviewModel,
  type HostedModelOffer,
  type HostedModelSource,
  type OrgHostedModelLayer,
  type ProjectHostedModelLayer,
  type ReviewModelSource,
} from '@/lib/hosted/resolveHostedModel';
import type { ProjectHostedModelOverridesRow } from '@/lib/repositories/projectRepository';

// Project row + the org's layer + motir-ai's offers → the project model-override
// lists (MOTIR-6993, widened by MOTIR-12498). Every run-side `effective` here comes
// from `resolveHostedModel` / `resolveReviewModel`, the same rules the start path,
// the picker and the review start call; every planning-side one is motir-ai's own
// resolver's answer. So a room can never show a model a job would not use.

type RunColumn = keyof ProjectHostedModelOverridesRow;

/** Each run-side key's column on `project`. */
export const PROJECT_RUN_MODEL_COLUMN: Record<ProjectRunModelKeyDto, RunColumn> = {
  review: 'hostedReviewModel',
  trivial: 'hostedModelTrivial',
  low: 'hostedModelLow',
  medium: 'hostedModelMedium',
  high: 'hostedModelHigh',
  design: 'hostedDesignModel',
};

/** The six columns → the resolver's project layer. */
export function toProjectHostedModelLayer(
  row: ProjectHostedModelOverridesRow,
): ProjectHostedModelLayer {
  return {
    levels: {
      trivial: row.hostedModelTrivial,
      low: row.hostedModelLow,
      medium: row.hostedModelMedium,
      high: row.hostedModelHigh,
    },
    review: row.hostedReviewModel,
    design: row.hostedDesignModel,
  };
}

/** A key-named patch → the run-side columns it writes (planning-side keys are motir-ai's). */
export function toHostedModelOverrideColumns(
  patch: UpdateProjectHostedAgentSettingsInput,
): Partial<ProjectHostedModelOverridesRow> {
  const out: Partial<ProjectHostedModelOverridesRow> = {};
  for (const key of PROJECT_RUN_MODEL_KEYS) {
    const value = patch[key];
    if (value !== undefined) out[PROJECT_RUN_MODEL_COLUMN[key]] = value;
  }
  return out;
}

/** Whether the project holds any run-side choice (kept below the tier). */
export function hasRunModelChoice(row: ProjectHostedModelOverridesRow): boolean {
  return PROJECT_RUN_MODEL_KEYS.some((key) => row[PROJECT_RUN_MODEL_COLUMN[key]] !== null);
}

type RunRule = { model: string; source: HostedModelSource | ReviewModelSource } | null;

function runSource(source: HostedModelSource | ReviewModelSource): ProjectModelSourceDto {
  if (source === 'override' || source === 'project_design' || source === 'project_review') {
    return 'project';
  }
  if (source === 'org_level' || source === 'org_design' || source === 'org_review') return 'org';
  return 'platform';
}

const DESIGN_SOURCES: ReadonlySet<string> = new Set([
  'project_design',
  'org_design',
  'platform_design',
]);

/** One run-side rule, with or without the project layer. */
function runRule(
  key: ProjectRunModelKeyDto,
  offered: HostedModelOffer,
  org: OrgHostedModelLayer | null,
  project: ProjectHostedModelLayer | null,
): { model: string | null; source: ProjectModelSourceDto | null } {
  let r: RunRule;
  if (key === 'review') {
    r = resolveReviewModel(offered, org, project);
  } else if (key === 'design') {
    r = resolveHostedModel({ difficulty: null, project, offered, org, design: true });
    // A design run with no design model at any layer takes the CARD's difficulty,
    // which a settings row has none of: say so rather than answer a default.
    if (r !== null && !DESIGN_SOURCES.has(r.source)) {
      return { model: null, source: 'by_difficulty' };
    }
  } else {
    r = resolveHostedModel({
      difficulty: key satisfies WorkItemDifficultyDto,
      project,
      offered,
      org,
      design: false,
    });
  }
  return r === null
    ? { model: null, source: null }
    : { model: r.model, source: runSource(r.source) };
}

/** The run list while the org qualifies: six rows and the run-model offer. */
export function toProjectRunModelsReadyDto(
  row: ProjectHostedModelOverridesRow,
  offered: HostedModelOffer,
  models: readonly HostedAgentOfferedModelDto[],
  org: OrgHostedModelLayer | null,
  canEdit: boolean,
): ProjectModelListDto {
  const project = toProjectHostedModelLayer(row);
  const rows = PROJECT_RUN_MODEL_KEYS.map((key): ProjectModelRowDto => {
    const model = row[PROJECT_RUN_MODEL_COLUMN[key]];
    const effective = runRule(key, offered, org, project);
    const inherited = runRule(key, offered, org, null);
    return {
      key,
      model,
      withdrawn: model !== null && !offered.models.includes(model),
      effectiveModel: effective.model,
      effectiveSource: effective.source,
      inheritedModel: inherited.model,
      // Without the project layer the source can never be `project`.
      inheritedSource: inherited.source as Exclude<ProjectModelSourceDto, 'project'> | null,
    };
  });
  return {
    state: 'ready',
    canEdit,
    rows,
    offered: models.map((m) => ({ id: m.id, provider: m.provider })),
  };
}

function plannerSource(source: ProjectPlannerModelSource): ProjectModelSourceDto {
  if (source === 'project') return 'project';
  if (source === 'org') return 'org';
  return 'platform';
}

/**
 * motir-ai's project read → the planning-side list for `keys` (Planning, or Guide ·
 * Debug · Ask). Below the tier the list is `locked` and carries no model id.
 */
export function toProjectPlannerModelsDto(
  read: ProjectPlannerModelOverridesRead,
  keys: readonly ProjectPlannerModelKeyDto[],
  canEdit: boolean,
): ProjectModelListDto {
  const fns = read.functions.filter((f) => (keys as readonly string[]).includes(f.function));
  if (!read.qualifies) {
    return { state: 'locked', keptChoices: fns.some((f) => f.override !== null) };
  }
  const byKey = new Map(fns.map((f) => [f.function, f]));
  const rows = keys.flatMap((key): ProjectModelRowDto[] => {
    const f = byKey.get(key);
    // motir-ai answers every function; a missing one is simply not shown.
    /* v8 ignore next */
    if (!f) return [];
    return [
      {
        key,
        model: f.override?.model ?? null,
        withdrawn: f.override !== null && !f.override.offered,
        effectiveModel: f.effective.model,
        effectiveSource: plannerSource(f.effective.source),
        inheritedModel: f.inherited.model,
        inheritedSource: plannerSource(f.inherited.source) as Exclude<
          ProjectModelSourceDto,
          'project'
        >,
      },
    ];
  });
  return {
    state: 'ready',
    canEdit,
    rows,
    offered: read.offered.map((m) => ({ id: m.id, provider: m.provider })),
  };
}
