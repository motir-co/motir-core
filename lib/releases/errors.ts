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
