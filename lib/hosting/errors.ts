// Typed errors for HOSTING a Motir repository (Story MOTIR-9791). The decision of
// record is MOTIR-5769 (page cmvrcywwc00jkhpr1zvvnike8, version 1). Kept free of
// Prisma so the operator deploy check and the deploy port can import them without
// a database. The suggested HTTP mapping is on each class.

/** One failing manifest field: its dotted path (`null` for the document itself)
 *  and a one-line reason. */
export interface HostingManifestIssue {
  field: string | null;
  reason: string;
}

/** The repository has no hosting manifest at that ref. The caller passes `null`
 *  when the file is absent; the parser never looks for one itself. → 422 */
export class HostingManifestMissingError extends Error {
  readonly code = 'HOSTING_MANIFEST_MISSING' as const;
  constructor(readonly fileName: string) {
    super(`No hosting manifest: the repository has no ${fileName} at its root.`);
    this.name = 'HostingManifestMissingError';
  }
}

/**
 * The hosting manifest is not valid JSON, or a field is missing or invalid.
 * `field` names the FIRST failing field in the record's field order (`null` when
 * the text does not parse at all); `issues` lists every failing field, so one run
 * shows them all. → 422
 */
export class HostingManifestInvalidError extends Error {
  readonly code = 'HOSTING_MANIFEST_INVALID' as const;
  readonly field: string | null;
  readonly reason: string;
  constructor(readonly issues: readonly HostingManifestIssue[]) {
    const first = issues[0] ?? { field: null, reason: 'invalid' };
    super(
      `Invalid hosting manifest: ${first.field ?? 'the document'} — ${first.reason}` +
        (issues.length > 1 ? ` (and ${issues.length - 1} more)` : ''),
    );
    this.name = 'HostingManifestInvalidError';
    this.field = first.field;
    this.reason = first.reason;
  }
}

// ── The application record and its releases (Story MOTIR-9797 · MOTIR-10026) ──

/** A customer repository (seed source `organization`) is never hosted by Motir
 *  (Decision MOTIR-5769, D1). → 409 */
export class CustomerRepositoryNotDeployableError extends Error {
  readonly code = 'CUSTOMER_REPOSITORY_NOT_DEPLOYABLE' as const;
  constructor(readonly projectRepositoryId: string) {
    super(`Repository ${projectRepositoryId} is a customer repository; Motir does not host it.`);
    this.name = 'CustomerRepositoryNotDeployableError';
  }
}

/** The repository has left Motir in a takeover, or its application is being
 *  handed over, in its grace window or handed over: nothing Motir runs deploys
 *  it again (Story MOTIR-9800 · MOTIR-12127). → 409 */
export class RepositoryTakenOverError extends Error {
  readonly code = 'REPOSITORY_TAKEN_OVER' as const;
  constructor(readonly projectRepositoryId: string) {
    super(`Repository ${projectRepositoryId} has been taken over; Motir no longer deploys it.`);
    this.name = 'RepositoryTakenOverError';
  }
}

/** The repository row names no repository that exists yet. → 409 */
export class RepositoryNotEstablishedError extends Error {
  readonly code = 'REPOSITORY_NOT_ESTABLISHED' as const;
  constructor(
    readonly projectRepositoryId: string,
    readonly state: string,
  ) {
    super(`Repository ${projectRepositoryId} is not established (state ${state}).`);
    this.name = 'RepositoryNotEstablishedError';
  }
}

/** The repository has no hosting target, so there is nowhere to run it. → 409 */
export class HostingTargetMissingError extends Error {
  readonly code = 'HOSTING_TARGET_MISSING' as const;
  constructor(readonly projectRepositoryId: string) {
    super(`Repository ${projectRepositoryId} has no hosting target.`);
    this.name = 'HostingTargetMissingError';
  }
}

/** A release move outside the edge table, or one whose release already moved
 *  (`actual` is then its current state, or null when it no longer exists). → 409 */
