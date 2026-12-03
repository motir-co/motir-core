import 'server-only';

import type { Prisma } from '@/generated/prisma/client';
import {
  fetchOrgTiers,
  getProjectPlannerModelOverrides,
  setProjectPlannerModelOverrides,
} from '@/lib/ai/motirAiClient';
import { isMotirAiUnreadable, OrgModelChoiceNotQualifiedError } from '@/lib/ai/errors';
import type { ProjectPlannerModelAddress, ProjectPlannerModelOverridesRead } from '@/lib/ai/types';
import { orgQualifiesForHostedModelChoice } from '@/lib/billing/modelChoiceQualification';
import { projectRepository } from '@/lib/repositories/projectRepository';
import type { ProjectHostedModelOverridesRow } from '@/lib/repositories/projectRepository';
import { organizationRepository } from '@/lib/repositories/organizationRepository';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { hostedRunModelService } from '@/lib/services/hostedRunModelService';
import { orgAiModelsRoomService } from '@/lib/services/orgAiModelsRoomService';
import {
  orgHostedModelResolutionService,
  toOrgHostedModelLayer,
  type OrgModelChoiceGate,
} from '@/lib/services/orgHostedModelResolutionService';
import { withOrgServiceWriteContext } from '@/lib/organizations/context';
import { withWorkspaceContext, type WorkspaceContext } from '@/lib/workspaces/context';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import { HostedModelNotOfferedError, HostedModelsUnavailableError } from '@/lib/hostedRuns/errors';
import { WORK_ITEM_DIFFICULTIES } from '@/lib/issues/difficulty';
import {
  highestDifficulty,
  isDesignRun,
  resolveHostedModel,
  type HostedModelOffer,
} from '@/lib/hosted/resolveHostedModel';
import {
  hasRunModelChoice,
  toHostedModelOverrideColumns,
  toProjectHostedModelLayer,
  toProjectPlannerModelsDto,
  toProjectRunModelsReadyDto,
} from '@/lib/mappers/projectHostedAgentSettingsMappers';
import {
  isProjectPlannerModelKey,
  PROJECT_MODEL_KEYS,
  type HostedAgentOfferedModelDto,
  type ProjectHostedAgentSettingsDto,
  type ProjectModelListDto,
  type ProjectPlannerModelKeyDto,
  type ResolvedWorkItemHostedModelDto,
  type UpdateProjectHostedAgentSettingsInput,
} from '@/lib/dto/projectHostedAgentSettings';

// A project's MODEL OVERRIDES (Story MOTIR-6989 · MOTIR-6993, widened to every
// function by MOTIR-12498): which model each AI function uses on this project.
//
// TWO STORES, ONE READ. The run-side choices (review agent, the four difficulty
// levels, the design run) are six nullable `project` columns, resolved here by
// `resolveHostedModel` / `resolveReviewModel`. The planning-side ones (Planning,
// Guide, Debug, Ask) live in motir-ai beside its org layer, because motir-ai's one
// planner-model resolver is what bills and runs those jobs; this service reads and
// writes them over its door. motir-ai's offers are read fresh on every call, never
// cached, never copied.
//
// A project has no tier of its own: every choice applies only while its
// ORGANISATION qualifies for model choice (meta, or Pro and above). Below that the
// choices are kept, not used, and each list reads `locked` with no model id.
//
// Gates follow the rooms' two keys (design MOTIR-6991 / MOTIR-12497): a READ asks
// for `work_item:edit` (the Motir agent room's VIEW key), a WRITE for
// `ai:configure`. A write is all or nothing: a model its list does not offer is
// refused (`HostedModelNotOfferedError` / motir-ai's `PlannerModelNotOfferedError`,
// 422) before anything is written; a locked org is refused
// (`OrgModelChoiceNotQualifiedError`, 403); while the tier or an offer cannot be
// read, nothing is saved (503).

type OfferRead =
  | { state: 'ok'; offer: HostedModelOffer; models: HostedAgentOfferedModelDto[] }
  | { state: 'unavailable' };

