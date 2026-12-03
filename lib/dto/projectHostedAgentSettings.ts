import type { WorkItemDifficultyDto } from '@/lib/dto/workItems';
import type { HostedModelSource, ReviewModelSource } from '@/lib/hosted/resolveHostedModel';
import type { AgentCapacityReason } from '@/lib/hostedRuns/capacityReasons';

// DTOs for a project's MODEL OVERRIDES (Story MOTIR-6989 · MOTIR-6993, widened by
// MOTIR-12498): for every function the organisation's AI models room names, the
// project's own choice, what it inherits and what a job really uses. The shape
// `GET /api/projects/[key]/hosted-agent-settings` answers and two rooms read — the
// Motir agent room (Guide · Debug · Ask and every run function) and the AI planning
// room's Planning model card (Planning), design MOTIR-12497.

/** The planning-side functions, in the rooms' order. Planning sits on AI planning. */
export const PROJECT_PLANNER_MODEL_KEYS = ['planning', 'guide', 'debug', 'ask'] as const;
export type ProjectPlannerModelKeyDto = (typeof PROJECT_PLANNER_MODEL_KEYS)[number];

/** The run-side functions, in the Motir agent room's order. */
export const PROJECT_RUN_MODEL_KEYS = [
  'review',
  'trivial',
  'low',
  'medium',
  'high',
  'design',
] as const;
export type ProjectRunModelKeyDto = (typeof PROJECT_RUN_MODEL_KEYS)[number];

export type ProjectModelKeyDto = ProjectPlannerModelKeyDto | ProjectRunModelKeyDto;

export const PROJECT_MODEL_KEYS: readonly ProjectModelKeyDto[] = [
  ...PROJECT_PLANNER_MODEL_KEYS,
  ...PROJECT_RUN_MODEL_KEYS,
];

export function isProjectModelKey(value: unknown): value is ProjectModelKeyDto {
  return typeof value === 'string' && (PROJECT_MODEL_KEYS as readonly string[]).includes(value);
}

export function isProjectPlannerModelKey(value: unknown): value is ProjectPlannerModelKeyDto {
  return (
    typeof value === 'string' && (PROJECT_PLANNER_MODEL_KEYS as readonly string[]).includes(value)
  );
}

/**
 * Where a row's model comes from: this project's stored choice, its organisation's,
 * the platform's, or — the Design run row only, with no choice at any layer — the
 * work item's difficulty, which a settings row does not have.
 */
export type ProjectModelSourceDto = 'project' | 'org' | 'platform' | 'by_difficulty';

/** One function's row while the organisation qualifies. */
export interface ProjectModelRowDto {
  key: ProjectModelKeyDto;
  /** The project's stored choice, or null when it inherits. */
  model: string | null;
  /** True only for a stored choice its list no longer offers. */
  withdrawn: boolean;
  /** What a job of this function on this project uses; null when nothing is offered
   *  (or, for Design run, when it follows the difficulty). */
  effectiveModel: string | null;
  effectiveSource: ProjectModelSourceDto | null;
  /** What the function would use with no project choice — the menu marks it, and
   *  choosing it is a reset. */
  inheritedModel: string | null;
  inheritedSource: Exclude<ProjectModelSourceDto, 'project'> | null;
}

/** One model a list offers, with its provider. */
export interface HostedAgentOfferedModelDto {
  id: string;
  provider: string;
}

/**
 * One list's read — three states, each built on its own, as the organisation room's
 * (`lib/dto/orgAiModels.ts`):
 * - `ready` — the organisation qualifies: every row and the models it may pick from;
 *   `canEdit` from `ai:configure`.
 * - `locked` — it does not: whether this project has kept choices on the list, and
 *   NO model id anywhere.
 * - `unreadable` — the tier or the offer could not be read.
 */