export class IllegalReleaseTransitionError extends Error {
  readonly code = 'ILLEGAL_RELEASE_TRANSITION' as const;
  constructor(
    readonly releaseId: string,
    readonly from: string,
    readonly to: string,
    readonly actual: string | null,
  ) {
    super(
      `Release ${releaseId} cannot move ${from} → ${to}` +
        (actual === from ? '.' : ` (it is ${actual ?? 'gone'}).`),
    );
    this.name = 'IllegalReleaseTransitionError';
  }
}

/** The release belongs to another application. → 409 */
export class ReleaseNotOfApplicationError extends Error {
  readonly code = 'RELEASE_NOT_OF_APPLICATION' as const;
  constructor(
    readonly releaseId: string,
    readonly applicationId: string,
  ) {
    super(`Release ${releaseId} is not a release of application ${applicationId}.`);
    this.name = 'ReleaseNotOfApplicationError';
  }
}

/** No hosted application (or repository row) by that id. → 404 */
export class ApplicationNotFoundError extends Error {
  readonly code = 'APPLICATION_NOT_FOUND' as const;
  constructor(readonly id: string) {
    super(`No hosted application for ${id}.`);
    this.name = 'ApplicationNotFoundError';
  }
}

/** The step of a serverless or Fly application's preparation for a takeover
 *  that failed (MOTIR-12132). */
export type HostedApplicationHandoverStep =
  | 'set_state'
  | 'revoke_credential'
  | 'delete_environment'
  | 'delete_variables';

/**
 * Preparing an application for its repository's transfer stopped at `step`.
 * Every step is look-before-act, so running it again repairs it; the takeover
 * fails before the repository moves. `detail` never carries a credential. → 502
 */
export class HostedApplicationHandoverError extends Error {
  readonly code = 'HOSTED_APPLICATION_HANDOVER_FAILED' as const;
  constructor(
    readonly projectRepositoryId: string,
    readonly step: HostedApplicationHandoverStep,
    readonly detail: string,
  ) {
    super(`Preparing ${projectRepositoryId} for its transfer failed at ${step}: ${detail}`);
    this.name = 'HostedApplicationHandoverError';
  }
}

// ── Database exports of a grace-window application (MOTIR-12134) ────────────

/** An export of an application whose target keeps no database Motir can dump —
 *  an AWS application's database leaves with its account. → 422 */
export class ExportTargetUnsupportedError extends Error {
  readonly code = 'EXPORT_TARGET_UNSUPPORTED' as const;
  constructor(
    readonly applicationId: string,
    readonly target: string,
  ) {
    super(`Application ${applicationId} on ${target} has no database Motir can export.`);
    this.name = 'ExportTargetUnsupportedError';
  }
}

const EXPORT_NOT_ALLOWED_MESSAGES = {
  not_in_grace: (id: string) => `Application ${id} is not in its grace window.`,
  final_needs_system: (id: string) =>
    `A final export of ${id} is taken by the stop, not by a person.`,
  on_demand_needs_admin: (id: string) =>
    `An on-demand export of ${id} is asked for by an organisation admin.`,
} as const;

/** The export is not allowed now: the application is not in its grace window, a
 *  `final` export was asked for by a person rather than the stop, or an
 *  on-demand one by no person at all. → 409 */
export class ExportNotAllowedError extends Error {
  readonly code = 'EXPORT_NOT_ALLOWED' as const;
  constructor(
    readonly applicationId: string,
    readonly reason: 'not_in_grace' | 'final_needs_system' | 'on_demand_needs_admin',
  ) {
    super(EXPORT_NOT_ALLOWED_MESSAGES[reason](applicationId));
    this.name = 'ExportNotAllowedError';
  }
}

/** No such export or application, another organisation's, or an export past its
 *  expiry — indistinguishable on purpose. → 404 */
