import { createHash } from 'node:crypto';
import { hostingAppNames } from '../../../../hosting/names';
import { deriveOriginSecret } from '../../../../hosting/originSecret';
import type {
  HostingEnvironment,
  ReleaseEnvVar,
  ReleaseIdlePolicy,
  ReleaseRuntime,
  ReleaseState,
  ReleaseUsage,
} from '../../../../hosting/types';
import { readTenantStackTemplate } from '../../tenantStacks';
import type { EnvironmentDatabaseReference } from '../database';
import { AwsTenantApiError } from '../errors';
import { stackOutput, type TenantAccountContext, type TenantNetwork } from '../network';
import { TAG_ORGANIZATION, TAG_REPOSITORY } from '../stackRunner';
import {
  originAccessOf,
  previousReleaseNumber,
  releaseConfigHash,
  ReleaseTemplateMarkerMissingError,
  type OriginAccess,
  type ReleaseVariableSplit,
} from '../releaseTemplate';
import { renderFunctionTemplate, splitReleaseVariables } from './environment';
import {
  FunctionAliasSettleFailedError,
  FunctionAliasSettleTimeoutError,
  FunctionUsageReadError,
  NoPreviousFunctionVersionError,
} from './errors';
import { FUNCTION_DURATION_METRIC, functionComputeUsage } from './usage';

// THE FUNCTION SHAPE (MOTIR-10008, to MOTIR-5769 §4 "AWS functions"): a release
// is the Lambda function `mh-<rid>` / `mh-<rid>-pr<n>`, running the image through
// the AWS Lambda Web Adapter in the tenant VPC, with a version per release behind
// the alias `live` and an IAM-auth function URL only the forwarder may invoke.
//
// The release is REACHED through its FRONT DOOR (MOTIR-10129, to the decision
// MOTIR-10128): a small function on a public URL, in the same stack, that admits
// only a request carrying the app's `X-Motir-Origin-Secret` — derived here by
// `deriveOriginSecret`, exactly as a container's is — and invokes `live` with
// it. So a function release describes the front door's URL and `origin_secret`,
// and the edge never needs a credential for the tenant's account. A stack
// applied before the front door existed has only the IAM URL until its next
// deploy, and describes that with `aws_sigv4`.
//
// The release stack (`function-release.yaml`, `motir-release-<appRef>`) owns the
// function, its versions, the alias, the URL, provisioned concurrency and the
// environment secret. This module applies it and touches Lambda directly only to
// move the alias (a rollback, and the reconcile after every deploy) — so a deploy
// is one idempotent stack apply plus one alias check, and a deploy replayed
// after a cut-off at any call ends in the same single stack and version.
//
// A deploy, in order:
//   1. the stack exists — a first apply with an empty ConfigHash creates the
//      function and its environment secret UNPUBLISHED (no version, alias or URL);
//   2. the secret variables are put as the secret version named by the hash of
//      every variable, so each published version reads its own release's values
//      (a rollback restores them with the code);
//   3. the stack is applied with that hash, which publishes a version when the
//      image or any variable changed and moves `live` to it;
//   4. `live` is put on the stack's version even when the apply changed nothing,
//      so a deploy after a rollback makes the stack's release live again;
//   5. the alias is waited on until it has SETTLED (MOTIR-12793): an alias that
//      carries provisioned concurrency, moved to another version, keeps sending
//      all of its traffic to the version it left until the concurrency on the new
//      one is ready, which takes minutes. A rollback waits on it the same way.
//
// The PREVIOUS version needs no state of its own (`previousReleaseNumber`).

export * from './lambdaClient';
export * from './environment';
export * from './usage';
export * from './errors';
export * from './health';

/** The alias the function URL and provisioned concurrency hang off. */
export const LIVE_ALIAS = 'live';

const SETTLE_TIMEOUT_MS = 30 * 60_000;
const SETTLE_POLL_MS = 10_000;

/** What a release's identity is built from, and the clock the wait on `live`
 *  to settle runs on (real time when absent). */
export interface FunctionReleaseTarget {
  readonly account: TenantAccountContext;
  readonly repositoryId: string;
  readonly environment: HostingEnvironment;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => Date;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
}

