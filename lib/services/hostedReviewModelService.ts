import 'server-only';

import {
  resolveReviewModel,
  type HostedModelOffer,
  type OrgHostedModelLayer,
  type ReviewModelSource,
} from '@/lib/hosted/resolveHostedModel';
import { toProjectHostedModelLayer } from '@/lib/mappers/projectHostedAgentSettingsMappers';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { hostedRunModelService, toHostedModelOffer } from '@/lib/services/hostedRunModelService';
import {
  orgHostedModelResolutionService,
  type OrgModelChoiceGate,
} from '@/lib/services/orgHostedModelResolutionService';
import { withWorkspaceContext } from '@/lib/workspaces/context';

// THE ONE ANSWER TO "WHICH MODEL DOES A HOSTED REVIEW OF THIS PROJECT'S CARD RUN ON
// WHEN NOBODY PICKS ONE?" (MOTIR-10843; one helper since MOTIR-12500).
//
// Two callers ask it and must never disagree: the start path (`startReview`, a press
// with no model) and the picker's resolutions read (`readCardResolutions`, the model a
// Review door opens on). Both go through {@link hostedReviewModelService.layersFor},
// which decides WHICH layers apply to the card's project, and then
// {@link hostedReviewModelService.resolve}, the precedence itself. A door can then only
// preselect the model the press would run.
//
// The layers are per PROJECT, not per organisation: the project's own Review model
// (MOTIR-12498) wins over the organisation's, and both apply only while the org
// qualifies for model choice — the project has no tier of its own.

/** The layers a project's review resolves through. Each is null while the org does not
 *  qualify for model choice (or that layer stored none). */
export interface HostedReviewLayers {
  org: Pick<OrgHostedModelLayer, 'review'> | null;
  project: Pick<OrgHostedModelLayer, 'review'> | null;
}

export const hostedReviewModelService = {
  /**
   * The layers that apply to a review of a card in `projectId`: the project's own Review
   * model and the organisation's, gated together. A caller resolving many cards opens
   * the org gate once and passes it as `gate`; omitted, it is opened here.
   */
  async layersFor(
    projectId: string,
    ctx: { userId: string; workspaceId: string },
    gate?: OrgModelChoiceGate,
  ): Promise<HostedReviewLayers> {
    const [row, opened] = await Promise.all([
      withWorkspaceContext(ctx, (tx) => projectRepository.findHostedModelOverrides(projectId, tx)),
      gate ?? orgHostedModelResolutionService.openGate(ctx),
    ]);
    const read = await opened.layers(row ? toProjectHostedModelLayer(row) : null);
    return { org: read.layer, project: read.project };
  },

  /** The precedence over already-read layers: `resolveReviewModel`. Null only when
   *  nothing is offered. */
  resolve(
    offer: Pick<HostedModelOffer, 'models' | 'reviewAgentDefault' | 'default'>,
    layers: HostedReviewLayers,
  ): { model: string; source: ReviewModelSource } | null {
    return resolveReviewModel(offer, layers.org, layers.project);
  },

  /**
   * The model a review press with no model runs on. `undefined` when motir-ai cannot
   * answer or offers nothing: the start path's own model step then refuses it with its
   * typed error.
   */
  async modelForProject(
    projectId: string,
    ctx: { userId: string; workspaceId: string },
  ): Promise<string | undefined> {
    const [offered, layers] = await Promise.all([
      hostedRunModelService.listOfferedModels(),
      hostedReviewModelService.layersFor(projectId, ctx),
    ]);
    if (offered.state === 'unavailable') return undefined;
    return (
      hostedReviewModelService.resolve(toHostedModelOffer(offered), layers)?.model ?? undefined
    );
  },
};
