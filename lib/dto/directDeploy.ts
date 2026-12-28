// DTOs for the direct deploy (Story MOTIR-13272 · MOTIR-13486): what crosses the service
// boundary. No Prisma model and no workspace id. The stored `failure_detail` stays behind
// too: it is for diagnosis, and the build page turns the code into words.
import type { DirectDeployFailureCode, DirectDeployState } from '@/generated/prisma/client';

export interface DirectDeployDTO {
  id: string;
  projectRepositoryId: string;
  commitSha: string;
  state: DirectDeployState;
  /** Who asked for it; null once that person's account is erased. */
  requestedByUserId: string | null;
  buildRecordId: string | null;
  /** Why it failed; null unless `state` is `failed`. */
  failureReason: DirectDeployFailureCode | null;
  createdAt: Date;
  updatedAt: Date;
}

/** What the deploys asked for after the first build's came to: one went online, or none has. */
export type LaterDeploys = 'online' | 'not_online';

/** The first build's own deploy, and what came after it. */
export interface FirstBuildDeployDTO {
  deploy: DirectDeployDTO;
  /** Null while this deploy is the project's newest, which is the only one to try again. */
  later: LaterDeploys | null;
}

/** The repository row a deploy is asked for, read by the caller from a trusted source. */
export interface DeployRepositoryRow {
  id: string;
  workspaceId: string;
  projectId: string;
}

/** Why a deploy ended failed, as the release path reports it. */
export interface DeployFailure {
  reason: DirectDeployFailureCode;
  detail?: string | null;
}
