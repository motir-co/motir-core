import type { Prisma } from '@/generated/prisma/client';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { releaseTrainRepository } from '@/lib/repositories/releaseTrainRepository';

/**
 * Does this project have a release train? (Story MOTIR-7137 · MOTIR-13808; its query,
 * MOTIR-13852)
 *
 * The ONE place that question is asked. ANY train row answers yes, an archived one
 * included: the releases it shipped stay on the project. `projectPhaseService` reads it
 * to refuse sending a live project back to developing.
 *
 * It reads on the caller's transaction, and finds the workspace itself so that the train
 * read carries it in its own WHERE. A project that does not exist has no train.
 */
export async function projectHasReleaseTrain(
  projectId: string,
  tx: Prisma.TransactionClient,
): Promise<boolean> {
  const project = await projectRepository.findById(projectId, tx);
  if (!project) return false;
  return releaseTrainRepository.existsForProject(projectId, project.workspaceId, tx);
}