export class ExportNotFoundError extends Error {
  readonly code = 'EXPORT_NOT_FOUND' as const;
  constructor(readonly id: string) {
    super(`No export or application ${id}.`);
    this.name = 'ExportNotFoundError';
  }
}

/** The dump or its upload failed; nothing was recorded and any partial object
 *  was deleted. Carries only `pg_dump`'s exit code or the store's HTTP status —
 *  never the connection string or a byte of `pg_dump`'s output. → 502 */
export class ExportFailedError extends Error {
  readonly code = 'EXPORT_FAILED' as const;
  constructor(
    readonly applicationId: string,
    readonly stage: 'database' | 'dump' | 'upload',
    readonly status: number | null,
  ) {
    super(
      `Exporting ${applicationId} failed at ${stage}` +
        (status === null ? '.' : ` (${stage === 'dump' ? 'exit code' : 'status'} ${status}).`),
    );
    this.name = 'ExportFailedError';
  }
}

/** An application that cannot be stopped: it is neither in its grace window
 *  nor already handed over (MOTIR-12135). Nothing was called. → 409 */
export class ApplicationNotStoppableError extends Error {
  readonly code = 'APPLICATION_NOT_STOPPABLE' as const;
  constructor(
    readonly applicationId: string,
    readonly state: string,
  ) {
    super(`Application ${applicationId} is ${state}, not in its grace window.`);
    this.name = 'ApplicationNotStoppableError';
  }
}

/**
 * A takeover asked for an application whose directly built app's expiry release has begun
 * and not finished (MOTIR-13526). The release is taking the application down and cannot be
 * undone, so the takeover is refused and nothing was written; once the release has finished
 * the application is no longer `live` and there is nothing left to take. It reaches a person
 * as the reason a repository takeover was refused, or as an AWS handover step's `lastError`.
 */
export class ApplicationReleaseInProgressError extends Error {
  readonly code = 'APPLICATION_RELEASE_IN_PROGRESS' as const;
  constructor(readonly applicationId: string) {
    super(`Application ${applicationId} has expired and is being taken down.`);
    this.name = 'ApplicationReleaseInProgressError';
  }
}

/** The step of a grace-window stop that failed (MOTIR-12135). */
export type ApplicationStopStep = 'stop_serving' | 'final_export' | 'delete_database' | 'record';

/**
 * A grace-window stop stopped at `step`; the application is still `grace` and
 * the next sweep or Stop now continues from that step. `detail` is the failing
 * call's error code or class name only — never a provider body or a
 * connection string. → 502
 */
export class ApplicationStopFailedError extends Error {
  readonly code = 'APPLICATION_STOP_FAILED' as const;
  constructor(
    readonly applicationId: string,
    readonly step: ApplicationStopStep,
    readonly detail: string,
  ) {
    super(`Stopping ${applicationId} failed at ${step} (${detail}).`);
    this.name = 'ApplicationStopFailedError';
  }
}

/** The step of production enablement that failed (MOTIR-10027). */
export type ProductionEnablementStep =
  | 'repository'
  | 'manifest'
  | 'application'
  | 'app'
  | 'credential'
  | 'environment'
  | 'secret'
  | 'variables'
  | 'record';

/**
 * Production enablement stopped at `step`. Every step is idempotent, so running
 * enablement again repairs it; the target variable is written last, so a failure
 * never leaves the workflow able to run. `detail` never carries a credential.
 * → 502
 */
export class ProductionEnablementFailedError extends Error {
  readonly code = 'PRODUCTION_ENABLEMENT_FAILED' as const;
  constructor(
    readonly projectRepositoryId: string,
    readonly step: ProductionEnablementStep,
    readonly detail: string,
  ) {
    super(`Production enablement of ${projectRepositoryId} failed at ${step}: ${detail}`);
    this.name = 'ProductionEnablementFailedError';
  }
}

/** The application's target runs on a database kind this story does not
 *  provision (the AWS target's managed database is its adapter story's). Refused
 *  before any provider call (MOTIR-10028). → 422 */