export interface DeployFunctionReleaseInput extends FunctionReleaseTarget {
  /** The image, from `registryImageReference`, by digest. */
  readonly imageUri: string;
  readonly idle: ReleaseIdlePolicy;
  readonly runtime: Pick<ReleaseRuntime, 'port' | 'healthCheck'>;
  readonly env: readonly ReleaseEnvVar[];
  readonly network: Pick<TenantNetwork, 'privateSubnetIds' | 'appSecurityGroupId'>;
  /** The forwarder's IAM principal, the only one that may invoke the URL. */
  readonly invokePrincipalArn: string;
  /** The key the app's origin secret is derived from (`deriveOriginSecret`);
   *  the front door admits only a request carrying that secret. */
  readonly originSecretKey: string;
  /** The environment's database secret, passed by ARN only. */
  readonly database?: EnvironmentDatabaseReference | null;
}

/** A deployed or rolled-back release, as plain data. A version is the
 *  release's id. */
export interface FunctionRelease {
  readonly appRef: string;
  readonly stackName: string;
  readonly releaseId: string;
  /** The front door's URL, which admits the origin secret. */
  readonly upstreamAddress: string;
  readonly liveVersion: string;
  readonly previousVersion: string | null;
}

export interface FunctionReleaseDescription {
  readonly state: Extract<ReleaseState, 'deploying' | 'healthy' | 'unhealthy' | 'destroyed'>;
  readonly releaseId: string | null;
  readonly previousReleaseId: string | null;
  readonly upstreamAddress: string | null;
  readonly originCredential: 'origin_secret' | 'aws_sigv4' | 'none';
}

export interface FunctionUsageInput extends FunctionReleaseTarget {
  /** The release the usage is reported against. */
  readonly releaseId: string;
  readonly now?: () => Date;
}

/** The function's name and its stack's (the templates README). */
export function functionReleaseNames(
  repositoryId: string,
  environment: HostingEnvironment,
): { appRef: string; stackName: string } {
  const { appRef } = hostingAppNames('mh-', repositoryId, environment);
  return { appRef, stackName: `motir-release-${appRef}` };
}

/** The line that opens the front door's resource in `function-release.yaml`. */
const FRONT_DOOR_RESOURCE = '  FrontDoorFunction:';

/**
 * The `FrontDoorFunction` resource exactly as `template` declares it: its
 * opening line and every line under it, up to the next line at resource level
 * or above. The release's plain variables are written into the APP function's
 * environment, never into this block (MOTIR-12786), so it reads the same in the
 * template a deploy renders and in the body `getTemplateBody` returns.
 */
export function frontDoorDefinition(template: string): string {
  const lines = template.split('\n');
  const start = lines.indexOf(FRONT_DOOR_RESOURCE);
  if (start < 0) throw new ReleaseTemplateMarkerMissingError(FRONT_DOOR_RESOURCE.trim());
  let end = start + 1;
  while (end < lines.length && !/^ {0,2}\S/.test(lines[end]!)) end += 1;
  return lines.slice(start, end).join('\n');
}

/**
 * The front door's `FrontDoorRevision`: a hash of the origin secret, the origin
 * access and the front door's own definition in the template, so a rotated key,
 * a switch to or from `open` (MOTIR-12128) or a changed handler publishes a new
 * front door version (a version reads the environment it was published with).
 * The app's release variables are not in it (MOTIR-12786): a change to them
 * changes nothing the front door runs, and a version Lambda is asked to publish
 * over an unchanged function is refused. The secret cannot be read back from it.
 */
export function frontDoorRevision(
  originSecret: string,
  template: string,
  originAccess: OriginAccess,
): string {
  return createHash('sha256')
    .update(JSON.stringify([originSecret, originAccess, frontDoorDefinition(template)]))
    .digest('hex');
}

/** Where a forwarder reaches a release stack's outputs, and with what: the
 *  front door with the origin secret, else — a stack applied before the front
 *  door existed — the IAM function URL with SigV4. */
export function functionUpstream(outputs: Readonly<Record<string, string>>): {
  upstreamAddress: string | null;
  originCredential: FunctionReleaseDescription['originCredential'];
} {
  const frontDoor = outputs['FrontDoorUrl'];
  if (frontDoor) return { upstreamAddress: frontDoor, originCredential: 'origin_secret' };
  const url = outputs['FunctionUrl'];
  if (url) return { upstreamAddress: url, originCredential: 'aws_sigv4' };
  return { upstreamAddress: null, originCredential: 'none' };
}

