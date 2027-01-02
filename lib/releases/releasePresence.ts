import type { Prisma } from '@/generated/prisma/client';
import { releaseRepository } from '@/lib/repositories/releaseRepository';

/**
 * Does this project have a release? (Story MOTIR-7138 · MOTIR-13852)
 *
 * The ONE place that question is asked. A release in either stage answers yes, because one
 * that has gone out stays on the project. `projectPhaseService` reads it to refuse sending
 * a live project back to developing, on its own transaction and under the project's row
 * lock, which every release write takes too.
 */
export async function projectHasRelease(
  projectId: string,
  workspaceId: string,
  tx: Prisma.TransactionClient,
): Promise<boolean> {
  return releaseRepository.existsForProject(projectId, workspaceId, tx);
}