export type ProjectModelListDto =
  | {
      state: 'ready';
      canEdit: boolean;
      rows: ProjectModelRowDto[];
      offered: HostedAgentOfferedModelDto[];
    }
  | { state: 'locked'; keptChoices: boolean }
  | { state: 'unreadable' };

export interface ProjectHostedAgentSettingsDto {
  /** For the rooms' copy only ("{org}'s choice", "{org} is on {plan}"). */
  organization: { name: string; planName: string | null };
  /** Planning — the AI planning room's card. */
  planning: ProjectModelListDto;
  /** Guide · Debug · Ask — the Motir agent room's Motir AI group. */
  assist: ProjectModelListDto;
  /** Review agent · Trivial · Low · Medium · High · Design run. */
  runs: ProjectModelListDto;
  /** What a leaf with NO difficulty runs on (motir-ai's single default, else the first
   *  offered); null when the run offer could not be read. */
  noDifficulty: { effective: string | null; source: HostedModelSource | null } | null;
}

/** A partial patch: an absent key is untouched, `null` resets it to inherit. */
export type UpdateProjectHostedAgentSettingsInput = Partial<
  Record<ProjectModelKeyDto, string | null>
>;

/** A card's resolved model and the difficulty it was resolved from. */
export interface ResolvedWorkItemHostedModelDto {
  model: string;
  source: HostedModelSource;
  /** The leaf's difficulty, or a parent's highest among its unfinished leaves; null when none. */
  difficulty: WorkItemDifficultyDto | null;
  /** Whether the card is a parent, so `difficulty` is the highest of its leaves. */
  fromLeaves: boolean;
  /** Whether the card is a design run — a design leaf, or a parent whose every
   *  unfinished leaf is a design card (MOTIR-10843). */
  design: boolean;
}

/**
 * What the Run hosted picker reads (Story MOTIR-6989 · MOTIR-6996):
 * `GET /api/hosted-runs/models`'s answer. `resolved` is present only when the
 * read named a work item — the card's resolved preselection and why — and is
 * `null` when it could not be resolved; the picker then preselects as it always
 * did (`default`, else the first offered model).
 */
/**
 * One offered model's agent-run capacity (Story MOTIR-9541 · MOTIR-9629): the
 * verdict, and on `no_capacity` the reason code — nothing else, so no counter,
 * limit or share can reach a browser. Fail-open reads `available`.
 */
export type HostedModelCapacityDto =
  | { verdict: 'available' }
  | { verdict: 'no_capacity'; reason: AgentCapacityReason };

/** One offered model on the picker read — exactly these three keys. */
export interface HostedPickerModelDto {
  id: string;
  provider: string;
  capacity: HostedModelCapacityDto;
}

export type HostedPickerModelsDto =
  | { state: 'unavailable' }
  | {
      state: 'ok';
      models: HostedPickerModelDto[];
      default: string | null;
      resolved?: ResolvedWorkItemHostedModelDto | null;
    };

/** A hosted REVIEW's resolved model and why it won (MOTIR-12500) — `resolveReviewModel`'s
 *  answer, the rule `startReviewWithMotirAgent` runs when nobody picks a model. */
export interface ResolvedReviewModelDto {
  model: string;
  source: ReviewModelSource;
}

/**
 * One card's preselections for the hosted doors that act on it (MOTIR-12500): `resolved`
 * is what a model-less Continue or Fix runs on (`resolveForWorkItem`), `review` what a
 * model-less *Review with Motir agent* runs on. Each is null when it cannot be told.
 */
export interface HostedCardResolutionDto {
  resolved: ResolvedWorkItemHostedModelDto | null;
  review: ResolvedReviewModelDto | null;
}

/** `GET /api/hosted-runs/models/resolved?cards=…`'s answer, keyed by the card key as asked
 *  (upper-cased). A key the caller cannot browse reads `{ resolved: null, review: null }`. */
export type HostedCardResolutionsDto =
  | { state: 'unavailable' }
  | { state: 'ok'; cards: Record<string, HostedCardResolutionDto> };
