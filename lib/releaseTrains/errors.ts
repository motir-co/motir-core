// The release trains' typed refusals (Story MOTIR-7138 · MOTIR-13852). Each carries a
// stable `code` and its own data, so a caller maps it to a status and renders its own
// sentence: no message here is shown to a person. Kept free of the Prisma client.

/** Every refusal of `releaseTrainService` except a missing project's. */
export abstract class ReleaseTrainError extends Error {
  abstract readonly code: string;
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class ProjectNotLiveError extends ReleaseTrainError {
  readonly code = 'PROJECT_NOT_LIVE' as const;
  constructor(readonly projectId: string) {
    super('Release trains belong to a live project, and this project is not live.');
  }
}

export class ReleaseTrainNotFoundError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_NOT_FOUND' as const;
  constructor(readonly trainId: string) {
    super('This project has no such release train.');
  }
}

export class ReleaseTrainInvalidNameError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_INVALID_NAME' as const;
  constructor(readonly max: number) {
    super(`A release train needs a name of at most ${max} characters.`);
  }
}

export class ReleaseTrainRepositoryRequiredError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_REPOSITORY_REQUIRED' as const;
  constructor() {
    super('A release train names at least one repository.');
  }
}

export class ReleaseTrainUnknownRepositoryError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_UNKNOWN_REPOSITORY' as const;
  constructor(readonly repositoryId: string) {
    super('A release train names repositories of its own project only.');
  }
}

export class ReleaseTrainRepositoryTakenError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_REPOSITORY_TAKEN' as const;
  constructor(
    readonly repository: { id: string; name: string },
    readonly train: { id: string; name: string },
  ) {
    super(`${repository.name} is already in the ${train.name} release train.`);
  }
}

export class ReleaseTrainCalendarVersionCollisionError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_CALENDAR_VERSION_COLLISION' as const;
  constructor(
    readonly version: string,
    readonly firstDate: string,
    readonly secondDate: string,
  ) {
    super(
      `${firstDate} and ${secondDate} would both be named ${version}. ` +
        'Use the semantic or the free-name version scheme, or change the cadence.',
    );
  }
}

export class ReleaseTrainArchiveBlockedError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_ARCHIVE_BLOCKED' as const;
  constructor(readonly upcomingCount: number) {
    super(`The release train still has ${upcomingCount} release(s) that have not gone out.`);
  }
}

export class ReleaseTrainInvalidCadenceError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_INVALID_CADENCE' as const;
  constructor() {
    super(
      'The cadence is weekly, every N weeks with a whole N of at least 1, monthly or quarterly.',
    );
  }
}

export class ReleaseTrainInvalidReleaseDateError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_INVALID_RELEASE_DATE' as const;
  constructor() {
    super('The next release date is a calendar day written YYYY-MM-DD.');
  }
}

export class ReleaseTrainInvalidTimezoneError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_INVALID_TIMEZONE' as const;
  constructor() {
    super('The timezone is not a known IANA zone.');
  }
}

export class ReleaseTrainInvalidVersionError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_INVALID_VERSION' as const;
  constructor() {
    super(
      'A semantic or free-name release train carries a version, and a calendar one carries none.',
    );
  }
}

export class ReleaseTrainScheduleUnboundedError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_SCHEDULE_UNBOUNDED' as const;
  constructor(readonly nextReleaseDate: string) {
    super(`No three upcoming releases can be reached from ${nextReleaseDate}.`);
  }
}

export class ReleaseTrainDuplicateReleaseDateError extends ReleaseTrainError {
  readonly code = 'RELEASE_TRAIN_DUPLICATE_RELEASE_DATE' as const;
  constructor(
    readonly trainId: string,
    readonly releaseDate: string,
  ) {
    super(`The release train already has a release on ${releaseDate}.`);
  }
}
