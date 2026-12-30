import type { Prisma } from '@/generated/prisma/client';

/**
 * Does this project have a release train? (Story MOTIR-7137 · MOTIR-13808)
 *
 * The ONE place that question is asked. No release train model exists yet, so the
 * answer is `false` for every project. When release trains get a table, its query
 * replaces this body; the signature stays, and `projectPhaseService` then refuses to
 * send a live project back to developing with no change of its own.
 */
export async function projectHasReleaseTrain(
  _projectId: string,
  _tx: Prisma.TransactionClient,
): Promise<boolean> {
  return false;
}