export class ProductionDatabaseKindUnsupportedError extends Error {
  readonly code = 'PRODUCTION_DATABASE_KIND_UNSUPPORTED' as const;
  constructor(readonly target: string) {
    super(`The ${target} target has no serverless Postgres production database.`);
    this.name = 'ProductionDatabaseKindUnsupportedError';
  }
}

/**
 * The database port could not create the production database. It carries the
 * provider's HTTP status and the error's code ONLY — never a message or a body,
 * either of which can hold a connection string — and nothing was written, so a
 * retry is safe (MOTIR-10028). → 502
 */
export class ProductionDatabaseProvisioningError extends Error {
  readonly code = 'PRODUCTION_DATABASE_PROVISIONING_FAILED' as const;
  constructor(
    readonly applicationId: string,
    readonly status: number | null,
    readonly causeCode: string,
  ) {
    super(
      `The production database of ${applicationId} could not be created (${causeCode}${
        status === null ? '' : `, HTTP ${status}`
      }).`,
    );
    this.name = 'ProductionDatabaseProvisioningError';
  }
}

/** The application's database URL is not stored, or fails to decrypt (wrong key
 *  or a tampered ciphertext). No value is returned (MOTIR-10028). → 500 */
export class ProductionDatabaseUnreadableError extends Error {
  readonly code = 'PRODUCTION_DATABASE_UNREADABLE' as const;
  constructor(
    readonly applicationId: string,
    readonly reason: 'absent' | 'undecryptable',
  ) {
    super(`The production database URL of ${applicationId} is ${reason}.`);
    this.name = 'ProductionDatabaseUnreadableError';
  }
}

/** A release of the application is still `building` or `releasing`; the caller
 *  retries or coalesces (MOTIR-10030). Nothing was written. → 409 */
export class ReleaseInProgressError extends Error {
  readonly code = 'RELEASE_IN_PROGRESS' as const;
  constructor(
    readonly applicationId: string,
    readonly releaseId: string,
    readonly state: string,
  ) {
    super(`Application ${applicationId} is already releasing (${releaseId} is ${state}).`);
    this.name = 'ReleaseInProgressError';
  }
}

/** The manifest's migration step did not succeed: its exit status, or a time-out.
 *  Caught by the release service into the release's `failure_reason` (MOTIR-10030). */
export class ReleaseMigrationFailedError extends Error {
  readonly code = 'RELEASE_MIGRATION_FAILED' as const;
  constructor(
    readonly releaseId: string,
    readonly exitCode: number | null,
    readonly timedOut: boolean,
  ) {
    super(
      `The migration of release ${releaseId} ${
        timedOut ? 'timed out' : `exited with status ${exitCode ?? 'unknown'}`
      }.`,
    );
    this.name = 'ReleaseMigrationFailedError';
  }
}

/**
 * The process running a release no longer holds it: its lease lapsed and the
 * release was settled as interrupted, so it must not migrate or deploy
 * (MOTIR-13481).
 */
export class ReleaseLeaseLostError extends Error {
  readonly code = 'RELEASE_LEASE_LOST' as const;
  constructor(readonly releaseId: string) {
    super(`Release ${releaseId} is no longer held by the process running it.`);
    this.name = 'ReleaseLeaseLostError';
  }
}

/** The step of a production release that failed (MOTIR-10030). `finish` is
 *  everything around the steps: settling the outgoing release's usage and
 *  recording the new one live (MOTIR-13481). */
export type ReleaseStep =
  | 'manifest'
  | 'database'
  | 'environment'
  | 'app'
  | 'migrate'
  | 'deploy'
  | 'finish';

/**
 * A production release step failed. It carries the step, the provider's HTTP
 * status and the error's code ONLY — never a message, which can hold an
 * environment value or a connection string (MOTIR-10030). → 502
 */
