import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import {
  CloudWatchLogsClient,
  DeleteLogGroupCommand,
  FilterLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  DescribeSecurityGroupsCommand,
  DescribeSubnetsCommand,
  EC2Client,
} from '@aws-sdk/client-ec2';
import {
  CreateRepositoryCommand,
  DeleteRepositoryCommand,
  DescribeImagesCommand,
  ECRClient,
} from '@aws-sdk/client-ecr';
import {
  CreateClusterCommand,
  DeregisterTaskDefinitionCommand,
  DescribeTasksCommand,
  ECSClient,
  RegisterTaskDefinitionCommand,
  RunTaskCommand,
  StopTaskCommand,
} from '@aws-sdk/client-ecs';
import {
  CreateAliasCommand,
  CreateFunctionCommand,
  CreateFunctionUrlConfigCommand,
  DeleteFunctionCommand,
  DeleteProvisionedConcurrencyConfigCommand,
  GetAliasCommand,
  GetFunctionCommand,
  GetFunctionUrlConfigCommand,
  GetProvisionedConcurrencyConfigCommand,
  LambdaClient,
  ListFunctionsCommand,
  PublishVersionCommand,
  PutProvisionedConcurrencyConfigCommand,
  TagResourceCommand,
  UpdateAliasCommand,
  UpdateFunctionCodeCommand,
  UpdateFunctionConfigurationCommand,
} from '@aws-sdk/client-lambda';
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { OrchestratorApiError } from '../../errors';
import type { AwsPolicyDocument } from '../aws/management';
import type { ServerlessHostingConfig } from './config';
import type { LambdaMetricSums } from './usage';

// The serverless account's boundary (Story MOTIR-9793 · MOTIR-9972) — the ONE
// module that speaks the AWS SDK for the serverless target, the twin of
// `../fly/flyMachines.ts`. `ServerlessAwsApi` is plain shapes: no SDK type
// crosses it, so the adapter codes against it and its tests drive it through the
// SDK client seam (`clientFactory`) with an in-memory account.
//
// ⚠️ ONE ROLE, ONE ACCOUNT. Every client is made under the scoped role of
// `MOTIR_HOSTING_AWS_SERVERLESS_ROLE_ARN`, assumed here, so nothing this module
// does can act anywhere the role cannot — and it calls no IAM API at all. Who
// assumes it is the composition root's to say (`sourceCredentials`); Motir's app
// passes none, so the SDK's default chain does — the task role on AWS, an
// operator's own profile on a laptop (MOTIR-10302).
//
// ⚠️ A FAILURE CARRIES THE SERVICE'S ERROR CODE, NEVER ITS MESSAGE. An AWS message
// can quote a request — an environment value, a secret string — so the only text
// an `OrchestratorApiError` from here carries is the code (`ResourceNotFound…`).

export type ServerlessAwsService =
  | 'sts'
  | 'lambda'
  | 'ecr'
  | 'secrets'
  | 'logs'
  | 'cloudwatch'
  | 'ecs'
  | 'ec2';

/** Who assumes the scoped role: an access key, a role assumed first (Motir's
 *  management role, which the scoped role trusts), or the role assumed with the
 *  key. A role with no key is assumed from the SDK's default chain. */
export type ServerlessSourceCredentials =
  | {
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly roleArn?: string;
    }
  | { readonly accessKeyId?: undefined; readonly roleArn: string };

export interface AwsCredentialIdentity {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly expiration?: Date;
}

export type AwsCredentialIdentityProvider = () => Promise<AwsCredentialIdentity>;

export interface ServerlessSdkClient {
  send(command: unknown): Promise<unknown>;
}

export type ServerlessSdkClientFactory = (
  service: ServerlessAwsService,
  options: { region: string; credentials?: AwsCredentialIdentity | AwsCredentialIdentityProvider },
) => ServerlessSdkClient;

export interface ServerlessClientDeps {
  /** The SDK seam: tests answer commands in memory. */
  readonly clientFactory?: ServerlessSdkClientFactory;
  /** Who assumes the scoped role; absent means the SDK's default chain. */
  readonly sourceCredentials?: ServerlessSourceCredentials | null;
  /** Narrows the scoped role's session to this policy, for a credential that is
   *  handed on: the session holds what BOTH the role and this allow. */
  readonly sessionPolicy?: AwsPolicyDocument;
  readonly now?: () => Date;
}

