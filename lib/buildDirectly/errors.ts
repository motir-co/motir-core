// Typed errors for the build-directly launch (Story MOTIR-8363 · MOTIR-13206). The one
// per-domain error module: the build record service throws these so a raw Prisma or
// validation failure never escapes the boundary, and callers discriminate on `code`.

import type { DirectDeployState } from '@/generated/prisma/client';
import type { DirectChangeRunningDto } from '@/lib/dto/directChangeThread';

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
  | 'direct_deploy_no_build_record'
  | 'direct_deploy_app_expired';

/**
 * A deploy could not be recorded or moved: the bound workspace holds no such deploy, the
 * deploy is not in the state the move starts from, the project was not built directly, or
 * its app has expired.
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

/** Why the Change conversation refused a read, a send or a settle. */
export type DirectChangeConversationErrorCode =
  | 'direct_change_not_build_directly'
  | 'direct_change_first_build_pending'
  | 'direct_change_app_expired'
  | 'direct_change_already_running'
  | 'direct_change_boundary_unreadable'
  | 'direct_change_turn_not_found'
  | 'direct_change_empty_turn'
  | 'direct_change_turn_too_long';

/** The HTTP status each refusal answers with. */
export const DIRECT_CHANGE_CONVERSATION_STATUS: Record<DirectChangeConversationErrorCode, number> =
  {
    direct_change_not_build_directly: 404,
    direct_change_first_build_pending: 409,
    direct_change_app_expired: 409,
    direct_change_already_running: 409,
    direct_change_boundary_unreadable: 503,
    direct_change_turn_not_found: 404,
    direct_change_empty_turn: 400,
    direct_change_turn_too_long: 400,
  };

/**
 * The Change conversation refused. `running` is set on `direct_change_already_running`
 * alone: the change that is being written, so the refusal can point at it.
 */
export class DirectChangeConversationError extends Error {
  constructor(
    readonly code: DirectChangeConversationErrorCode,
    readonly running: DirectChangeRunningDto | null = null,
  ) {
    super(`The change conversation refused: ${code}.`);
    this.name = 'DirectChangeConversationError';
  }
}

/** The two credit refusals a send answers: the first build's launch codes, unchanged. */
export type DirectChangeCreditRefusalCode = 'no_credit' | 'budget_exhausted';

/** A send refused because the organization has no credit to spend on it (402). */
export class DirectChangeCreditRefusedError extends Error {
  constructor(readonly code: DirectChangeCreditRefusalCode) {
    super(`The change was not sent: ${code}.`);
    this.name = 'DirectChangeCreditRefusedError';
  }
}

/** Why a confirm, or the retry of a failed change, was refused. Closed. */
export type DirectChangeConfirmRefusalCode =
  | 'change_not_build_directly'
  | 'change_first_build_not_succeeded'
  | 'change_app_expired'
  | 'change_summary_not_current'
  | 'change_already_running'
  | 'no_credit'
  | 'budget_exhausted'
  | 'credit_standing_unreadable'
  | 'gateway_key_unavailable'
  | 'change_not_retryable';

/** The HTTP status each confirm refusal answers with. */
export const DIRECT_CHANGE_CONFIRM_STATUS: Record<DirectChangeConfirmRefusalCode, number> = {
  change_not_build_directly: 409,
  change_first_build_not_succeeded: 409,
  change_app_expired: 409,
  change_summary_not_current: 409,
  change_already_running: 409,
  no_credit: 402,
  budget_exhausted: 402,
  credit_standing_unreadable: 503,
  gateway_key_unavailable: 409,
  change_not_retryable: 409,
};

/**
 * A confirm, or a retry, started no change (Story MOTIR-9816 · MOTIR-13582). `running` is
 * set on `change_already_running` alone: the change that is being written, so the
 * refusal can point at it.
 */
export class DirectChangeConfirmRefusedError extends Error {
  constructor(
    readonly code: DirectChangeConfirmRefusalCode,
    readonly running: DirectChangeRunningDto | null = null,
    options?: ErrorOptions,
  ) {
    super(`The change was not started: ${code}.`, options);
    this.name = 'DirectChangeConfirmRefusedError';
  }
}