export class ReleaseDeployFailedError extends Error {
  readonly code = 'RELEASE_DEPLOY_FAILED' as const;
  constructor(
    readonly releaseId: string,
    readonly step: ReleaseStep,
    readonly status: number | null,
    readonly causeCode: string,
  ) {
    super(
      `Release ${releaseId} failed at ${step} (${causeCode}${status === null ? '' : `, HTTP ${status}`}).`,
    );
    this.name = 'ReleaseDeployFailedError';
  }
}

/** Where posting a release's GitHub deployment status stopped (MOTIR-10033). */
export type ReleaseStatusPostStep = 'repository' | 'deployment' | 'status';

/**
 * Posting a release's GitHub deployment status failed — the step and the HTTP
 * status ONLY. Thrown out of the status job so the job retries; it never reaches
 * the release's own state change, which committed before the job was enqueued.
 */
export class ReleaseStatusPostError extends Error {
  readonly code = 'RELEASE_STATUS_POST_FAILED' as const;
  constructor(
    readonly releaseId: string,
    readonly step: ReleaseStatusPostStep,
    readonly status: number | null,
  ) {
    super(
      `Release ${releaseId}: posting its deployment status failed at ${step}${status === null ? '' : ` (HTTP ${status})`}.`,
    );
    this.name = 'ReleaseStatusPostError';
  }
}

/** The actor may not roll back production: they do not hold the project's
 *  administration permission (MOTIR-10035). → 403 */
export class RollbackNotPermittedError extends Error {
  readonly code = 'ROLLBACK_NOT_PERMITTED' as const;
  constructor(readonly projectRepositoryId: string) {
    super(`Rolling back ${projectRepositoryId} needs the project's administration permission.`);
    this.name = 'RollbackNotPermittedError';
  }
}

/** The application has no release a rollback can restore — no previous
 *  pointer, or one that never went live (MOTIR-10035). → 409 */
export class NoPreviousReleaseError extends Error {
  readonly code = 'NO_PREVIOUS_RELEASE' as const;
  constructor(readonly applicationId: string) {
    super(`Application ${applicationId} has no previous release to roll back to.`);
    this.name = 'NoPreviousReleaseError';
  }
}

/** The step of a rollback that failed (MOTIR-10035). */
export type RollbackStep = 'app' | 'rollback' | 'verify';

/**
 * The deploy port's rollback failed — the step, the HTTP status and a code ONLY,
 * never the provider's message. Nothing moved: the previous release is still the
 * one serving and every row is as it was (MOTIR-10035). → 502
 */
export class RollbackFailedError extends Error {
  readonly code = 'ROLLBACK_FAILED' as const;
  constructor(
    readonly applicationId: string,
    readonly step: RollbackStep,
    readonly status: number | null,
    readonly causeCode: string,
  ) {
    super(
      `Rolling back ${applicationId} failed at ${step}: ${causeCode}${status === null ? '' : ` (HTTP ${status})`}.`,
    );
    this.name = 'RollbackFailedError';
  }
}

/** A release-history cursor that did not decode (MOTIR-10036). Thrown rather
 *  than swallowed, so the route answers 400 instead of restarting from the
 *  newest page for ever. → 400 */
export class InvalidReleaseCursorError extends Error {
  readonly code = 'INVALID_RELEASE_CURSOR' as const;
  constructor() {
    super('Invalid release cursor.');
    this.name = 'InvalidReleaseCursorError';
  }
}

/** An Apps room cursor that did not decode (MOTIR-13358). Thrown before any read, so a
 *  hand-edited token answers 400 instead of restarting from the first page. → 400 */
export class InvalidAppsCursorError extends Error {
  readonly code = 'INVALID_APPS_CURSOR' as const;
  constructor() {
    super('Invalid apps cursor.');
    this.name = 'InvalidAppsCursorError';
  }
}

// ── The idle policy (MOTIR-12107) ─────────────────────────────────────────────

/** A request's idle policy is not one the route takes — an unknown mode, or a
 *  window outside one minute to one day. `field` names which. → 400 */