export function defaultServerlessClientFactory(
  service: ServerlessAwsService,
  options: Parameters<ServerlessSdkClientFactory>[1],
): ServerlessSdkClient {
  switch (service) {
    case 'sts':
      return new STSClient(options);
    case 'lambda':
      return new LambdaClient(options);
    case 'ecr':
      return new ECRClient(options);
    case 'secrets':
      return new SecretsManagerClient(options);
    case 'logs':
      return new CloudWatchLogsClient(options);
    case 'cloudwatch':
      return new CloudWatchClient(options);
    case 'ecs':
      return new ECSClient(options);
    case 'ec2':
      return new EC2Client(options);
  }
}

interface SdkErrorShape {
  name?: string;
  Code?: string;
  $metadata?: { httpStatusCode?: number };
}

/** The AWS error code of a failure, never its message. */
export function awsErrorCode(err: unknown): string {
  const shape = (typeof err === 'object' && err !== null ? err : {}) as SdkErrorShape;
  if (typeof shape.Code === 'string' && shape.Code) return shape.Code;
  return typeof shape.name === 'string' && shape.name ? shape.name : 'UnknownError';
}

/** A failure as the adapter's error, carrying the service and the AWS error
 *  code only — shared with `./registry`, not exported from the package. */
export function toApiError(service: ServerlessAwsService, err: unknown): OrchestratorApiError {
  if (err instanceof OrchestratorApiError) return err;
  const shape = (typeof err === 'object' && err !== null ? err : {}) as SdkErrorShape;
  const status =
    typeof shape.$metadata?.httpStatusCode === 'number' ? shape.$metadata.httpStatusCode : null;
  return new OrchestratorApiError('aws', status, `${service}: ${awsErrorCode(err)}`);
}

const NOT_FOUND: ReadonlySet<string> = new Set([
  'ResourceNotFoundException',
  'RepositoryNotFoundException',
  'NotFoundException',
  'ProvisionedConcurrencyConfigNotFoundException',
]);

/** ECR's answers for a tag, or a whole repository, that is not there. */
const IMAGE_ABSENT: ReadonlySet<string> = new Set([
  'ImageNotFoundException',
  'RepositoryNotFoundException',
]);

/** `<registry host>/<repository>` → `<repository>`; a bare name is itself. */
function repositoryNameOf(imageRepository: string): string {
  const slash = imageRepository.indexOf('/');
  const host = slash < 0 ? '' : imageRepository.slice(0, slash);
  return host.includes('.') ? imageRepository.slice(slash + 1) : imageRepository;
}

const EXISTS = Symbol('exists');

const ROLE_SESSION_NAME = 'motir-hosting-serverless';
const ROLE_SESSION_SECONDS = 3600;
/** Renew a session this long before it expires. */
const RENEW_BEFORE_MS = 5 * 60_000;

/**
 * The scoped role's credentials, assumed on first use and again before they
 * expire — what every client of this module, and the SigV4 helper, signs with.
 */
export function serverlessCredentialProvider(
  config: Pick<ServerlessHostingConfig, 'roleArn' | 'region'>,
  deps: ServerlessClientDeps = {},
): AwsCredentialIdentityProvider {
  const factory = deps.clientFactory ?? defaultServerlessClientFactory;
  const now = deps.now ?? (() => new Date());
  const source = deps.sourceCredentials ?? null;
  let session: AwsCredentialIdentity | null = null;

  async function assume(
    roleArn: string,
    credentials: AwsCredentialIdentity | undefined,
    policy?: AwsPolicyDocument,
  ): Promise<AwsCredentialIdentity> {
    const sts = factory('sts', { region: config.region, ...(credentials ? { credentials } : {}) });
    let response: unknown;
    try {
      response = await sts.send(
        new AssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: ROLE_SESSION_NAME,
          DurationSeconds: ROLE_SESSION_SECONDS,
          ...(policy ? { Policy: JSON.stringify(policy) } : {}),
        }),
      );
    } catch (err) {
      throw toApiError('sts', err);
    }
    const c = (response as { Credentials?: Record<string, unknown> }).Credentials;
    if (
      typeof c?.['AccessKeyId'] !== 'string' ||
      typeof c['SecretAccessKey'] !== 'string' ||
      typeof c['SessionToken'] !== 'string'
    ) {
      throw new OrchestratorApiError('aws', null, 'sts: AssumeRole returned no credentials');
    }
    return {
      accessKeyId: c['AccessKeyId'],
      secretAccessKey: c['SecretAccessKey'],
      sessionToken: c['SessionToken'],
      ...(c['Expiration'] instanceof Date ? { expiration: c['Expiration'] } : {}),
    };
  }

  return async () => {
    const expiresAt = session?.expiration?.getTime() ?? Infinity;
    if (session && expiresAt - now().getTime() > RENEW_BEFORE_MS) return session;
    let base: AwsCredentialIdentity | undefined;
    if (source) {
      if (source.accessKeyId !== undefined) {
        base = { accessKeyId: source.accessKeyId, secretAccessKey: source.secretAccessKey };
      }
      if (source.roleArn) base = await assume(source.roleArn, base);
    }
    session = await assume(config.roleArn, base, deps.sessionPolicy);
    return session;
  };
}