async function readRunOffer(): Promise<OfferRead> {
  const offered = await hostedRunModelService.listOfferedModels();
  if (offered.state === 'unavailable') return { state: 'unavailable' };
  return {
    state: 'ok',
    offer: {
      models: offered.models.map((m) => m.id),
      default: offered.default,
      defaultsByDifficulty: offered.defaultsByDifficulty,
      reviewAgentDefault: offered.reviewAgentDefault,
      designRunDefault: offered.designRunDefault,
    },
    models: offered.models.map((m) => ({ id: m.id, provider: m.provider })),
  };
}

/** motir-ai's offer, or the typed error that it could not be read. */
async function readOffer(): Promise<HostedModelOffer> {
  const read = await readRunOffer();
  if (read.state === 'unavailable') {
    throw new HostedModelsUnavailableError('motir-ai could not be reached');
  }
  return read.offer;
}

type Qualification = 'qualifies' | 'locked' | 'unreadable';

/** The run side's tier read. An unknown tier is UNREADABLE here — a room must not
 *  show a lock it cannot vouch for (resolution reads it as not qualifying). */
async function qualificationOf(organizationId: string, isMeta: boolean): Promise<Qualification> {
  if (isMeta) return 'qualifies';
  const tiers = await fetchOrgTiers([organizationId]);
  if (tiers === null) return 'unreadable';
  const tierKey = tiers.get(organizationId) ?? null;
  return orgQualifiesForHostedModelChoice({ isMeta: false, tierKey }) ? 'qualifies' : 'locked';
}

async function resolveProjectByKeyInTx(
  key: string,
  workspaceId: string,
  tx: Prisma.TransactionClient,
): Promise<{ id: string }> {
  const project = await projectRepository.findByIdentifier(
    workspaceId,
    key.trim().toUpperCase(),
    tx,
  );
  if (!project) throw new ProjectNotFoundError(key);
  return project;
}

async function organizationIdInTx(
  workspaceId: string,
  tx: Prisma.TransactionClient,
): Promise<string> {
  const workspace = await workspaceRepository.findByIdInTx(workspaceId, tx);
  // The context just bound this workspace for this caller, so it exists.
  /* v8 ignore next */
  if (!workspace) throw new Error(`workspace ${workspaceId} not found`);
  return workspace.organizationId;
}

interface Gated {
  projectId: string;
  organizationId: string;
  row: ProjectHostedModelOverridesRow;
  canEdit: boolean;
}

/** Resolve the project, assert `key`, and read its run-side row — one transaction. */
async function gate(
  projectKey: string,
  ctx: WorkspaceContext,
  key: 'work_item:edit' | 'ai:configure',
): Promise<Gated> {
  return withWorkspaceContext(ctx, async (tx) => {
    const project = await resolveProjectByKeyInTx(projectKey, ctx.workspaceId, tx);
    await projectAccessService.assertPermission(project.id, ctx, key, tx);
    const row = await projectRepository.findHostedModelOverrides(project.id, tx);
    /* v8 ignore next -- the project was just resolved in this transaction */
    if (!row) throw new ProjectNotFoundError(projectKey);
    const held = await projectAccessService.getPermissions(project.id, ctx, tx);
    return {
      projectId: project.id,
      organizationId: await organizationIdInTx(ctx.workspaceId, tx),
      row,
      canEdit: held.has('ai:configure'),
    };
  });
}

/** The org row — its id is server-resolved from the workspace, so the service read is safe. */
async function readOrg(organizationId: string) {
  const org = await withOrgServiceWriteContext(organizationId, (tx) =>
    organizationRepository.findByIdInTx(organizationId, tx),
  );
  /* v8 ignore next -- `workspace.organization_id` is a foreign key */
  if (!org) throw new Error(`organization ${organizationId} not found`);
  return org;
}

const addressOf = (
  gated: Pick<Gated, 'projectId' | 'organizationId'>,
  ctx: WorkspaceContext,
): ProjectPlannerModelAddress => ({
  coreOrganizationId: gated.organizationId,
  coreWorkspaceId: ctx.workspaceId,
  coreProjectId: gated.projectId,
});

/** motir-ai's planning-side read, or null when it cannot answer. */
async function readPlanner(
  address: ProjectPlannerModelAddress,
): Promise<ProjectPlannerModelOverridesRead | null> {
  try {
    return await getProjectPlannerModelOverrides(address);
  } catch (err) {
    if (isMotirAiUnreadable(err)) return null;
    throw err;
  }
}

