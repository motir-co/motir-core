// Typed errors for the build-directly launch (Story MOTIR-8363 · MOTIR-13206). The one
// per-domain error module: the build record service throws these so a raw Prisma or
// validation failure never escapes the boundary, and callers discriminate on `code`.

import type { DirectDeployState } from '@/generated/prisma/client';

export type BuildRecordErrorCode = 'invalid_build_record' | 'build_record_not_found';

/**
 * The build record service refused a write: `invalid_build_record` for an outcome or input
 * it will not store, `build_record_not_found` for a progress write or a settle naming a
 * choice the bound workspace holds no record for.
 */
export class InvalidBuildRecordError extends Error {
  readonly code: BuildRecordErrorCode;
  constructor(code: BuildRecordErrorCode, message: string) {
    super(message);
    this.name = 'InvalidBuildRecordError';
    this.code = code;
  }
}

export type BuildLaunchErrorCode =
  | 'build_launch_choice_not_found'
  | 'build_launch_not_build_directly';

/**
 * The launch was handed a choice id that does not resolve in the caller's workspace, or
 * that belongs to another person. One error for both, so a forged id learns nothing.
 * Thrown before any write.
 */
export class BuildLaunchChoiceNotFoundError extends Error {
  readonly code: BuildLaunchErrorCode = 'build_launch_choice_not_found';
  constructor() {
    super('No build-directly choice with this id exists for you in this workspace.');
    this.name = 'BuildLaunchChoiceNotFoundError';
  }
}

/** The recorded pick is not the build-directly pick, so there is nothing to launch. */
export class BuildLaunchNotBuildDirectlyError extends Error {
  readonly code: BuildLaunchErrorCode = 'build_launch_not_build_directly';
  constructor() {
    super('This choice is not the build-directly pick, so it cannot be launched.');
    this.name = 'BuildLaunchNotBuildDirectlyError';
  }
}

export type DirectDeployErrorCode =
  | 'direct_deploy_not_found'
  | 'direct_deploy_not_failed'
  | 'direct_deploy_not_going_online'
  | 'direct_deploy_no_build_record';

/**
 * A deploy could not be recorded or moved: the bound workspace holds no such deploy, the
 * deploy is not in the state the move starts from, or the project was not built directly.
 * `state` is the state the deploy was found in, null when no deploy was found.
 */
export class DirectDeployTransitionError extends Error {
  constructor(
    readonly code: DirectDeployErrorCode,
    readonly state: DirectDeployState | null = null,
  ) {
    super(`The deploy could not move: ${code}${state ? ` (it is ${state})` : ''}.`);
    this.name = 'DirectDeployTransitionError';
  }
}

export type DirectChangeErrorCode =
  | 'invalid_change'
  | 'change_not_found'
  | 'change_no_build_record';

/**
 * The change-record service refused a call: `invalid_change` for a change text or a credits
 * figure it will not store, `change_not_found` for a record the bound workspace does not
 * hold, `change_no_build_record` for a project with no launch record or no derived use case.
 * Thrown before any write.
 */
export class DirectChangeError extends Error {
  constructor(readonly code: DirectChangeErrorCode) {
    super(`The change could not be recorded: ${code}.`);
    this.name = 'DirectChangeError';
  }
}