/** Lambda's `LastModified` (`2026-11-23T10:00:00.000+0000`, an offset with no
 *  colon) → a Date, or null. */
export function lambdaInstant(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const at = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(at) ? null : new Date(at);
}

/** A Lambda function as the adapter reads it. */
export interface LambdaFunctionView {
  readonly name: string;
  readonly arn: string;
  readonly state: string;
  readonly lastUpdateStatus: string;
  /** `Configuration.LastModified` — when the function was last created or
   *  updated; null when Lambda sent none it could read (MOTIR-12103). */
  readonly lastModified: Date | null;
  readonly tags: Readonly<Record<string, string>>;
}

/** One CloudWatch log event, as plain values (MOTIR-12103). */
export interface LogEventView {
  readonly eventId: string;
  /** Milliseconds since the epoch. */
  readonly timestamp: number;
  readonly logStreamName: string;
  readonly message: string;
}

/** A page of FilterLogEvents: its events, and the token for the next page
 *  (null on the last). */
export interface LogEventsPage {
  readonly events: readonly LogEventView[];
  readonly nextToken: string | null;
}

export interface FilterLogEventsInput {
  /** Inclusive, in milliseconds. */
  readonly startMs: number;
  /** Inclusive, in milliseconds — CloudWatch's own `endTime`. */
  readonly endMs: number;
  /** A CloudWatch filter pattern; absent reads every event. */
  readonly filterPattern?: string;
  readonly nextToken?: string;
}

export interface LambdaFunctionSpec {
  readonly name: string;
  readonly imageUri: string;
  readonly roleArn: string;
  readonly memoryMb: number;
  readonly timeoutSeconds: number;
  readonly command: readonly string[];
  readonly variables: Readonly<Record<string, string>>;
}

/** A one-off task definition (MOTIR-13496). It names no environment on purpose: a
 *  deregistered revision still shows what it was registered with. */
export interface OneOffTaskDefinitionSpec {
  readonly family: string;
  readonly containerName: string;
  readonly imageUri: string;
  readonly command: readonly string[];
  readonly executionRoleArn: string;
  /** ECS CPU units and MiB, as Fargate pairs them. */
  readonly cpu: number;
  readonly memoryMb: number;
}

export interface OneOffTaskRun {
  readonly cluster: string;
  readonly taskDefinitionArn: string;
  readonly containerName: string;
  readonly network: DefaultNetworkView;
  /** Handed to the container for this run only, never stored on a revision. */
  readonly variables: Readonly<Record<string, string>>;
}

/** The account's default network: its default subnets and their VPC's default
 *  security group. */
export interface DefaultNetworkView {
  readonly subnetIds: readonly string[];
  readonly securityGroupId: string;
}

export interface OneOffTaskView {
  readonly status: string;
  /** The named container's exit code; null while it runs, and when it never did. */
  readonly exitCode: number | null;
}

