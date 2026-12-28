import type { Prisma } from '@/generated/prisma/client';
import type { BuildRunCreditsDto } from '@/lib/dto/directRunCredit';
import { toBuildRunCreditsDto } from '@/lib/mappers/directRunCreditMappers';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { directRunCreditRepository } from '@/lib/repositories/directRunCreditRepository';

/**
 * One build's recorded runs read together, its first build and each change, oldest first, with
 * their sum (Story MOTIR-8367 · MOTIR-13658). It runs in the caller's transaction, whose bound
 * workspace decides what it can see, and writes and asks nothing.
 *
 * Null when that workspace cannot see the build, which is not the same as a build that has no
 * runs: that one answers an empty list and a total of zero.
 */
export async function listRunCreditsForBuild(
  buildRecordId: string,
  tx: Prisma.TransactionClient,
): Promise<BuildRunCreditsDto | null> {
  const build = await buildRecordRepository.findById(buildRecordId, tx);
  if (!build) return null;
  const rows = await directRunCreditRepository.listByBuildRecord(buildRecordId, tx);
  return toBuildRunCreditsDto(build, rows);
}
