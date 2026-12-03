import 'server-only';

import {
  resolveReviewModel,
  type HostedModelOffer,
  type OrgHostedModelLayer,
  type ReviewModelSource,
} from '@/lib/hosted/resolveHostedModel';
import { hostedRunModelService, toHostedModelOffer } from '@/lib/services/hostedRunModelService';
import { orgHostedModelResolutionService } from '@/lib/services/orgHostedModelResolutionService';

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
// The layers are per PROJECT, not per organisation. Today only the organisation's
// review-agent model applies; MOTIR-12498 adds the project's own Review override,
// which wins over it. That change belongs in `layersFor` (read the project's choice)
// and `resolve` (pass it to `resolveReviewModel`) and nowhere else — but the client
// still has to learn its new provenance source to label it, so it is not a
// server-only change.

/** The layers a project's review resolves through. `org` is null while the org does
 *  not qualify for model choice (or stored none). */
export interface HostedReviewLayers {
  org: Pick<OrgHostedModelLayer, 'review'> | null;
}

export const hostedReviewModelService = {
  /**
   * The layers that apply to a review of a card in `projectId`. A caller resolving many
   * cards reads the organisation's layer once and passes it as `org`; omitted, it is
   * read here.
   */
  async layersFor(
    // The project the card belongs to: unused until MOTIR-12498 reads its own Review
    // override, and taken now so neither caller has to change shape when it does.
    _projectId: string,
    ctx: { userId: string; workspaceId: string },
    org?: OrgHostedModelLayer | null,
  ): Promise<HostedReviewLayers> {
    return {
      org:
        org !== undefined ? org : (await orgHostedModelResolutionService.readOrgLayer(ctx)).layer,
    };
  },

  /** The precedence over already-read layers: `resolveReviewModel`. Null only when
   *  nothing is offered. */
  resolve(
    offer: Pick<HostedModelOffer, 'models' | 'reviewAgentDefault' | 'default'>,
    layers: HostedReviewLayers,
  ): { model: string; source: ReviewModelSource } | null {
    return resolveReviewModel(offer, layers.org);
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
