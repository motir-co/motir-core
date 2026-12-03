import type { AgentModel } from '@/lib/ai/motirAiClient';
import type { AgentCapacityVerdict } from '@/lib/hostedRuns/agentCapacityVerdict';
import { agentRunCapacityService } from '@/lib/services/agentRunCapacityService';
import { hostedRunModelService, toHostedModelOffer } from '@/lib/services/hostedRunModelService';
import { hostedReviewModelService } from '@/lib/services/hostedReviewModelService';
import { projectHostedAgentSettingsService } from '@/lib/services/projectHostedAgentSettingsService';
import { projectsService } from '@/lib/services/projectsService';
import { workItemsService } from '@/lib/services/workItemsService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { WorkItemNotFoundError } from '@/lib/workItems/errors';
import {
  PermissionDeniedError,
  ProjectAccessDeniedError,
  ProjectNotFoundError,
} from '@/lib/projects/errors';
import {
  orgHostedModelResolutionService,
  type OrgModelChoiceGate,
} from '@/lib/services/orgHostedModelResolutionService';
import type { HostedModelOffer } from '@/lib/hosted/resolveHostedModel';
import type {
  HostedCardResolutionDto,
  HostedCardResolutionsDto,
  HostedModelCapacityDto,
  HostedPickerModelDto,
  HostedPickerModelsDto,
  ResolvedWorkItemHostedModelDto,
} from '@/lib/dto/projectHostedAgentSettings';

// THE RUN HOSTED PICKER'S READ (MOTIR-6483; Story MOTIR-6989 · MOTIR-6996) —
// what `GET /api/hosted-runs/models` answers.
//
// motir-ai's offered list and its single default, exactly as before, plus —
// when the picker names its card — that card's resolved preselection and WHY
// (`projectHostedAgentSettingsService.resolveForWorkItem`, the same rule the
// start path runs, so the picker opens on the model a model-less start would
// use). motir-ai is asked ONCE for both.
//
// ⚠️ THE RESOLUTION NEVER BLOCKS THE PICKER. A card the caller cannot browse, a
// key that names nothing, or a failing read answers `resolved: null`, and the
// picker preselects as it always did. Only motir-ai's own silence is
// `unavailable` — the one state that disables the door.
//
// Each offered model carries its agent-run CAPACITY (Story MOTIR-9541 ·
// MOTIR-9629), from the same `agentRunCapacityService` the launch check reads, so
// the picker's label and the start's refusal cannot disagree. ⚠️ THE CAPACITY
// NEVER BLOCKS THE PICKER EITHER: the service fails open, and should it reject
// anyway every model reads `available`.

/** The project key a `MOTIR-<n>` identifier belongs to. */
function projectKeyOf(identifier: string): string {
  const dash = identifier.lastIndexOf('-');
  return dash > 0 ? identifier.slice(0, dash) : identifier;
}

/** A refusal that means "not yours to read" — no resolution, and nothing to log. */
function isExpectedRefusal(err: unknown): boolean {
  return (
    err instanceof ProjectNotFoundError ||
    err instanceof WorkItemNotFoundError ||
    err instanceof PermissionDeniedError ||
    err instanceof ProjectAccessDeniedError
  );
}

/** The card's resolved model, browse-gated, or null when it cannot be told. */
async function resolveQuietly(
  workItemKey: string,
  offer: HostedModelOffer,
  ctx: ServiceContext,
): Promise<ResolvedWorkItemHostedModelDto | null> {
  try {
    const item = await browseCard(workItemKey, ctx);
    return await projectHostedAgentSettingsService.resolveForWorkItem(item.id, ctx, offer);
  } catch (err) {
    if (!isExpectedRefusal(err)) {
      console.error(
        '[hosted-models] resolving the card model failed; preselecting the default',
        err,
      );
    }
    return null;
  }
}

/** The card the caller may browse, by its key — throws the gate's typed refusal otherwise. */
async function browseCard(
  workItemKey: string,
  ctx: ServiceContext,
): Promise<{ id: string; projectId: string }> {
  const identifier = workItemKey.trim().toUpperCase();
  const project = await projectsService.getByKey(projectKeyOf(identifier), ctx);
  const item = await workItemsService.getWorkItemByIdentifier(project.id, identifier, ctx);
  return { id: item.id, projectId: project.id };
}

/** The organisation's gate (MOTIR-12500 · MOTIR-12498), or `undefined` when it could not
 *  be opened — each card then opens it on its own and fails quietly, and no review model
 *  is told. */
async function openGateQuietly(ctx: ServiceContext): Promise<OrgModelChoiceGate | undefined> {
  try {
    return await orgHostedModelResolutionService.openGate(ctx);
  } catch (err) {
    console.error('[hosted-models] reading the organisation layer failed', err);
    return undefined;
  }
}

/** One card's two preselections (MOTIR-12500). A card the caller cannot browse tells
 *  neither, so the answer never says more about a key than the list read does; a failed
 *  difficulty resolution is null and logged, never a refused read. */