/** The narrow calls the adapter makes — plain shapes in, plain shapes out. */
export interface ServerlessAwsApi {
  ensureRepository(name: string): Promise<void>;
  deleteRepository(name: string): Promise<void>;
  /** The digest the registry holds at a tag, or null when it holds no image there. */
  describeImageDigest(imageRepository: string, tag: string): Promise<string | null>;
  /** The function, or null when it does not exist. */
  getFunction(name: string): Promise<LambdaFunctionView | null>;
  createFunction(spec: LambdaFunctionSpec, tags: Record<string, string>): Promise<void>;
  updateFunctionConfiguration(spec: LambdaFunctionSpec): Promise<void>;
  updateFunctionCode(name: string, imageUri: string): Promise<void>;
  publishVersion(name: string): Promise<string>;
  /** The version an alias points at, or null when there is no such alias. */
  getAliasVersion(name: string, alias: string): Promise<string | null>;
  putAlias(name: string, alias: string, version: string, exists: boolean): Promise<void>;
  /** The URL of the alias, created with IAM auth when absent. */
  ensureFunctionUrl(name: string, alias: string): Promise<string>;
  getFunctionUrl(name: string, alias: string): Promise<string | null>;
  tagFunction(arn: string, tags: Record<string, string>): Promise<void>;
  /** Deletes the function with every version, alias and URL; gone is success. */
  deleteFunction(name: string): Promise<void>;
  listFunctionNames(): Promise<string[]>;
  putSecret(name: string, value: string): Promise<void>;
  deleteSecret(name: string): Promise<void>;
  deleteLogGroup(name: string): Promise<void>;
  /** One page of a log group's events in a time range, or null when the group
   *  does not exist — told by its error code, never its message. */
  filterLogEvents(group: string, input: FilterLogEventsInput): Promise<LogEventsPage | null>;
  metricSums(
    functionName: string,
    since: Date,
    until: Date,
    period: number,
  ): Promise<LambdaMetricSums>;
  putProvisionedConcurrency(name: string, alias: string, instances: number): Promise<void>;
  /** The alias's provisioned-concurrency status (`IN_PROGRESS`, `READY`,
   *  `FAILED`), or null when it has none. */
  getProvisionedConcurrency(name: string, alias: string): Promise<{ status: string } | null>;
  /** Removes the alias's provisioned concurrency; none is success. */
  deleteProvisionedConcurrency(name: string, alias: string): Promise<void>;
  /** Creates the cluster; ECS answers the one that exists. */
  ensureCluster(name: string): Promise<void>;
  /** Registers a Fargate revision and answers its ARN. */
  registerTaskDefinition(spec: OneOffTaskDefinitionSpec): Promise<string>;
  deregisterTaskDefinition(arn: string): Promise<void>;
  /** Starts one Fargate task and answers its ARN, or null when ECS placed none. */
  runTask(run: OneOffTaskRun): Promise<string | null>;
  /** The task, or null when ECS does not show it yet. */
  describeTask(
    cluster: string,
    taskArn: string,
    containerName: string,
  ): Promise<OneOffTaskView | null>;
  stopTask(cluster: string, taskArn: string): Promise<void>;
  /** The account's default network, or null when it has none. */
  describeDefaultNetwork(): Promise<DefaultNetworkView | null>;
}

