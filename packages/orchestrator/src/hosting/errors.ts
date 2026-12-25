// Typed errors of the HOSTING DEPLOY PORT (MOTIR-5773). Provider-neutral, like
// the port: an adapter's API failures stay `OrchestratorApiError`, and a target
// with no adapter is `OrchestratorNotConfiguredError` (`../errors`).

/** `rollback` asked for an environment that has no kept previous release — a
 *  first deploy, or one already destroyed. */
export class NoPreviousReleaseError extends Error {
  readonly code = 'HOSTING_NO_PREVIOUS_RELEASE' as const;
  constructor(readonly appRef: string) {
    super(`${appRef} has no previous release to roll back to.`);
    this.name = 'NoPreviousReleaseError';
  }
}

/** The (prefix, repository, environment) would not make a DNS-label app name:
 *  at most 63 characters of `[a-z0-9-]`, starting with a letter or digit
 *  (MOTIR-5769 §4). Refused rather than mangled, so a name never collides. */
export class HostingAppNameInvalidError extends Error {
  readonly code = 'HOSTING_APP_NAME_INVALID' as const;
  constructor(readonly appName: string) {
    super(`"${appName}" is not a valid hosted app name (a DNS label of at most 63 [a-z0-9-]).`);
    this.name = 'HostingAppNameInvalidError';
  }
}

/** A release handle or app ref names a release this adapter does not hold. */
export class ReleaseNotFoundError extends Error {
  readonly code = 'HOSTING_RELEASE_NOT_FOUND' as const;
  constructor(readonly appRef: string) {
    super(`${appRef} has no release.`);
    this.name = 'ReleaseNotFoundError';
  }
}

/** The target cannot run this kind of artifact (Fly runs images, not bundles). */
export class ReleaseArtifactUnsupportedError extends Error {
  readonly code = 'HOSTING_ARTIFACT_UNSUPPORTED' as const;
  constructor(
    readonly target: string,
    readonly artifactKind: string,
  ) {
    super(`The ${target} target cannot run a ${artifactKind} artifact.`);
    this.name = 'ReleaseArtifactUnsupportedError';
  }
}

/** A release asked for an image by tag, and the tag names no image in the
 *  target's registry (MOTIR-12784). A target that deploys by digest resolves the
 *  tag first, and refuses here rather than deploy whatever it last held. */
export class ReleaseImageNotFoundError extends Error {
  readonly code = 'HOSTING_RELEASE_IMAGE_NOT_FOUND' as const;
  constructor(
    readonly target: string,
    readonly repository: string,
    readonly tag: string,
  ) {
    super(`The ${target} registry repository ${repository} has no image tagged "${tag}".`);
    this.name = 'ReleaseImageNotFoundError';
  }
}

/** The release's runtime asks for something the target reserves — on Fly, the
 *  guard container's port. Refused by the field's name before any API call. */
export class ReleaseRuntimeRefusedError extends Error {
  readonly code = 'HOSTING_RUNTIME_REFUSED' as const;
  constructor(
    readonly target: string,
    readonly field: string,
    readonly reason: string,
  ) {
    super(`The ${target} target refuses the release's ${field}: ${reason}.`);
    this.name = 'ReleaseRuntimeRefusedError';
  }
}

/** A release for a target that needs a shape (AWS: `function` or `container`)
 *  arrived without one. Refused by name before anything is created — the shape
 *  is the repository's recorded hosting decision, never inferred. */
export class ReleaseShapeRequiredError extends Error {
  readonly code = 'HOSTING_SHAPE_REQUIRED' as const;
  constructor(readonly target: string) {
    super(
      `The ${target} target needs a release shape ("function" or "container"); none was given.`,
    );
    this.name = 'ReleaseShapeRequiredError';
  }
}

/** The repository is a customer repository (its seed source is the
 *  organisation's own, D1). No hosting adapter deploys one. */
export class CustomerRepositoryRefusedError extends Error {
  readonly code = 'HOSTING_CUSTOMER_REPOSITORY_REFUSED' as const;
  constructor(readonly repositoryId: string) {
    super(`Repository ${repositoryId} is a customer repository; Motir does not host it.`);
    this.name = 'CustomerRepositoryRefusedError';
  }
}

/** The idle policy cannot be honoured by this target's shape — on AWS, a
 *  container is `always_on` only (MOTIR-5769 §4). Refused before any provider
 *  call. */
