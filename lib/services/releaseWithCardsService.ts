import type { CreateReleaseWithCardsInput, ProjectReleaseDto } from '@/lib/dto/releases';
import { RELEASE_SAVE_BUDGET } from '@/lib/services/releaseCardWrites';
import { releaseService, type Keyed } from '@/lib/services/releaseService';
import { workItemReleaseService } from '@/lib/services/workItemReleaseService';
import { withWorkspaceContext } from '@/lib/workspaces/context';

/**
 * A release created WITH its cards (Story MOTIR-7139 · MOTIR-13916): both are stored, or
 * neither is. Creating it takes `project:administer` and choosing cards takes the
 * permission to edit cards, each asked by the service that owns it. A picked card that is
 * done refuses the whole save: the person chose it by name.
 */
export const releaseWithCardsService = {
  async createRelease({
    input: { cardIds, confirmedCardIds, ...release },
    ...at
  }: Keyed & { input: CreateReleaseWithCardsInput }): Promise<ProjectReleaseDto> {
    if (cardIds.length === 0) return releaseService.createRelease({ ...at, input: release });
    return withWorkspaceContext(
      at.ctx,
      async (tx) => {
        const created = await releaseService.createRelease({ ...at, input: release }, tx);
        await workItemReleaseService.saveCards(
          { ...at, cardIds: [...new Set(cardIds)], releaseId: created.id, confirmedCardIds },
          tx,
        );
        return created;
      },
      RELEASE_SAVE_BUDGET,
    );
  },
};