export function createServerlessAwsApi(
  config: Pick<ServerlessHostingConfig, 'roleArn' | 'region'>,
  deps: ServerlessClientDeps = {},
): ServerlessAwsApi {
  const factory = deps.clientFactory ?? defaultServerlessClientFactory;
  const credentials = serverlessCredentialProvider(config, deps);
  const clients = new Map<ServerlessAwsService, ServerlessSdkClient>();

  function clientFor(service: ServerlessAwsService): ServerlessSdkClient {
    let client = clients.get(service);
    if (!client) {
      client = factory(service, { region: config.region, credentials });
      clients.set(service, client);
    }
    return client;
  }

  async function send<T>(service: ServerlessAwsService, command: unknown): Promise<T> {
    try {
      return (await clientFor(service).send(command)) as T;
    } catch (err) {
      throw toApiError(service, err);
    }
  }

  /** A call whose refusal with one of `codes` answers `fallback` — "absent",
   *  "already gone" or "already there" — instead of throwing. */
  async function sendOr<T, F>(
    service: ServerlessAwsService,
    command: unknown,
    codes: ReadonlySet<string>,
    fallback: F,
  ): Promise<T | F> {
    try {
      return (await clientFor(service).send(command)) as T;
    } catch (err) {
      if (codes.has(awsErrorCode(err))) return fallback;
      throw toApiError(service, err);
    }
  }

  function functionInput(spec: LambdaFunctionSpec) {
    return {
      Role: spec.roleArn,
      MemorySize: spec.memoryMb,
      Timeout: spec.timeoutSeconds,
      Environment: { Variables: { ...spec.variables } },
      ImageConfig: { Command: [...spec.command] },
    };
  }

  const api: ServerlessAwsApi = {
    async ensureRepository(name) {
      await sendOr(
        'ecr',
        new CreateRepositoryCommand({ repositoryName: name, imageTagMutability: 'MUTABLE' }),
        new Set(['RepositoryAlreadyExistsException']),
        undefined,
      );
    },

    async deleteRepository(name) {
      await sendOr(
        'ecr',
        new DeleteRepositoryCommand({ repositoryName: name, force: true }),
        NOT_FOUND,
        undefined,
      );
    },

    async describeImageDigest(imageRepository, tag) {
      const response = await sendOr<{ imageDetails?: { imageDigest?: string }[] }, null>(
        'ecr',
        new DescribeImagesCommand({
          repositoryName: repositoryNameOf(imageRepository),
          imageIds: [{ imageTag: tag }],
        }),
        IMAGE_ABSENT,
        null,
      );
      return response?.imageDetails?.[0]?.imageDigest || null;
    },

    async getFunction(name) {
      const response = await sendOr<
        {
          Configuration?: {
            FunctionArn?: string;
            State?: string;
            LastUpdateStatus?: string;
            LastModified?: string;
          };
          Tags?: Record<string, string>;
        },
        null
      >('lambda', new GetFunctionCommand({ FunctionName: name }), NOT_FOUND, null);
      if (!response?.Configuration?.FunctionArn) return null;
      const { Configuration: c } = response;
      return {
        name,
        arn: c.FunctionArn!,
        state: c.State ?? 'Pending',
        lastUpdateStatus: c.LastUpdateStatus ?? 'InProgress',
        lastModified: lambdaInstant(c.LastModified),
        tags: { ...(response.Tags ?? {}) },
      };
    },

    async createFunction(spec, tags) {
      await send(
        'lambda',
        new CreateFunctionCommand({
          FunctionName: spec.name,
          PackageType: 'Image',
          Code: { ImageUri: spec.imageUri },
          Architectures: ['x86_64'],
          Tags: tags,
          ...functionInput(spec),
        }),
      );
    },

    async updateFunctionConfiguration(spec) {
      await send(
        'lambda',
        new UpdateFunctionConfigurationCommand({ FunctionName: spec.name, ...functionInput(spec) }),
      );
    },

    async updateFunctionCode(name, imageUri) {
      await send(
        'lambda',
        new UpdateFunctionCodeCommand({ FunctionName: name, ImageUri: imageUri }),
      );
    },

    async publishVersion(name) {
      const response = await send<{ Version?: string }>(
        'lambda',
        new PublishVersionCommand({ FunctionName: name }),
      );
      if (!response.Version) {
        throw new OrchestratorApiError('aws', null, 'lambda: PublishVersion returned no version');
      }
      return response.Version;
    },

    async getAliasVersion(name, alias) {
      const response = await sendOr<{ FunctionVersion?: string }, null>(
        'lambda',
        new GetAliasCommand({ FunctionName: name, Name: alias }),
        NOT_FOUND,
        null,
      );
      return response?.FunctionVersion ?? null;
    },

    async putAlias(name, alias, version, exists) {
      const input = { FunctionName: name, Name: alias, FunctionVersion: version };
      await send('lambda', exists ? new UpdateAliasCommand(input) : new CreateAliasCommand(input));
    },

    async getFunctionUrl(name, alias) {
      const response = await sendOr<{ FunctionUrl?: string }, null>(
        'lambda',
        new GetFunctionUrlConfigCommand({ FunctionName: name, Qualifier: alias }),
        NOT_FOUND,
        null,
      );
      return response?.FunctionUrl ?? null;
    },

    async ensureFunctionUrl(name, alias) {
      const existing = await api.getFunctionUrl(name, alias);
      if (existing) return existing;
      const response = await send<{ FunctionUrl?: string }>(
        'lambda',
        new CreateFunctionUrlConfigCommand({
          FunctionName: name,
          Qualifier: alias,
          AuthType: 'AWS_IAM',
          InvokeMode: 'RESPONSE_STREAM',
        }),
      );
      if (!response.FunctionUrl) {
        throw new OrchestratorApiError(
          'aws',
          null,
          'lambda: CreateFunctionUrlConfig returned no URL',
        );
      }
      return response.FunctionUrl;
    },

    async tagFunction(arn, tags) {
      await send('lambda', new TagResourceCommand({ Resource: arn, Tags: tags }));
    },

    async deleteFunction(name) {
      await sendOr(
        'lambda',
        new DeleteFunctionCommand({ FunctionName: name }),
        NOT_FOUND,
        undefined,
      );
    },

    async listFunctionNames() {
      const names: string[] = [];
      let marker: string | undefined;
      do {
        const page = await send<{
          Functions?: Array<{ FunctionName?: string }>;
          NextMarker?: string;
        }>('lambda', new ListFunctionsCommand({ ...(marker ? { Marker: marker } : {}) }));
        for (const fn of page.Functions ?? []) if (fn.FunctionName) names.push(fn.FunctionName);
        marker = page.NextMarker;
      } while (marker);
      return names;
    },

    async putSecret(name, value) {
      const created = await sendOr(
        'secrets',
        new CreateSecretCommand({ Name: name, SecretString: value }),
        new Set(['ResourceExistsException']),
        EXISTS,
      );
      if (created === EXISTS) {
        await send('secrets', new PutSecretValueCommand({ SecretId: name, SecretString: value }));
      }
    },

    async deleteSecret(name) {
      await sendOr(
        'secrets',
        new DeleteSecretCommand({ SecretId: name, ForceDeleteWithoutRecovery: true }),
        NOT_FOUND,
        undefined,
      );
    },

    async deleteLogGroup(name) {
      await sendOr('logs', new DeleteLogGroupCommand({ logGroupName: name }), NOT_FOUND, undefined);
    },

    async filterLogEvents(group, input) {
      const page = await sendOr<
        {
          events?: Array<{
            eventId?: string;
            timestamp?: number;
            logStreamName?: string;
            message?: string;
          }>;
          nextToken?: string;
        },
        null
      >(
        'logs',
        new FilterLogEventsCommand({
          logGroupName: group,
          startTime: input.startMs,
          endTime: input.endMs,
          ...(input.filterPattern ? { filterPattern: input.filterPattern } : {}),
          ...(input.nextToken ? { nextToken: input.nextToken } : {}),
        }),
        NOT_FOUND,
        null,
      );
      if (!page) return null;
      return {
        events: (page.events ?? []).flatMap((e) =>
          typeof e.timestamp === 'number' && Number.isFinite(e.timestamp)
            ? [
                {
                  eventId:
                    e.eventId ?? `${e.logStreamName ?? ''}:${e.timestamp}:${e.message ?? ''}`,
                  timestamp: e.timestamp,
                  logStreamName: e.logStreamName ?? '',
                  message: e.message ?? '',
                },
              ]
            : [],
        ),
        nextToken: page.nextToken ? page.nextToken : null,
      };
    },

    async metricSums(functionName, since, until, period) {
      const metric = (id: string, name: string) => ({
        Id: id,
        MetricStat: {
          Metric: {
            Namespace: 'AWS/Lambda',
            MetricName: name,
            Dimensions: [{ Name: 'FunctionName', Value: functionName }],
          },
          Period: period,
          Stat: 'Sum',
        },
      });
      const sums = { duration: 0, invocations: 0 };
      let token: string | undefined;
      do {
        const page = await send<{
          MetricDataResults?: Array<{ Id?: string; Values?: number[] }>;
          NextToken?: string;
        }>(
          'cloudwatch',
          new GetMetricDataCommand({
            MetricDataQueries: [
              metric('duration', 'Duration'),
              metric('invocations', 'Invocations'),
            ],
            StartTime: since,
            EndTime: until,
            ...(token ? { NextToken: token } : {}),
          }),
        );
        for (const result of page.MetricDataResults ?? []) {
          const total = (result.Values ?? []).reduce((a, b) => a + b, 0);
          if (result.Id === 'duration') sums.duration += total;
          if (result.Id === 'invocations') sums.invocations += total;
        }
        token = page.NextToken;
      } while (token);
      return { durationMs: sums.duration, invocations: sums.invocations };
    },

    async putProvisionedConcurrency(name, alias, instances) {
      await send(
        'lambda',
        new PutProvisionedConcurrencyConfigCommand({
          FunctionName: name,
          Qualifier: alias,
          ProvisionedConcurrentExecutions: instances,
        }),
      );
    },

    async getProvisionedConcurrency(name, alias) {
      const response = await sendOr<{ Status?: string }, null>(
        'lambda',
        new GetProvisionedConcurrencyConfigCommand({ FunctionName: name, Qualifier: alias }),
        NOT_FOUND,
        null,
      );
      return response ? { status: response.Status ?? 'IN_PROGRESS' } : null;
    },

    async deleteProvisionedConcurrency(name, alias) {
      await sendOr(
        'lambda',
        new DeleteProvisionedConcurrencyConfigCommand({ FunctionName: name, Qualifier: alias }),
        NOT_FOUND,
        undefined,
      );
    },

    async ensureCluster(name) {
      await send('ecs', new CreateClusterCommand({ clusterName: name }));
    },

    async registerTaskDefinition(spec) {
      const response = await send<{ taskDefinition?: { taskDefinitionArn?: string } }>(
        'ecs',
        new RegisterTaskDefinitionCommand({
          family: spec.family,
          requiresCompatibilities: ['FARGATE'],
          networkMode: 'awsvpc',
          runtimePlatform: { cpuArchitecture: 'X86_64', operatingSystemFamily: 'LINUX' },
          cpu: String(spec.cpu),
          memory: String(spec.memoryMb),
          executionRoleArn: spec.executionRoleArn,
          containerDefinitions: [
            {
              name: spec.containerName,
              image: spec.imageUri,
              command: [...spec.command],
              essential: true,
            },
          ],
        }),
      );
      const arn = response.taskDefinition?.taskDefinitionArn;
      if (!arn) {
        throw new OrchestratorApiError(
          'aws',
          null,
          'ecs: RegisterTaskDefinition returned no revision',
        );
      }
      return arn;
    },

    async deregisterTaskDefinition(arn) {
      await send('ecs', new DeregisterTaskDefinitionCommand({ taskDefinition: arn }));
    },

    async runTask(run) {
      const response = await send<{ tasks?: Array<{ taskArn?: string }> }>(
        'ecs',
        new RunTaskCommand({
          cluster: run.cluster,
          taskDefinition: run.taskDefinitionArn,
          launchType: 'FARGATE',
          count: 1,
          networkConfiguration: {
            awsvpcConfiguration: {
              subnets: [...run.network.subnetIds],
              securityGroups: [run.network.securityGroupId],
              assignPublicIp: 'ENABLED',
            },
          },
          overrides: {
            containerOverrides: [
              {
                name: run.containerName,
                environment: Object.entries(run.variables).map(([name, value]) => ({
                  name,
                  value,
                })),
              },
            ],
          },
        }),
      );
      return response.tasks?.[0]?.taskArn ?? null;
    },

    async describeTask(cluster, taskArn, containerName) {
      const response = await send<{
        tasks?: Array<{
          lastStatus?: string;
          containers?: Array<{ name?: string; exitCode?: number }>;
        }>;
      }>('ecs', new DescribeTasksCommand({ cluster, tasks: [taskArn] }));
      const task = response.tasks?.[0];
      if (!task) return null;
      const container = task.containers?.find((c) => c.name === containerName);
      return { status: task.lastStatus ?? 'PENDING', exitCode: container?.exitCode ?? null };
    },

    async stopTask(cluster, taskArn) {
      await send('ecs', new StopTaskCommand({ cluster, task: taskArn }));
    },

    async describeDefaultNetwork() {
      const { Subnets: subnets = [] } = await send<{
        Subnets?: Array<{ SubnetId?: string; VpcId?: string }>;
      }>(
        'ec2',
        new DescribeSubnetsCommand({ Filters: [{ Name: 'default-for-az', Values: ['true'] }] }),
      );
      const vpcId = subnets.find((s) => s.VpcId)?.VpcId;
      if (!vpcId) return null;
      const { SecurityGroups: groups = [] } = await send<{
        SecurityGroups?: Array<{ GroupId?: string }>;
      }>(
        'ec2',
        new DescribeSecurityGroupsCommand({
          Filters: [
            { Name: 'vpc-id', Values: [vpcId] },
            { Name: 'group-name', Values: ['default'] },
          ],
        }),
      );
      const securityGroupId = groups[0]?.GroupId;
      const subnetIds = subnets.flatMap((s) =>
        s.SubnetId && s.VpcId === vpcId ? [s.SubnetId] : [],
      );
      return securityGroupId && subnetIds.length > 0 ? { subnetIds, securityGroupId } : null;
    },
  };
  return api;
}