/** The version a rollback would restore, from the versions and `live`. */
export function previousFunctionVersion(
  versions: readonly string[],
  live: string | null,
): string | null {
  const previous = previousReleaseNumber(versions.map(Number), live === null ? null : Number(live));
  return previous === null ? null : String(previous);
}

/**
 * The versions that are releases (MOTIR-12790). The template RETAINS a replaced
 * version so a rollback has one to return to, and CloudFormation's rollback of a
 * FAILED update retains the version that update published too — a version no
 * release ever completed with. Every completed release is at or below the
 * stack's own `LiveVersion`, so a version above it that `live` does not point at
 * is such a leftover, and is never a rollback target.
 */
export function releasedFunctionVersions(
  versions: readonly string[],
  stackVersion: string | undefined,
  live: string | null,
): string[] {
  if (!stackVersion) return [...versions];
  const top = Number(stackVersion);
  return versions.filter((v) => Number(v) <= top || v === live);
}

/**
 * Delete the versions a failed update left above the stack's `LiveVersion`, so
 * the function's versions are its release history again (MOTIR-12790). Run
 * before every publish and rollback, and after a publish fails; a stack still
 * in progress is left alone, and so is whatever `live` points at.
 */
async function dropUnreleasedVersions(
  account: TenantAccountContext,
  appRef: string,
  stackName: string,
): Promise<void> {
  const stack = await account.runner.describeStack(stackName);
  const stackVersion = stack?.outputs['LiveVersion'];
  if (!stack || !stackVersion || stack.status.endsWith('_IN_PROGRESS')) return;
  const { lambda } = account.clients;
  const live = await lambda.getAlias(appRef, LIVE_ALIAS);
  const versions = await lambda.listVersions(appRef);
  const released = new Set(releasedFunctionVersions(versions, stackVersion, live));
  for (const version of versions) {
    if (!released.has(version)) await lambda.deleteVersion(appRef, version);
  }
}

type AliasSettling = 'settled' | 'settling' | 'failed';

/**
 * Whether `live` serves `version` and nothing else (MOTIR-12793): it points at
 * `version`, no other version is sent a share of its traffic, and the
 * provisioned concurrency on it — when the app has any — is READY. An alias
 * moved while it carries provisioned concurrency routes everything to the
 * version it left until the allocation finishes, so a move that has returned is
 * not yet a release that is live.
 */
async function aliasSettling(
  account: TenantAccountContext,
  appRef: string,
  version: string,
): Promise<AliasSettling> {
  const { lambda } = account.clients;
  const provisioned = await lambda.getProvisionedConcurrency(appRef, LIVE_ALIAS);
  if (provisioned === 'FAILED') return 'failed';
  const routing = await lambda.getAliasRouting(appRef, LIVE_ALIAS);
  const routed =
    routing !== null &&
    routing.version === version &&
    Object.keys(routing.additionalVersionWeights).length === 0;
  return routed && (provisioned === null || provisioned === 'READY') ? 'settled' : 'settling';
}

/** Wait until `live` serves `version` alone, or fail with a typed error. */
async function waitForAliasToSettle(
  target: FunctionReleaseTarget,
  appRef: string,
  version: string,
  operation: string,
): Promise<void> {
  const now = target.now ?? (() => new Date());
  const sleep = target.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now().getTime() + (target.timeoutMs ?? SETTLE_TIMEOUT_MS);
  for (;;) {
    const settling = await aliasSettling(target.account, appRef, version);
    if (settling === 'settled') return;
    if (settling === 'failed') throw new FunctionAliasSettleFailedError(operation, appRef);
    if (now().getTime() >= deadline) {
      throw new FunctionAliasSettleTimeoutError(operation, appRef);
    }
    await sleep(target.pollMs ?? SETTLE_POLL_MS);
  }
}

function releaseTags(account: TenantAccountContext, repositoryId: string) {
  return { [TAG_ORGANIZATION]: account.organizationId, [TAG_REPOSITORY]: repositoryId };
}