const UNREADABLE: ProjectModelListDto = { state: 'unreadable' };
const ASSIST_KEYS: readonly ProjectPlannerModelKeyDto[] = ['guide', 'debug', 'ask'];

/** Validate a patch's shape: known keys only, each a model id or null (blank = null). */
function normalizePatch(
  patch: UpdateProjectHostedAgentSettingsInput,
): UpdateProjectHostedAgentSettingsInput {
  const out: UpdateProjectHostedAgentSettingsInput = {};
  for (const key of PROJECT_MODEL_KEYS) {
    const value: unknown = patch[key];
    if (value === undefined) continue;
    if (value === null || (typeof value === 'string' && value.trim() === '')) {
      out[key] = null;
      continue;
    }
    out[key] = typeof value === 'string' ? value.trim() : String(value);
  }
  return out;
}

export const projectHostedAgentSettingsService = {
  /**
   * Every function's row on three lists — Planning, Guide · Debug · Ask, and the run
   * functions — each `ready`, `locked` or `unreadable` on its own. Gated on
   * `work_item:edit` — the Motir agent room's VIEW key and the key the hosted START
   * asserts. A non-browser gets 404 (no existence leak); a browser without the key, 403.
   *
   * Throws: `ProjectNotFoundError` (404), `PermissionDeniedError` (403).
   */
  async get(projectKey: string, ctx: WorkspaceContext): Promise<ProjectHostedAgentSettingsDto> {
    const gated = await gate(projectKey, ctx, 'work_item:edit');
    const org = await readOrg(gated.organizationId);
    const [qualification, offer, planner, roomContext] = await Promise.all([
      qualificationOf(gated.organizationId, org.isMeta),
      readRunOffer(),
      readPlanner(addressOf(gated, ctx)),
      orgAiModelsRoomService.context(gated.organizationId),
    ]);

    let runs: ProjectModelListDto;
    if (qualification === 'unreadable' || offer.state === 'unavailable') runs = UNREADABLE;
    else if (qualification === 'locked') {
      runs = { state: 'locked', keptChoices: hasRunModelChoice(gated.row) };
    } else {
      runs = toProjectRunModelsReadyDto(
        gated.row,
        offer.offer,
        offer.models,
        toOrgHostedModelLayer(org),
        gated.canEdit,
      );
    }
    const noDifficulty =
      offer.state === 'ok'
        ? resolveHostedModel({
            difficulty: null,
            project: null,
            offered: offer.offer,
            org: null,
            design: false,
          })
        : undefined;
    return {
      organization: { name: org.name, planName: roomContext.planName },
      planning: planner
        ? toProjectPlannerModelsDto(planner, ['planning'], gated.canEdit)
        : UNREADABLE,
      assist: planner ? toProjectPlannerModelsDto(planner, ASSIST_KEYS, gated.canEdit) : UNREADABLE,
      runs,
      noDifficulty:
        noDifficulty === undefined
          ? null
          : { effective: noDifficulty?.model ?? null, source: noDifficulty?.source ?? null },
    };
  },

  /**
   * Set or reset any subset of the ten functions — all or nothing. An absent key is
   * untouched, `null` resets it to inherit. Asserts `ai:configure`; every model is
   * checked against its own list before anything is written.
   *
   * Throws: `ProjectNotFoundError` (404), `PermissionDeniedError` (403),
   * `OrgModelChoiceNotQualifiedError` (403, the org is below the tier),
   * `HostedModelNotOfferedError` / `PlannerModelNotOfferedError` /
   * `PlannerModelUnreachableError` (422, nothing written),
   * `HostedModelsUnavailableError` / `MotirAiUnavailableError` (503).
   */
  async update(
    projectKey: string,
    patch: UpdateProjectHostedAgentSettingsInput,
    ctx: WorkspaceContext,
  ): Promise<ProjectHostedAgentSettingsDto> {
    const valid = normalizePatch(patch);
    const gated = await gate(projectKey, ctx, 'ai:configure');
    const keys = Object.keys(valid) as (keyof typeof valid)[];
    const plannerChanges = keys.filter(isProjectPlannerModelKey).map((key) => ({
      function: key,
      model: valid[key] ?? null,
    }));
    const columns = toHostedModelOverrideColumns(valid);
    const runModels = Object.values(columns);

    // 1. Every check, before any write.
    if (runModels.length > 0) {
      const org = await readOrg(gated.organizationId);
      const qualification = await qualificationOf(gated.organizationId, org.isMeta);
      if (qualification === 'unreadable') {
        throw new HostedModelsUnavailableError('the organisation’s plan could not be read');
      }
      if (qualification === 'locked') {
        throw new OrgModelChoiceNotQualifiedError(gated.organizationId);
      }
      const offer = await readOffer();
      for (const model of runModels) {
        if (model !== null && !offer.models.includes(model)) {
          throw new HostedModelNotOfferedError(model);
        }
      }
    }
    const address = addressOf(gated, ctx);
    if (plannerChanges.length > 0) {
      const read = await getProjectPlannerModelOverrides(address);
      if (!read.qualifies) throw new OrgModelChoiceNotQualifiedError(gated.organizationId);
      const offered = new Set(read.offered.map((m) => m.id));
      for (const { model } of plannerChanges) {
        if (model !== null && !offered.has(model)) throw new HostedModelNotOfferedError(model);
      }
      // 2. motir-ai writes its four all or nothing (and probes each model).
      await setProjectPlannerModelOverrides(address, {
        changes: plannerChanges,
        actorCoreUserId: ctx.userId,
      });
    }
    // 3. The run-side columns, re-gated with the writing transaction.
    if (runModels.length > 0) {
      await withWorkspaceContext(ctx, async (tx) => {
        await projectAccessService.assertPermission(gated.projectId, ctx, 'ai:configure', tx);
        await projectRepository.updateHostedModelOverrides(gated.projectId, columns, tx);
      });
    }
    return this.get(projectKey, ctx);
  },

  /**
   * The model a hosted run on this card uses: a leaf's difficulty, or a parent's
   * highest difficulty among its unfinished leaf descendants, resolved against the
   * project's layer and the organisation's (both only while the org qualifies) and
   * motir-ai's offer; a design run (every unfinished leaf a design card) takes the
   * design-run branch first. `null` when nothing is offered. Reads only — the caller
   * has already authorized the card. Pass `offer` when the caller already holds
   * motir-ai's answer, so one request asks it once, and `gate` when it already opened
   * the organisation's gate, so a read resolving many cards reads the org row and its
   * tier once (MOTIR-12500).
   *
   * Throws: `HostedModelsUnavailableError` (motir-ai cannot answer and no `offer`).
   */
  async resolveForWorkItem(
    workItemId: string,
    ctx: WorkspaceContext,
    offer?: HostedModelOffer,
    gate?: OrgModelChoiceGate,
  ): Promise<ResolvedWorkItemHostedModelDto | null> {
    const read = await withWorkspaceContext(ctx, async (tx) => {
      const [item] = await workItemRepository.findByIds([workItemId], tx);
      if (!item) return null;
      const children = await workItemRepository.findChildren(item.id, tx);
      const leaves = await workItemRepository.findUnfinishedLeafDifficulties(
        item.id,
        ctx.workspaceId,
        tx,
      );
      const overrides = await projectRepository.findHostedModelOverrides(item.projectId, tx);
      return { fromLeaves: children.length > 0, leaves, overrides };
    });
    if (!read || !read.overrides) return null;
    const difficulty = highestDifficulty(
      read.leaves.map((l) => l.difficulty),
      WORK_ITEM_DIFFICULTIES,
    );
    const design = isDesignRun(read.leaves);
    const overrides = toProjectHostedModelLayer(read.overrides);
    const [offered, layers] = await Promise.all([
      offer ?? readOffer(),
      (gate ? Promise.resolve(gate) : orgHostedModelResolutionService.openGate(ctx)).then((g) =>
        g.layers(overrides),
      ),
    ]);
    const resolved = resolveHostedModel({
      difficulty,
      project: layers.project,
      offered,
      org: layers.layer,
      design,
    });
    if (!resolved) return null;
    return { ...resolved, difficulty, fromLeaves: read.fromLeaves, design };
  },
};
