import type {
  ReleaseStage,
  ReleaseTrainCadence,
  ReleaseVersionScheme,
} from '@/generated/prisma/enums';

// The release-train shapes as they cross the DTO boundary (Story MOTIR-7138 ·
// MOTIR-13852). The three value sets are the schema's own, re-exported, so no second
// spelling exists. Every date is a `YYYY-MM-DD` calendar day in the train's timezone,
// never an instant.

export { ReleaseStage, ReleaseTrainCadence, ReleaseVersionScheme } from '@/generated/prisma/enums';

/** One scheduled release of a train. */
export interface ReleaseDto {
  id: string;
  version: string;
  releaseDate: string;
  stage: ReleaseStage;
}

/** A repository a train ships. `id` is the project's repository row. */
export interface ReleaseTrainRepositoryDto {
  id: string;
  name: string;
}

export interface ReleaseTrainDto {
  id: string;
  name: string;
  repositories: ReleaseTrainRepositoryDto[];
  cadence: ReleaseTrainCadence;
  /** N on the every-N-weeks cadence, otherwise null. */
  cadenceWeeks: number | null;
  /** The day the schedule steps from. */
  nextReleaseDate: string;
  timezone: string;
  versionScheme: ReleaseVersionScheme;
  /** The semantic or free-name version; null on the calendar scheme. */
  version: string | null;
  paused: boolean;
  archived: boolean;
  /** The train's next three releases that have not gone out, soonest first. */
  releases: ReleaseDto[];
}

/** What a create sends. */
export interface CreateReleaseTrainInput {
  name: string;
  repositoryIds: string[];
  cadence: ReleaseTrainCadence;
  cadenceWeeks?: number | null;
  nextReleaseDate: string;
  timezone: string;
  /** Calendar when left out. */
  versionScheme?: ReleaseVersionScheme;
  version?: string | null;
}

/** What an edit sends: a field left out keeps its stored value. */
export type UpdateReleaseTrainInput = Partial<CreateReleaseTrainInput>;