/** Deploy the release; repeating it with the same input is a no change. */
export async function deployFunctionRelease(
  input: DeployFunctionReleaseInput,
): Promise<FunctionRelease> {
  const { account, repositoryId, environment } = input;
  const { appRef, stackName } = functionReleaseNames(repositoryId, environment);
  const databaseSecretArn = input.database?.secretArn ?? '';
  const fixed = {
    AWS_LWA_PORT: String(input.runtime.port),
    AWS_LWA_READINESS_CHECK_PATH: input.runtime.healthCheck.path,
    MOTIR_ENVIRONMENT: environment.kind,
    MOTIR_ENVIRONMENT_SECRET_VERSION: 'x'.repeat(64),
    MOTIR_DATABASE_SECRET_ARN: databaseSecretArn,
  };
  const split: ReleaseVariableSplit = splitReleaseVariables(input.env, fixed);
  const configHash = releaseConfigHash(split);
  const template = renderFunctionTemplate(
    readTenantStackTemplate('function-release.yaml'),
    split.plain,
  );
  const originSecret = deriveOriginSecret(input.originSecretKey, appRef);
  // The stack's own origin access, resent: a deploy never closes an opened app.
  const existing = await account.runner.describeStack(stackName);
  const originAccess = originAccessOf(existing?.parameters);
  const parameters = (hash: string) => ({
    OrganizationId: account.organizationId,
    RepositoryId: repositoryId,
    AppRef: appRef,
    Environment: environment.kind,
    ImageUri: input.imageUri,
    IdlePolicy: input.idle.mode,
    Port: String(input.runtime.port),
    HealthCheckPath: input.runtime.healthCheck.path,
    PrivateSubnetIds: input.network.privateSubnetIds.join(','),
    AppSecurityGroupId: input.network.appSecurityGroupId,
    DatabaseSecretArn: databaseSecretArn,
    ConfigHash: hash,
    InvokePrincipalArn: input.invokePrincipalArn,
    OriginSecret: originSecret,
    FrontDoorRevision: frontDoorRevision(originSecret, template, originAccess),
    OriginAccess: originAccess,
  });
  const apply = (hash: string) =>
    account.runner.applyStack({
      stackName,
      template,
      parameters: parameters(hash),
      tags: releaseTags(account, repositoryId),
    });

  // 1. The stack and its environment secret — created unpublished only when the
  // stack has never finished; a published stack is never taken back.
  let outputs = existing?.outputs ?? {};
  if (!outputs['EnvironmentSecretArn']) outputs = (await apply('')).outputs;
  const secretArn = stackOutput(stackName, outputs, 'EnvironmentSecretArn');

  // 2. The secret variables, as the version the hash names.
  await account.clients.secretsManager.putSecretValue(
    secretArn,
    JSON.stringify(split.secret),
    configHash,
  );

  // 3. Publish, over a version list that is the release history: a leftover of
  // an earlier failed update goes first, and this one's if it fails.
  await dropUnreleasedVersions(account, appRef, stackName);
  let published: Record<string, string>;
  try {
    published = (await apply(configHash)).outputs;
  } catch (err) {
    // The failure is what the caller hears; a cleanup that fails as well is
    // retried before the next publish or rollback.
    await dropUnreleasedVersions(account, appRef, stackName).catch(() => undefined);
    throw err;
  }
  const liveVersion = stackOutput(stackName, published, 'LiveVersion');
  const upstreamAddress = stackOutput(stackName, published, 'FrontDoorUrl');

  // 4. `live` on the stack's version, whatever a rollback did to it.
  const { lambda } = account.clients;
  if ((await lambda.getAlias(appRef, LIVE_ALIAS)) !== liveVersion) {
    await lambda.updateAlias(appRef, LIVE_ALIAS, liveVersion);
  }
  // 5. Not done while Lambda still routes to the release this one replaced.
  await waitForAliasToSettle(input, appRef, liveVersion, 'deploy');
  const versions = releasedFunctionVersions(
    await lambda.listVersions(appRef),
    liveVersion,
    liveVersion,
  );
  return {
    appRef,
    stackName,
    releaseId: liveVersion,
    upstreamAddress,
    liveVersion,
    previousVersion: previousFunctionVersion(versions, liveVersion),
  };
}

