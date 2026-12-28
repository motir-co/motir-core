import type { BuildRecord, DirectRunCredit } from '@/generated/prisma/client';
import type { BuildRunCreditsDto, DirectRunCreditRunDto } from '@/lib/dto/directRunCredit';

/**
 * One run, by named fields only: the row's workspace and its gateway key reference stay in the
 * row. The use case is the build record's, the one place it is derived into.
 */
function toRunDto(row: DirectRunCredit, build: BuildRecord): DirectRunCreditRunDto {
  return {
    id: row.id,
    runKind: row.runKind,
    generationJobId: row.generationJobId,
    hostingUseCase: build.hostingUseCase,
    segment: row.segment,
    outcome: row.outcome,
    figureFinal: row.isFinal,
    credits: row.creditsSpent,
    createdAt: row.createdAt.toISOString(),
  };
}

/** A build's runs in the order given, with the sum of their figures. */
export function toBuildRunCreditsDto(
  build: BuildRecord,
  rows: readonly DirectRunCredit[],
): BuildRunCreditsDto {
  return {
    buildRecordId: build.id,
    runs: rows.map((row) => toRunDto(row, build)),
    totalCredits: rows.reduce((sum, row) => sum + row.creditsSpent, 0),
  };
}
