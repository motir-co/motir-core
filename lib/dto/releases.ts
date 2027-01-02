// A project's releases as they cross the DTO boundary (Story MOTIR-7138). A release
// belongs to the project, which its repositories are already linked to. `releaseDate` is
// a `YYYY-MM-DD` calendar day, never an instant, so it carries no timezone.

import type { WorkItemKindDto } from '@/lib/dto/workItems';

export type ProjectReleaseStage = 'planned' | 'released';

export interface ProjectReleaseDto {
  id: string;
  version: string;
  releaseDate: string;
  /** What is in the release, as typed, line breaks included. Null when not written yet. */
  description: string | null;
  stage: ProjectReleaseStage;
  /** Whether it takes cards: it is planned, and its day is not over in UTC. */
  open: boolean;
}

/** The release a card is in (MOTIR-13913). */
export type CardReleaseDto = Pick<ProjectReleaseDto, 'id' | 'version' | 'releaseDate' | 'stage'>;

/** One card of a release review. */
export interface ReleaseReviewCardDto {
  id: string;
  key: string;
  title: string;
  kind: WorkItemKindDto;
  /** The status key. */
  status: string;
  /** The topmost picked parent that brings the card; null when none above it was picked. */
  pickedParentId: string | null;
}

/**
 * What putting cards into a release, or taking them out, would do, and what the save
 * did. `leaving`, `keepsStatus` and `movesToToDo` are also in `added`.
 */
export interface ReleaseCardsReviewDto {
  /** Every card that gets the release, children included. */
  added: ReleaseReviewCardDto[];
  /** Cards left as they are because they are done. */
  skippedDone: ReleaseReviewCardDto[];
  /** Cards that leave another release, each with that release. */
  leaving: (ReleaseReviewCardDto & { release: CardReleaseDto })[];
  /** Cards at Planning or To plan. */
  keepsStatus: ReleaseReviewCardDto[];
  /** Started cards that go back to To Do. */
  movesToToDo: ReleaseReviewCardDto[];
  /** Parents, picked or not, whose own status would follow their children to To Do. */
  parentsToToDo: ReleaseReviewCardDto[];
  /** Cards that are already as asked. */
  unchanged: ReleaseReviewCardDto[];
  /** Cards that leave their release for none. */
  cleared: ReleaseReviewCardDto[];
}

/** What a create sends. */
export interface CreateReleaseInput {
  version: string;
  releaseDate: string;
  description: string | null;
}

/** A create that brings existing cards into the release, in the same save. */
export interface CreateReleaseWithCardsInput extends CreateReleaseInput {
  cardIds: string[];
  /** The cards the person was told would go back to To Do. */
  confirmedCardIds: string[];
}

/** What an edit sends: a field left out keeps its stored value. */
export type UpdateReleaseInput = Partial<CreateReleaseInput>;
