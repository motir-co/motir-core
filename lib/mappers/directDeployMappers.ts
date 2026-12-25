import type { DirectDeploy } from '@/generated/prisma/client';
import type { DirectDeployDTO } from '@/lib/dto/directDeploy';

/** Row → DTO. Deliberately drops the workspace id and the diagnostic failure detail. */
export function toDirectDeployDTO(row: DirectDeploy): DirectDeployDTO {
  return {
    id: row.id,
    projectRepositoryId: row.projectRepositoryId,
    commitSha: row.commitSha,
    state: row.state,
    requestedByUserId: row.requestedByUserId,
    buildRecordId: row.buildRecordId,
    failureReason: row.failureCode,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
