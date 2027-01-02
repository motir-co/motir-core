import type {
  ProjectReleaseDto,
  ReleasePageCardDto,
  ReleasePageDto,
  ReleasePageGroupDto,
} from '@/lib/dto/releases';
import type { Release } from '@/generated/prisma/client';
import { toProjectReleaseDto } from '@/lib/mappers/releaseMappers';
import { ReleaseNotFoundError } from '@/lib/releases/errors';
import { releaseRepository } from '@/lib/repositories/releaseRepository';
import { workItemRepository, type ReleasePageCardRow } from '@/lib/repositories/workItemRepository';
import { assertLive, browsableProjectId, type Keyed } from '@/lib/services/releaseService';
import { workflowsService } from '@/lib/services/workflowsService';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import type { Prisma } from '@/generated/prisma/client';

/**
 * ONE RELEASE, WITH WHAT IS IN IT (Story MOTIR-7139 · MOTIR-13921), for everyone who can
 * browse its live project. The refusals come in `releaseService`'s order, so a person
 * without access is never told whether a release exists.
 *
 * ⚠️ THE NUMBERS ARE COUNTED OVER THE RELEASE, by status, in one read. The progress and the
 * number on each group are sums of that one answer, so they agree whichever page is open.
 */

/** As many as the items list, the backlog and the sprint report show. */
export const RELEASE_PAGE_SIZE = 50;

type OneRelease = Keyed & { releaseId: string };

async function findRelease(
  { releaseId, ...at }: OneRelease,
  tx: Prisma.TransactionClient,
): Promise<Release> {
  const projectId = await browsableProjectId(at, tx);
  await assertLive(projectId, at.key, tx);
  const release = await releaseRepository.findById(releaseId, projectId, at.ctx.workspaceId, tx);
  if (!release) throw new ReleaseNotFoundError(releaseId);
  return release;
}

const toPageCard = (row: ReleasePageCardRow): ReleasePageCardDto => ({
  id: row.id,
  key: row.identifier,
  title: row.title,
  kind: row.kind,
  points: row.points,
});

export const releasePageService = {
  /** The release alone, which the page needs to know before it sends anything. */
  async getRelease(at: OneRelease): Promise<ProjectReleaseDto> {
    return toProjectReleaseDto(await withWorkspaceContext(at.ctx, (tx) => findRelease(at, tx)));
  },

  async readPage({ page: asked, ...at }: OneRelease & { page: number }): Promise<ReleasePageDto> {
    const { workspaceId } = at.ctx;
    return withWorkspaceContext(at.ctx, async (tx) => {
      const release = await findRelease(at, tx);
      const statuses = await workflowsService.listStatusesByProject(
        release.projectId,
        workspaceId,
        tx,
      );
      const counted = new Map(
        (await workItemRepository.countInReleaseByStatus(release.id, workspaceId, tx)).map(
          (row) => [row.status, row],
        ),
      );
      const held = statuses.flatMap((status) => {
        const counts = counted.get(status.key);
        return counts ? [{ status, counts }] : [];
      });

      const progress = { cards: 0, doneCards: 0, points: 0, donePoints: 0, cardsWithoutPoints: 0 };
      for (const { status, counts } of held) {
        progress.cards += counts.cards;
        progress.points += counts.points;
        progress.cardsWithoutPoints += counts.cards - counts.withPoints;
        if (status.category !== 'done') continue;
        progress.doneCards += counts.cards;
        progress.donePoints += counts.points;
      }

      const last = Math.max(1, Math.ceil(progress.cards / RELEASE_PAGE_SIZE));
      const page = Math.min(asked, last);
      const skip = (page - 1) * RELEASE_PAGE_SIZE;
      const rows = await workItemRepository.findPageInRelease(
        release.id,
        workspaceId,
        { statusKeys: held.map(({ status }) => status.key), skip, take: RELEASE_PAGE_SIZE },
        tx,
      );

      const groups: ReleasePageGroupDto[] = [];
      let before = 0;
      for (const { status, counts } of held) {
        const cards = rows.filter((row) => row.status === status.key).map(toPageCard);
        if (cards.length > 0) {
          groups.push({
            status: status.key,
            label: status.label,
            category: status.category,
            count: counts.cards,
            continued: before < skip,
            cards,
          });
        }
        before += counts.cards;
      }
      return {
        release: toProjectReleaseDto(release),
        progress,
        groups,
        page,
        pageSize: RELEASE_PAGE_SIZE,
      };
    });
  },
};
