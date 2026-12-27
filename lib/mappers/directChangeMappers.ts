import type {
  BuildRecord,
  DirectChange,
  DirectChangeOutcome,
  DirectDeploy,
  GenerationJobStatus,
} from '@/generated/prisma/client';
import type {
  ChangeDeployRefDTO,
  ChangeHistoryEntryDTO,
  CurrentChangeDTO,
  DirectChangeDTO,
} from '@/lib/dto/directChange';

// Row → DTO for a change to a directly built app (Story MOTIR-9816 · MOTIR-13578). Every
// mapper drops the workspace id.

export function toDirectChangeDTO(row: DirectChange): DirectChangeDTO {
  return {
    id: row.id,
    projectId: row.projectId,
    projectRepositoryId: row.projectRepositoryId,
    requestedByUserId: row.requestedByUserId,
    changeText: row.changeText,
    hostingUseCase: row.hostingUseCase,
    generationJobId: row.generationJobId,
    outcome: row.outcome,
    commitSha: row.commitSha,
    refusalCode: row.refusalCode,
    creditsSpent: row.creditsSpent,
    createdAt: row.createdAt,
  };
}

export function toChangeDeployRefDTO(row: DirectDeploy): ChangeDeployRefDTO {
  return {
    id: row.id,
    state: row.state,
    failureReason: row.failureCode,
    updatedAt: row.updatedAt,
  };
}

export function toCurrentChangeDTO(
  row: DirectChange,
  jobStatus: GenerationJobStatus | null,
  deploy: DirectDeploy | null,
): CurrentChangeDTO {
  return {
    change: toDirectChangeDTO(row),
    jobStatus,
    deploy: deploy ? toChangeDeployRefDTO(deploy) : null,
  };
}

/**
 * A change request's history line. `outcome` is the outcome to show: the caller resolves
 * a succeeded change against its commit's deploy.
 */
export function toChangeHistoryEntryDTO(
  row: DirectChange,
  outcome: DirectChangeOutcome | null,
  requestedByName: string | null,
): ChangeHistoryEntryDTO {
  return {
    kind: 'change',
    id: row.id,
    requestedByUserId: row.requestedByUserId,
    requestedByName,
    changeText: row.changeText,
    at: row.createdAt,
    outcome,
    creditsSpent: row.creditsSpent,
  };
}

/** The first build's history line, read from the launch's record. */
export function toBuildHistoryEntryDTO(
  row: BuildRecord,
  requestedByName: string | null,
): ChangeHistoryEntryDTO {
  return {
    kind: 'build',
    id: row.id,
    requestedByUserId: row.userId,
    requestedByName,
    changeText: null,
    at: row.claimedAt,
    outcome: null,
    creditsSpent: null,
  };
}
