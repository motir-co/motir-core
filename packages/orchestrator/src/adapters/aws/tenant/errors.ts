import { OrchestratorApiError } from '../../../errors';

// The tenant seam's typed errors (MOTIR-10004). None carries an AWS message, a
// credential or a template body: each names the operation, the resource and
// AWS's error CODE, never more.

/** An AWS call in a tenant account was refused or could not be made. */
export class AwsTenantApiError extends OrchestratorApiError {
  constructor(
    readonly service: string,
    readonly awsCode: string,
    status: number | null,
  ) {
    super('aws', status, `${service} ${awsCode}`);
    this.name = 'AwsTenantApiError';
  }
}

/** A role in the tenant account — its deploy role unless named, or the member
 *  access role the handover strips last (MOTIR-12130) — could not be assumed. */
export class TenantRoleUnavailableError extends Error {
  readonly code = 'AWS_TENANT_ROLE_UNAVAILABLE' as const;
  constructor(
    readonly accountId: string,
    readonly awsCode: string,
    readonly roleName: string = 'motir-tenant-deploy',
  ) {
    super(`The role ${roleName} in tenant account ${accountId} could not be assumed (${awsCode}).`);
    this.name = 'TenantRoleUnavailableError';
  }
}

/** A stack was asked for without `motir:organization` or `motir:repository`. */
export class StackTagsRequiredError extends Error {
  readonly code = 'AWS_STACK_TAGS_REQUIRED' as const;
  constructor(
    readonly stackName: string,
    readonly missing: readonly string[],
  ) {
    super(`Stack ${stackName} needs the tag(s) ${missing.join(', ')}.`);
    this.name = 'StackTagsRequiredError';
  }
}

/** A stack name outside the `motir-` prefix, or `shared` on a stack that is not
 *  the account's network. */
export class StackNameRefusedError extends Error {
  readonly code = 'AWS_STACK_NAME_REFUSED' as const;
  constructor(
    readonly stackName: string,
    readonly reason: string,
  ) {
    super(`Stack ${stackName} is refused: ${reason}.`);
    this.name = 'StackNameRefusedError';
  }
}

/** A stack ended, or sits, in a state the runner does not recover from. */
export class StackFailedError extends Error {
  readonly code = 'AWS_STACK_FAILED' as const;
  constructor(
    readonly stackName: string,
    readonly status: string,
  ) {
    super(`Stack ${stackName} is in ${status}.`);
    this.name = 'StackFailedError';
  }
}

/** A stack the runner deleted is still there (MOTIR-12530): CloudFormation could
 *  not delete some of its resources, which `resources` names when CloudFormation
 *  said which. Nothing is retried, since a delete that failed once fails again
 *  until whatever kept those resources is fixed. */
export class StackDeleteFailedError extends Error {
  readonly code = 'AWS_STACK_DELETE_FAILED' as const;
  constructor(
    readonly stackName: string,
    readonly status: string,
    readonly resources: readonly string[],
    readonly reason: string | null,
  ) {
    super(
      resources.length > 0
        ? `Stack ${stackName} could not be deleted (${status}): CloudFormation could not delete ${resources.join(', ')}.`
        : `Stack ${stackName} could not be deleted (${status})${reason ? `: ${reason}` : '.'}`,
    );
    this.name = 'StackDeleteFailedError';
  }
}

const LEFT_BY_DELETE = 'failed to delete: [';

/** The logical resource ids CloudFormation names in a failed delete's reason
 *  ("The following resource(s) failed to delete: [A, B]."), or none. Two linear
 *  `indexOf` scans, never a backtracking pattern: the reason is AWS's text, and
 *  an unanchored regex over it rescans on every repeated prefix (CodeQL
 *  js/polynomial-redos). */
export function resourcesLeftByDelete(reason: string | undefined): string[] {
  const at = reason?.indexOf(LEFT_BY_DELETE) ?? -1;
  if (at < 0) return [];
  const start = at + LEFT_BY_DELETE.length;
  const end = reason!.indexOf(']', start);
  if (end < 0) return [];
  return reason!
    .slice(start, end)
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean);
}

/** A stack did not reach a terminal state in time. */
export class StackWaitTimeoutError extends Error {
  readonly code = 'AWS_STACK_WAIT_TIMEOUT' as const;
  constructor(
    readonly stackName: string,
    readonly status: string,
  ) {
    super(`Stack ${stackName} was still ${status} when the wait ended.`);
    this.name = 'StackWaitTimeoutError';
  }
}