export class IdlePolicyUnsupportedError extends Error {
  readonly code = 'HOSTING_IDLE_POLICY_UNSUPPORTED' as const;
  constructor(
    readonly target: string,
    readonly shape: string,
    readonly mode: string,
  ) {
    super(`The ${target} ${shape} shape cannot run with the "${mode}" idle policy.`);
    this.name = 'IdlePolicyUnsupportedError';
  }
}

/** The target has no way to run a one-off command of a release image yet (the
 *  serverless and AWS targets, MOTIR-10030): refused by name before anything is
 *  created, so a release that needs a migration fails rather than skipping it. */
export class ReleaseCommandUnsupportedError extends Error {
  readonly code = 'HOSTING_RELEASE_COMMAND_UNSUPPORTED' as const;
  constructor(readonly target: string) {
    super(`The ${target} target cannot run a one-off release command.`);
    this.name = 'ReleaseCommandUnsupportedError';
  }
}

/** The image a one-off command was asked to run is not in the target's own
 *  registry under its own repository root (MOTIR-13496): refused before any
 *  provider call. The reference itself is not carried. */
export class ReleaseCommandImageRefusedError extends Error {
  readonly code = 'HOSTING_RELEASE_COMMAND_IMAGE_REFUSED' as const;
  constructor(readonly target: string) {
    super(`The ${target} target does not run a one-off command of an image it does not hold.`);
    this.name = 'ReleaseCommandImageRefusedError';
  }
}

/** Why a one-off command never ran: the account has no network to run it on, or
 *  its task stopped before the command could exit. */
export type ReleaseCommandNotStartedReason = 'network_unavailable' | 'never_started';

/** A one-off command that never ran has no exit code to report (MOTIR-13496), so
 *  it is thrown rather than answered as one. */
export class ReleaseCommandNotStartedError extends Error {
  readonly code = 'HOSTING_RELEASE_COMMAND_NOT_STARTED' as const;
  constructor(
    readonly target: string,
    readonly reason: ReleaseCommandNotStartedReason,
  ) {
    super(`The ${target} target could not start the one-off release command: ${reason}.`);
    this.name = 'ReleaseCommandNotStartedError';
  }
}

/** A serverless IAM role the converge expects does not exist in the account
 *  (MOTIR-11921). The converge never creates a role, it only converges one. */
export class ServerlessRoleMissingError extends Error {
  readonly code = 'HOSTING_SERVERLESS_ROLE_MISSING' as const;
  constructor(readonly roleName: string) {
    super(`The serverless role ${roleName} does not exist in the account.`);
    this.name = 'ServerlessRoleMissingError';
  }
}

/** A serverless role read back after its write still differs from its
 *  definition (MOTIR-11921) — the write did not take. */
export class ServerlessRoleReadBackMismatchError extends Error {
  readonly code = 'HOSTING_SERVERLESS_ROLE_READ_BACK_MISMATCH' as const;
  constructor(
    readonly roleName: string,
    readonly part: 'trust' | 'policy',
  ) {
    super(`The serverless role ${roleName}'s ${part} read back differs from its definition.`);
    this.name = 'ServerlessRoleReadBackMismatchError';
  }
}

/** The target cannot read the release's output — not built for this target yet,
 *  or the provider will not answer. Distinct from an `OrchestratorApiError`, so a
 *  caller can show "logs unavailable from the target" rather than a failure. */
export class LogsUnavailableError extends Error {
  readonly code = 'HOSTING_LOGS_UNAVAILABLE' as const;
  constructor(
    readonly target: string,
    readonly reason: string,
  ) {
    super(`Logs are unavailable from the ${target} target: ${reason}.`);
    this.name = 'LogsUnavailableError';
  }
}

/** The target cannot report the release's runtime health — not built for this
 *  target yet, or the provider will not answer. A caller falls back to its own
 *  health-check probe alone. */
export class RuntimeHealthUnavailableError extends Error {
  readonly code = 'HOSTING_RUNTIME_HEALTH_UNAVAILABLE' as const;
  constructor(
    readonly target: string,
    readonly reason: string,
  ) {
    super(`Runtime health is unavailable from the ${target} target: ${reason}.`);
    this.name = 'RuntimeHealthUnavailableError';
  }
}
