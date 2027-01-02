import type { CardReleaseDto, ReleaseCardsReviewDto } from '@/lib/dto/releases';
import { RELEASE_VERSION_MAX_LENGTH } from './limits';

/**
 * Why a release is refused (Story MOTIR-7138 · MOTIR-13852). Each `code` is the contract
 * the page reads; the message is for a log. A missing project and a missing permission
 * keep the shipped refusals of `lib/projects/errors.ts`.
 */

/** A developing project ships continuously: it has no releases for anyone. */
export class ProjectNotLiveError extends Error {
  readonly code = 'PROJECT_NOT_LIVE' as const;
  constructor(readonly projectId: string) {
    super(`Project ${projectId} is not live, so it has no releases.`);
    this.name = 'ProjectNotLiveError';
  }
}

/** No release of this project has the id, one deleted a moment ago included. */
export class ReleaseNotFoundError extends Error {
  readonly code = 'RELEASE_NOT_FOUND' as const;
  constructor(readonly releaseId: string) {
    super(`Release ${releaseId} was not found.`);
    this.name = 'ReleaseNotFoundError';
  }
}

/** The release has gone out, so it can be neither edited nor deleted. */
export class ReleaseAlreadyReleasedError extends Error {
  readonly code = 'RELEASE_ALREADY_RELEASED' as const;
  constructor(readonly releaseId: string) {
    super(`Release ${releaseId} has already gone out.`);
    this.name = 'ReleaseAlreadyReleasedError';
  }
}

export class ReleaseVersionRequiredError extends Error {
  readonly code = 'RELEASE_VERSION_REQUIRED' as const;
  constructor() {
    super('A release needs a version.');
    this.name = 'ReleaseVersionRequiredError';
  }
}

export class ReleaseVersionTooLongError extends Error {
  readonly code = 'RELEASE_VERSION_TOO_LONG' as const;
  constructor() {
    super(`A release's version can have at most ${RELEASE_VERSION_MAX_LENGTH} characters.`);
    this.name = 'ReleaseVersionTooLongError';
  }
}

export class ReleaseDateInvalidError extends Error {
  readonly code = 'RELEASE_DATE_INVALID' as const;
  constructor() {
    super('A release date must be a calendar day written YYYY-MM-DD.');
    this.name = 'ReleaseDateInvalidError';
  }
}

/** Another release of the project has the version. Carries it as it would have been stored. */
export class ReleaseVersionTakenError extends Error {
  readonly code = 'RELEASE_VERSION_TAKEN' as const;
  constructor(readonly version: string) {
    super(`This project already has a release ${version}.`);
    this.name = 'ReleaseVersionTakenError';
  }
}

/** The release takes no cards: it has gone out, or its day is over (MOTIR-13913). */
export class ReleaseNotOpenError extends Error {
  readonly code = 'RELEASE_NOT_OPEN' as const;
  constructor(
    /** The project's open release with the earliest date, or null when none is open. */
    readonly nextOpenRelease: Pick<CardReleaseDto, 'id' | 'version' | 'releaseDate'> | null,
  ) {
    super('The release is not open, so it takes no cards.');
    this.name = 'ReleaseNotOpenError';
  }
}

/** Picked cards are finished, and a finished card joins no release. */
export class ReleaseCardDoneError extends Error {
  readonly code = 'RELEASE_CARD_DONE' as const;
  constructor(readonly cards: { id: string; key: string; title: string }[]) {
    super(`Finished cards can't be added to a release: ${cards.map((c) => c.key).join(', ')}.`);
    this.name = 'ReleaseCardDoneError';
  }
}

/** Started cards would go back to To Do and were not all confirmed. Carries the review. */
export class ReleaseMoveUnconfirmedError extends Error {
  readonly code = 'RELEASE_MOVE_UNCONFIRMED' as const;
  constructor(readonly review: ReleaseCardsReviewDto) {
    super(
      `Cards would move to To Do and are not all confirmed: ${review.movesToToDo
        .map((c) => c.key)
        .join(', ')}.`,
    );
    this.name = 'ReleaseMoveUnconfirmedError';
  }
}