const DESTROYED: FunctionReleaseDescription = {
  state: 'destroyed',
  releaseId: null,
  previousReleaseId: null,
  upstreamAddress: null,
  originCredential: 'none',
};

/** The release's state, from its stack and its `live` version. */
export async function describeFunctionRelease(
  target: FunctionReleaseTarget,
): Promise<FunctionReleaseDescription> {
  const { appRef, stackName } = functionReleaseNames(target.repositoryId, target.environment);
  const stack = await target.account.runner.describeStack(stackName);
  if (!stack || stack.status.startsWith('DELETE_IN_PROGRESS')) return DESTROYED;
  const address = functionUpstream(stack.outputs);
  const failed = stack.status.endsWith('_FAILED') || stack.status === 'ROLLBACK_COMPLETE';
  if (failed || !stack.outputs['LiveVersion']) {
    return {
      state: failed ? 'unhealthy' : 'deploying',
      releaseId: null,
      previousReleaseId: null,
      ...address,
    };
  }
  const { lambda } = target.account.clients;
  const live = (await lambda.getAlias(appRef, LIVE_ALIAS)) ?? stack.outputs['LiveVersion'];
  const versions = releasedFunctionVersions(
    await lambda.listVersions(appRef),
    stack.outputs['LiveVersion'],
    live,
  );
  let state: FunctionReleaseDescription['state'];
  if (stack.status.endsWith('_IN_PROGRESS')) {
    state = 'deploying';
  } else {
    const version = await lambda.getFunctionState(appRef, live);
    state =
      version === 'active' || version === 'inactive'
        ? 'healthy'
        : version === 'pending'
          ? 'deploying'
          : 'unhealthy';
    // A version that is healthy but is not yet the only one `live` serves is
    // still being deployed to (MOTIR-12793).
    if (state === 'healthy' && (await aliasSettling(target.account, appRef, live)) === 'settling') {
      state = 'deploying';
    }
  }
  return {
    state,
    releaseId: live,
    previousReleaseId: previousFunctionVersion(versions, live),
    ...address,
  };
}

/** Point `live` back at the previous version: no image, no stack apply. Returns
 *  once `live` serves it alone (MOTIR-12793). */
export async function rollbackFunctionRelease(
  target: FunctionReleaseTarget,
): Promise<FunctionRelease> {
  const { appRef, stackName } = functionReleaseNames(target.repositoryId, target.environment);
  const stack = await target.account.runner.describeStack(stackName);
  const upstreamAddress = stack ? functionUpstream(stack.outputs).upstreamAddress : null;
  if (!upstreamAddress) throw new NoPreviousFunctionVersionError(appRef);
  await dropUnreleasedVersions(target.account, appRef, stackName);
  const { lambda } = target.account.clients;
  const live = await lambda.getAlias(appRef, LIVE_ALIAS);
  const versions = releasedFunctionVersions(
    await lambda.listVersions(appRef),
    stack?.outputs['LiveVersion'],
    live,
  );
  const previous = previousFunctionVersion(versions, live);
  if (previous === null) throw new NoPreviousFunctionVersionError(appRef);
  await lambda.updateAlias(appRef, LIVE_ALIAS, previous);
  await waitForAliasToSettle(target, appRef, previous, 'rollback');
  return {
    appRef,
    stackName,
    releaseId: previous,
    upstreamAddress,
    liveVersion: previous,
    previousVersion: previousFunctionVersion(versions, previous),
  };
}

/** The `Duration` sum over the window, or the typed error naming the function. */
async function readUsage(
  input: FunctionUsageInput,
  appRef: string,
  since: Date,
  until: Date,
): Promise<ReleaseUsage> {
  let durationMs = 0;
  if (until > since) {
    try {
      durationMs = await input.account.clients.cloudwatch.sumMetric({
        ...FUNCTION_DURATION_METRIC,
        dimensions: { FunctionName: appRef },
        start: since,
        end: until,
      });
    } catch (err) {
      throw new FunctionUsageReadError(
        appRef,
        err instanceof AwsTenantApiError ? err.awsCode : 'UnknownError',
      );
    }
  }
  return {
    target: 'aws',
    appRef,
    releaseId: input.releaseId,
    since,
    until,
    runningSeconds: Math.max(0, Math.floor((until.getTime() - since.getTime()) / 1000)),
    compute: functionComputeUsage(input.environment, durationMs),
  };
}