export class InvalidIdlePolicyError extends Error {
  readonly code = 'INVALID_IDLE_POLICY' as const;
  constructor(readonly field: 'body' | 'mode' | 'idleSeconds') {
    super(`Invalid idle policy: ${field}.`);
    this.name = 'InvalidIdlePolicyError';
  }
}

/** Changing an application's idle policy needs the project's administration
 *  permission (MOTIR-12107). → 403 */
export class IdlePolicyNotPermittedError extends Error {
  readonly code = 'IDLE_POLICY_NOT_PERMITTED' as const;
  constructor(readonly projectRepositoryId: string) {
    super(
      `Changing ${projectRepositoryId}'s idle policy needs the project's administration permission.`,
    );
    this.name = 'IdlePolicyNotPermittedError';
  }
}

/** `always_on` is refused while the organisation's credit balance is below zero
 *  (Decision MOTIR-12100 §9) — for an application whose target can suspend; one
 *  that cannot has no other setting to take. A top-up lifts it. → 409 */
export class AlwaysOnRefusedOutOfCreditsError extends Error {
  readonly code = 'ALWAYS_ON_REFUSED_OUT_OF_CREDITS' as const;
  constructor(readonly applicationId: string) {
    super(`Always on is refused for ${applicationId} while its organisation is out of credits.`);
    this.name = 'AlwaysOnRefusedOutOfCreditsError';
  }
}

/** The application's target and shape cannot run the asked policy — the deploy
 *  port's refusal (`HOSTING_IDLE_POLICY_UNSUPPORTED`), carried with the target
 *  and shape the copy names. Nothing was stored or deployed. → 409 */
export class IdlePolicyUnsupportedForTargetError extends Error {
  readonly code = 'HOSTING_IDLE_POLICY_UNSUPPORTED' as const;
  constructor(
    readonly applicationId: string,
    readonly target: string,
    readonly shape: string | null,
    readonly mode: string,
  ) {
    super(
      `Application ${applicationId} on ${target}${shape ? ` (${shape})` : ''} cannot run the "${mode}" idle policy.`,
    );
    this.name = 'IdlePolicyUnsupportedForTargetError';
  }
}

/** The repository has no production application yet, so it has no idle policy
 *  to change: it gets one when production is first switched on. → 409 */
export class NoProductionApplicationError extends Error {
  readonly code = 'NO_PRODUCTION_APPLICATION' as const;
  constructor(readonly projectRepositoryId: string) {
    super(`Repository ${projectRepositoryId} has no production application yet.`);
    this.name = 'NoProductionApplicationError';
  }
}

/** The redeploy that applies the policy to the serving release failed; that
 *  release keeps serving with the stored policy, which did not change. The
 *  failed release row (`releaseId`) carries the step and code. → 502 */
export class IdlePolicyApplyFailedError extends Error {
  readonly code = 'IDLE_POLICY_APPLY_FAILED' as const;
  constructor(
    readonly applicationId: string,
    readonly releaseId: string,
  ) {
    super(`Applying the idle policy of ${applicationId} failed (release ${releaseId}).`);
    this.name = 'IdlePolicyApplyFailedError';
  }
}

// ── Who may open an application (MOTIR-12966) ───────────────────────────────────

/** A request's access is not `members_only` or `public`. Nothing was stored.
 *  → 400 */
export class InvalidApplicationAccessError extends Error {
  readonly code = 'INVALID_APPLICATION_ACCESS' as const;
  constructor(readonly field: 'body' | 'access') {
    super(`Invalid application access: ${field}.`);
    this.name = 'InvalidApplicationAccessError';
  }
}

/** Changing who may open an application needs the project's administration
 *  permission (MOTIR-12966). → 403 */
