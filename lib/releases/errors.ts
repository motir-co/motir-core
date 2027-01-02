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
    super(
      'This project is not live, so it has no releases. Nothing was saved. Leave ' +
        '`releaseVersion` out: a card of this project is in no release.',
    );
    this.name = 'ProjectNotLiveError';
  }
}

/** No release of this project has the id, or the version, one deleted a moment ago included. */
export class ReleaseNotFoundError extends Error {
  readonly code = 'RELEASE_NOT_FOUND' as const;
  constructor(readonly release: string) {
    super(
      `This project has no release "${release}". Nothing was saved. Send the version of one of ` +
        "its releases, which are listed on the project's Releases page.",
    );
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

/** Cards as the sentence of a refusal names them: by key and title. */
const nameCards = (cards: readonly { key: string; title: string }[]): string =>
  cards.map(({ key, title }) => `${key} "${title}"`).join(', ');

/**
 * The release takes no cards: it has gone out, or its day is over (MOTIR-13913).
 *
 * ⚠️ This sentence and the two below are all that an agent reading only text is given, so
 * each says what was refused, which cards it is about and what to send next (MOTIR-13919).
 */
export class ReleaseNotOpenError extends Error {
  readonly code = 'RELEASE_NOT_OPEN' as const;
  constructor(
    /** The project's open release with the earliest date, or null when none is open. */
    readonly nextOpenRelease: CardReleaseDto | null,
  ) {
    super(
      'This release takes no cards: it has gone out, or its date has passed. Nothing was ' +
        'saved. ' +
        (nextOpenRelease
          ? `The next open release is "${nextOpenRelease.version}", on ${nextOpenRelease.releaseDate}.`
          : 'This project has no open release. A person can create one on its Releases page.'),
    );
    this.name = 'ReleaseNotOpenError';
  }
}

/** A delete that said nothing about the release's cards, and it has some (MOTIR-13922). */
export class ReleaseHasCardsError extends Error {
  readonly code = 'RELEASE_HAS_CARDS' as const;
  /** `cardCount` is the total its page shows: archived cards are not in it. */
  constructor(readonly cardCount: number) {
    super(
      `This release has ${cardCount} card(s). Nothing was deleted. Say where they go with ` +
        '`moveCardsTo`: the id of another open release, or null to take them out.',
    );
    this.name = 'ReleaseHasCardsError';
  }
}

/** Picked cards are finished, and a finished card joins no release. */
export class ReleaseCardDoneError extends Error {
  readonly code = 'RELEASE_CARD_DONE' as const;
  constructor(readonly cards: { id: string; key: string; title: string }[]) {
    super(
      `A card that is done can't be put into a release: ${nameCards(cards)}. Nothing was saved. ` +
        'Its release can only be cleared.',
    );
    this.name = 'ReleaseCardDoneError';
  }
}

/** Started cards would go back to To Do and were not all confirmed. Carries the review. */
export class ReleaseMoveUnconfirmedError extends Error {
  readonly code = 'RELEASE_MOVE_UNCONFIRMED' as const;
  constructor(readonly review: ReleaseCardsReviewDto) {
    const { movesToToDo, parentsToToDo } = review;
    super(
      `Started work would go back to To Do and has to be run again: ${nameCards(movesToToDo)}. ` +
        (parentsToToDo.length > 0
          ? `These parents would follow to To Do: ${nameCards(parentsToToDo)}. `
          : '') +
        'Nothing was saved. To accept this, send the same update again with `confirmToDoKeys`: ' +
        `${JSON.stringify(movesToToDo.map((card) => card.key))}.`,
    );
    this.name = 'ReleaseMoveUnconfirmedError';
  }
}
