import type { BuildRecord } from '@/generated/prisma/client';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';

/** Row → DTO. Deliberately drops the workspace id. */
export function toBuildRecordDTO(row: BuildRecord): BuildRecordDTO {
  return {
    id: row.id,
    choiceId: row.choiceId,
    userId: row.userId,
    projectId: row.projectId,
    repositoryId: row.repositoryId,
    hostingUseCase: row.hostingUseCase,
    gatewayKeyRef: row.gatewayKeyRef,
    generationJobId: row.generationJobId,
    outcome: row.outcome,
    claimedAt: row.claimedAt,
    failureCode: row.failureCode,
    failureMessage: row.failureMessage,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    releaseStartedAt: row.releaseStartedAt,
    expiredAt: row.expiredAt,
    standingUnreadable: row.standingUnreadable,
  };
}