/** GB-seconds of the environment's function from `since` until now. */
export async function functionUsageSince(
  input: FunctionUsageInput & { readonly since: Date },
): Promise<ReleaseUsage> {
  const { appRef } = functionReleaseNames(input.repositoryId, input.environment);
  return readUsage(input, appRef, input.since, (input.now ?? (() => new Date()))());
}

/**
 * Destroy the release, returning its usage from the stack's creation until now.
 * The usage is read FIRST: if CloudWatch does not answer, nothing is deleted.
 * An absent release is destroyed with zero usage. A delete whose answer was lost
 * but which finished is a finished delete, so its usage is still returned; a
 * caller that settles windows through `functionUsageSince` loses at most the
 * unsettled tail if the process itself dies after the delete.
 */
export async function destroyFunctionRelease(input: FunctionUsageInput): Promise<ReleaseUsage> {
  const { appRef, stackName } = functionReleaseNames(input.repositoryId, input.environment);
  const until = (input.now ?? (() => new Date()))();
  const { runner } = input.account;
  const stack = await runner.describeStack(stackName);
  if (!stack) return readUsage(input, appRef, until, until);
  const usage = await readUsage(input, appRef, stack.createdAt ?? until, until);
  try {
    await runner.deleteStack(stackName);
  } catch (err) {
    if (await runner.describeStack(stackName)) throw err;
  }
  return usage;
}

/** Every AWS action this module and its stack need — unioned into the deploy
 *  role's grant by the deploy-role permissions card. */
export const AWS_FUNCTION_DEPLOY_ACTIONS: readonly string[] = [
  // Called by this module.
  'lambda:GetAlias',
  'lambda:UpdateAlias',
  'lambda:ListVersionsByFunction',
  // A version a failed update left behind (MOTIR-12790).
  'lambda:DeleteFunction',
  'lambda:GetFunctionConfiguration',
  'cloudwatch:GetMetricData',
  'secretsmanager:PutSecretValue',
  'lambda:GetProvisionedConcurrencyConfig',
  'logs:FilterLogEvents',
  // The release stack's resources, through CloudFormation.
  'lambda:CreateFunction',
  'lambda:GetFunction',
  'lambda:UpdateFunctionCode',
  'lambda:UpdateFunctionConfiguration',
  'lambda:PublishVersion',
  'lambda:CreateAlias',
  'lambda:DeleteAlias',
  'lambda:PutProvisionedConcurrencyConfig',
  'lambda:DeleteProvisionedConcurrencyConfig',
  'lambda:CreateFunctionUrlConfig',
  'lambda:GetFunctionUrlConfig',
  'lambda:UpdateFunctionUrlConfig',
  'lambda:DeleteFunctionUrlConfig',
  'lambda:AddPermission',
  'lambda:RemovePermission',
  'lambda:GetPolicy',
  'lambda:TagResource',
  'lambda:UntagResource',
  'lambda:ListTags',
  'ecr:BatchGetImage',
  'ecr:GetDownloadUrlForLayer',
  'ecr:GetRepositoryPolicy',
  'ecr:SetRepositoryPolicy',
  'ec2:DescribeSecurityGroups',
  'ec2:DescribeSubnets',
  'ec2:DescribeVpcs',
  'iam:CreateRole',
  'iam:DeleteRole',
  'iam:GetRole',
  'iam:PassRole',
  'iam:PutRolePolicy',
  'iam:GetRolePolicy',
  'iam:DeleteRolePolicy',
  'iam:TagRole',
  'iam:UntagRole',
  'iam:ListRolePolicies',
  'iam:ListAttachedRolePolicies',
  'logs:CreateLogGroup',
  'logs:DeleteLogGroup',
  'logs:DescribeLogGroups',
  'logs:PutRetentionPolicy',
  'logs:TagResource',
  'logs:UntagResource',
  'logs:ListTagsForResource',
  'secretsmanager:CreateSecret',
  'secretsmanager:DeleteSecret',
  'secretsmanager:DescribeSecret',
  'secretsmanager:UpdateSecret',
  'secretsmanager:TagResource',
  'secretsmanager:UntagResource',
];