async function cardResolution(
  workItemKey: string,
  offer: HostedModelOffer,
  gate: OrgModelChoiceGate | undefined,
  ctx: ServiceContext,
): Promise<HostedCardResolutionDto> {
  let item: { id: string; projectId: string };
  try {
    item = await browseCard(workItemKey, ctx);
  } catch (err) {
    if (!isExpectedRefusal(err)) console.error('[hosted-models] reading the card failed', err);
    return { resolved: null, review: null };
  }
  let resolved: ResolvedWorkItemHostedModelDto | null = null;
  try {
    resolved = await projectHostedAgentSettingsService.resolveForWorkItem(
      item.id,
      ctx,
      offer,
      gate,
    );
  } catch (err) {
    console.error('[hosted-models] resolving the card model failed', err);
  }
  // The review model through the SAME helper the start path's model-less press calls
  // (MOTIR-12500), over the card's project's layers — never the org's alone. An org gate
  // that could not be opened tells no review model rather than a guess without it.
  let review: HostedCardResolutionDto['review'] = null;
  if (gate !== undefined) {
    try {
      const layers = await hostedReviewModelService.layersFor(item.projectId, ctx, gate);
      review = hostedReviewModelService.resolve(offer, layers);
    } catch (err) {
      console.error('[hosted-models] resolving the review model failed', err);
    }
  }
  return { resolved, review };
}

/** The most cards one resolutions read answers — a Workbench page's worth, with room. */
export const MAX_RESOLVED_CARDS = 200;

/** How many cards one resolutions read resolves at once. */
const RESOLUTION_CONCURRENCY = 8;

/** The verdict as the wire carries it: `verdict`, and `reason` when held — nothing else. */
function toCapacityDto(verdict: AgentCapacityVerdict | undefined): HostedModelCapacityDto {
  if (verdict?.verdict === 'no_capacity') {
    return { verdict: 'no_capacity', reason: verdict.reason };
  }
  return { verdict: 'available' };
}

/** Every offered model with its capacity, from ONE verdict read; a rejection reads available. */
async function withCapacity(models: AgentModel[]): Promise<HostedPickerModelDto[]> {
  let verdicts = new Map<string, AgentCapacityVerdict>();
  try {
    verdicts = await agentRunCapacityService.verdictsFor(models);
  } catch (err) {
    console.error('[hosted-models] capacity verdict failed; reading every model available', err);
  }
  return models.map((m) => ({
    id: m.id,
    provider: m.provider,
    capacity: toCapacityDto(verdicts.get(m.id)),
  }));
}

export const hostedRunPickerService = {
  /**
   * The offered models and default; with `workItemKey`, also `resolved` — the
   * card's preselection, or null when it could not be resolved. Without it the
   * answer is exactly the pre-MOTIR-6996 shape (no `resolved` key). Every model
   * carries `capacity` either way (MOTIR-9629).
   */
  async readModels(
    workItemKey: string | null,
    ctx: ServiceContext,
  ): Promise<HostedPickerModelsDto> {
    const offered = await hostedRunModelService.listOfferedModels();
    if (offered.state === 'unavailable') return { state: 'unavailable' };
    const base = { state: 'ok' as const, default: offered.default };
    if (workItemKey === null) return { ...base, models: await withCapacity(offered.models) };
    const [models, resolved] = await Promise.all([
      withCapacity(offered.models),
      resolveQuietly(workItemKey, toHostedModelOffer(offered), ctx),
    ]);
    return { ...base, models, resolved };
  },

  /**
   * What each named card's hosted doors preselect (MOTIR-12500): per card, the model a
   * model-less Continue or Fix resolves to and the model a model-less review runs on —
   * the same two rules the start path runs, so a door opens on the model an untouched
   * press uses. motir-ai and the organisation's layer are read ONCE for every card.
   * Keys are upper-cased and de-duplicated; the caller caps them at
   * {@link MAX_RESOLVED_CARDS}. Only motir-ai's silence is `unavailable`.
   */
  async readCardResolutions(
    workItemKeys: readonly string[],
    ctx: ServiceContext,
  ): Promise<HostedCardResolutionsDto> {
    const offered = await hostedRunModelService.listOfferedModels();
    if (offered.state === 'unavailable') return { state: 'unavailable' };
    const offer = toHostedModelOffer(offered);
    const gate = await openGateQuietly(ctx);
    const keys = [...new Set(workItemKeys.map((k) => k.trim().toUpperCase()).filter(Boolean))];
    const cards: Record<string, HostedCardResolutionDto> = {};
    // A few cards at a time: each takes its own transactions, and a Workbench page of
    // 200 must not hold the pool.
    for (let i = 0; i < keys.length; i += RESOLUTION_CONCURRENCY) {
      const batch = keys.slice(i, i + RESOLUTION_CONCURRENCY);
      const entries = await Promise.all(
        batch.map(async (key) => [key, await cardResolution(key, offer, gate, ctx)] as const),
      );
      for (const [key, value] of entries) cards[key] = value;
    }
    return { state: 'ok', cards };
  },
};
