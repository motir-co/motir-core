// DTOs for a change to a directly built app (Story MOTIR-9816 · MOTIR-13578): what crosses
// the service boundary. No Prisma model, no workspace id, and no credential: a change
// record holds ids, the change text, the outcome, the refusal code, the commit and a
// credits figure, and nothing here carries a gateway key or any reference to one.
import type {
  DirectChangeOutcome,
  DirectChangeRefusalCode,
  DirectDeployFailureCode,
  DirectDeployState,
  GenerationJobStatus,
  HostingUseCase,
} from '@/generated/prisma/client';

export interface DirectChangeDTO {
  id: string;
  projectId: string;
  projectRepositoryId: string;
  /** Who asked; null once that person's account is erased. */
  requestedByUserId: string | null;
  changeText: string;
  hostingUseCase: HostingUseCase;
  /** The change job that ran it; null for a refused request, and until the job starts. */
  generationJobId: string | null;
  /** How the change job ended; null while the change has not settled. */
  outcome: DirectChangeOutcome | null;
  /** The commit the change produced; null when it produced none. */
  commitSha: string | null;
  /** Why it was refused; null on every record that was not. */
  refusalCode: DirectChangeRefusalCode | null;
  /** Whole credits. Null means no figure is recorded; zero means nothing was spent. */
  creditsSpent: number | null;
  createdAt: Date;
}

/** The deploy of a change's commit, as the run status reads it. */
export interface ChangeDeployRefDTO {
  id: string;
  state: DirectDeployState;
  failureReason: DirectDeployFailureCode | null;
  updatedAt: Date;
}

/** The app's newest change that names a job, with that job's stored status and its commit's deploy. */
export interface CurrentChangeDTO {
  change: DirectChangeDTO;
  /** Null when the job row is gone. */
  jobStatus: GenerationJobStatus | null;
  /** Null until the change has a commit and that commit has a deploy. */
  deploy: ChangeDeployRefDTO | null;
}

/** One line of the Change history: the first build, or one change request. */
export interface ChangeHistoryEntryDTO {
  kind: 'build' | 'change';
  /** The change record's id, or the build record's for the first build. */
  id: string;
  requestedByUserId: string | null;
  /** A display name, never an email; null when the person is gone. */
  requestedByName: string | null;
  /** Null on the first-build entry. */
  changeText: string | null;
  /** When it was asked for: the record's creation, or the build's claim. */
  at: Date;
  /**
   * Null on the first-build entry and while a change runs. A succeeded change reads
   * `live` only once its commit's deploy is online, `failed` when that deploy failed,
   * and null while it is going online.
   */
  outcome: DirectChangeOutcome | null;
  creditsSpent: number | null;
}

export interface ChangeHistoryPageDTO {
  entries: ChangeHistoryEntryDTO[];
  /** True while change records remain after this page. */
  hasMore: boolean;
  /** The cursor of the next page; null on the last page. */
  nextCursor: string | null;
}