export class ApplicationAccessNotPermittedError extends Error {
  readonly code = 'APPLICATION_ACCESS_NOT_PERMITTED' as const;
  constructor(readonly projectRepositoryId: string) {
    super(
      `Changing ${projectRepositoryId}'s access needs the project's administration permission.`,
    );
    this.name = 'ApplicationAccessNotPermittedError';
  }
}

// ── The production logs read (MOTIR-12105) ────────────────────────────────────

/** A logs query whose `since` / `until` is not an instant, or whose window ends
 *  before it starts. → 400 */
export class InvalidLogRangeError extends Error {
  readonly code = 'INVALID_LOG_RANGE' as const;
  constructor(readonly field: 'since' | 'until') {
    super(`Invalid log range: ${field}.`);
    this.name = 'InvalidLogRangeError';
  }
}

/** A logs query whose `limit` is not a whole number from 1. → 400 */
export class InvalidLogLimitError extends Error {
  readonly code = 'INVALID_LOG_LIMIT' as const;
  constructor() {
    super('Invalid log limit.');
    this.name = 'InvalidLogLimitError';
  }
}

/** A logs cursor the target refused as not one of its own. The provider's words
 *  are not kept. → 400 */
export class InvalidLogCursorError extends Error {
  readonly code = 'INVALID_LOG_CURSOR' as const;
  constructor() {
    super('Invalid log cursor.');
    this.name = 'InvalidLogCursorError';
  }
}

// ── The stage events of a first-build generation job (Story MOTIR-8361 · MOTIR-13150) ──

/** A stage that is not one of the five a generation run reaches. → 400 */
export class GenerationStageInvalidError extends Error {
  readonly code = 'GENERATION_STAGE_INVALID' as const;
  constructor(readonly value: string) {
    super(`Not a generation stage: ${value}.`);
    this.name = 'GenerationStageInvalidError';
  }
}

/** A stage sentence that is not one plain line within the length limit, or that
 *  carries a word the product does not use. → 500 (it is a defect in the text map) */
export class GenerationStageTextInvalidError extends Error {
  readonly code = 'GENERATION_STAGE_TEXT_INVALID' as const;
  constructor(readonly reason: string) {
    super(`Invalid generation stage text: ${reason}.`);
    this.name = 'GenerationStageTextInvalidError';
  }
}

/** Another appender already took the next sequence number for this job; no second
 *  row was written. → 409 */
export class GenerationStageSequenceTakenError extends Error {
  readonly code = 'GENERATION_STAGE_SEQUENCE_TAKEN' as const;
  constructor(
    readonly generationJobId: string,
    readonly sequenceNumber: number,
  ) {
    super(`Job ${generationJobId} already has stage event ${sequenceNumber}.`);
    this.name = 'GenerationStageSequenceTakenError';
  }
}

// ── The release image of a directly built app (Story MOTIR-13272 · MOTIR-13493) ──

/** Where a release image build stopped. `container` covers a container that never
 *  started, ended with no exit code, ran out of time, or failed to build. */
export type DirectBuildImageStage =
  | 'repository'
  | 'namespace'
  | 'source'
  | 'credential'
  | 'container'
  | 'push'
  | 'digest';

/** No release image was produced. The detail names no secret: a source link or a
 *  registry login is never part of it. */
export class DirectBuildImageFailedError extends Error {
  readonly code = 'DIRECT_BUILD_IMAGE_FAILED' as const;
  constructor(
    readonly stage: DirectBuildImageStage,
    readonly detail: string,
    options?: ErrorOptions,
  ) {
    super(`The app's image was not built (${stage}): ${detail}`, options);
    this.name = 'DirectBuildImageFailedError';
  }
}

/** Nothing was built because the fleet has no room for the build right now: it is
 *  worth asking again, which a failed build is not (MOTIR-13510). */
export class DirectBuildImageNoRoomError extends DirectBuildImageFailedError {
  constructor(why: string, options?: ErrorOptions) {
    super('container', `no room on the fleet (${why})`, options);
    this.name = 'DirectBuildImageNoRoomError';
  }
}
