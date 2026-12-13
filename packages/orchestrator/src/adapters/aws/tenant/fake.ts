import { createHash } from 'node:crypto';
import type { CloudWatchFilterInput, CloudWatchLogEvent } from '../../../hosting/cloudWatchLogs';
import type {
  TenantClients,
  TenantCloudFormation,
  TenantEc2,
  TenantEcr,
  TenantIam,
  TenantIamRole,
  TenantPolicyDocument,
  TenantLogs,
  TenantRdsData,
  TenantSecretsManager,
  TenantSqlValue,
  TenantStack,
  TenantStackWrite,
  TenantStatement,
} from './clients';
import type {
  TenantEcs,
  TenantEcsDeployment,
  TenantEcsTask,
  TenantElb,
  TenantSsm,
  TenantTargetHealth,
} from './container/ecsClient';
import { AwsTenantApiError, TenantRoleUnavailableError } from './errors';
import { frontDoorDefinition } from './function';
import type {
  TenantCloudWatch,
  TenantFunctionState,
  TenantFunctionVersion,
  TenantLambda,
  TenantMetricPoint,
  TenantMetricSeriesQuery,
  TenantMetricSum,
} from './function/lambdaClient';

// The FAULT-INJECTING FAKE of a tenant account (MOTIR-10004): CloudFormation held
// in memory by stack name, with the state machine's in-progress states, and a
// control that makes the Nth call of a named operation throw — before it acts
// (the request never landed) or after (it landed, the answer was lost). A test
// cuts a run off at every call in turn and replays it. Later cards add their
// services' fakes to the same bundle.

export type FakeCloudFormationOperation = keyof TenantCloudFormation;

export interface FakeStackRecord {
  status: string;
  templateBody: string;
  parameters: Record<string, string>;
  tags: Record<string, string>;
  outputs: Record<string, string>;
  /** Describes left before an in-progress state settles. */
  pendingPolls: number;
  settlesTo: string;
  /** What the stack becomes when it settles. */
  next: TenantStackWrite | null;
  createdAt: Date;
  /** CloudFormation's reason for the status, once it has one. */
  statusReason?: string;
  /** What the status's reason becomes when it settles. */
  settlesWithReason?: string;
}

export interface FakeTenantCloudFormation extends TenantCloudFormation {
  readonly stacks: ReadonlyMap<string, FakeStackRecord>;
  /** Every call made, in order: `operation:stackName`. */
  readonly calls: string[];
  /** The `n`th call (1-based, counted from now) of `operation` throws — `before`
   *  it acts, or `after` it has. */
  failAt(operation: FakeCloudFormationOperation, n: number, when?: 'before' | 'after'): void;
  /** The next create of `name` fails and rolls back (`ROLLBACK_COMPLETE`), or —
   *  given `leaving`, the resources the rollback cannot delete — ends
   *  `ROLLBACK_FAILED` (MOTIR-12530). */
  failNextCreate(name: string, leaving?: readonly string[]): void;
  /** The next delete of `name` cannot delete `leaving` and ends `DELETE_FAILED`. */
  failNextDelete(name: string, leaving: readonly string[]): void;
  /** Put a stack in any state, as another actor would. */
  setStatus(name: string, status: string, pendingPolls?: number, settlesTo?: string): void;
  /** How many describes an in-progress state lasts (default 1). */
  pollsToSettle: number;
}

/** Thrown by an `outputs` hook when the service a resource belongs to refuses
 *  it: the stack write settles rolled back (`ROLLBACK_COMPLETE` on a create,
 *  `UPDATE_ROLLBACK_COMPLETE` on an update) with this as its reason. */
export class FakeStackResourceFailure extends Error {
  constructor(
    readonly resource: string,
    message: string,
  ) {
    super(message);
    this.name = 'FakeStackResourceFailure';
  }
}

export interface FakeTenantCloudFormationOptions {
  /** A stack's outputs from its name and parameters (default: every parameter
   *  echoed, plus `StackName`). */
  readonly outputs?: (
    name: string,
    parameters: Readonly<Record<string, string>>,
    generation: number,
    templateBody: string,
  ) => Record<string, string>;
  /** Told when a stack's delete completes. */
  readonly onDeleted?: (name: string) => void;
  /** The clock a create is stamped with. */
  readonly now?: () => Date;
}

export function createFakeTenantCloudFormation(
  options: FakeTenantCloudFormationOptions = {},
): FakeTenantCloudFormation {
  const outputsOf = options.outputs ?? ((name, parameters) => ({ StackName: name, ...parameters }));
  const now = options.now ?? (() => new Date());
  const stacks = new Map<string, FakeStackRecord>();
  const calls: string[] = [];
  const faults: Array<{ operation: string; at: number; when: 'before' | 'after' }> = [];
  const counts = new Map<string, number>();
  /** Stack name → the resources its failing create's rollback leaves (empty: a
   *  clean rollback). */
  const failingCreates = new Map<string, readonly string[]>();
  const failingDeletes = new Map<string, readonly string[]>();
  const leftReason = (leaving: readonly string[]) =>
    `The following resource(s) failed to delete: [${leaving.join(', ')}]. `;
  // Each create is a new stack id; a re-created stack's suffix differs.
  let generation = 0;
  const generations = new Map<string, number>();

  /** Counts the call; throws when a `before` fault is due; answers whether an
   *  `after` fault is. */
  function enter(operation: FakeCloudFormationOperation, name: string): boolean {
    calls.push(`${operation}:${name}`);
    const count = (counts.get(operation) ?? 0) + 1;
    counts.set(operation, count);
    const index = faults.findIndex((f) => f.operation === operation && f.at === count);
    if (index < 0) return false;
    const [fault] = faults.splice(index, 1);
    if (fault!.when === 'before') throw injected();
    return true;
  }
  const injected = () => new AwsTenantApiError('cloudformation', 'InjectedFault', null);

  function missing(name: string): AwsTenantApiError {
    return new AwsTenantApiError('cloudformation', `ValidationError:${name}`, 400);
  }

  function snapshot(name: string, record: FakeStackRecord): TenantStack {
    return {
      name,
      status: record.status,
      parameters: { ...record.parameters },
      tags: { ...record.tags },
      outputs: { ...record.outputs },
      createdAt: record.createdAt,
      ...(record.statusReason ? { statusReason: record.statusReason } : {}),
    };
  }

  function settle(name: string, record: FakeStackRecord): void {
    record.status = record.settlesTo;
    record.statusReason = record.settlesWithReason;
    record.settlesWithReason = undefined;
    if (record.status === 'DELETE_COMPLETE') {
      stacks.delete(name);
      options.onDeleted?.(name);
      return;
    }
    const next = record.next;
    if (next && (record.status === 'CREATE_COMPLETE' || record.status === 'UPDATE_COMPLETE')) {
      let outputs: Record<string, string>;
      try {
        outputs = outputsOf(name, next.parameters, generations.get(name) ?? 0, next.templateBody);
      } catch (err) {
        if (!(err instanceof FakeStackResourceFailure)) throw err;
        // A resource the service refused: CloudFormation rolls the whole write
        // back, and the stack keeps what it had.
        record.status =
          record.status === 'CREATE_COMPLETE' ? 'ROLLBACK_COMPLETE' : 'UPDATE_ROLLBACK_COMPLETE';
        record.statusReason = `The following resource(s) failed: [${err.resource}]. ${err.message}`;
        record.next = null;
        return;
      }
      record.templateBody = next.templateBody;
      record.parameters = { ...next.parameters };
      record.tags = { ...next.tags };
      record.outputs = outputs;
    }
    record.next = null;
  }

  const fake: FakeTenantCloudFormation = {
    stacks,
    calls,
    pollsToSettle: 1,

    failAt(operation, n, when = 'before') {
      faults.push({ operation, at: (counts.get(operation) ?? 0) + n, when });
    },
    failNextCreate(name, leaving = []) {
      failingCreates.set(name, leaving);
    },
    failNextDelete(name, leaving) {
      failingDeletes.set(name, leaving);
    },
    setStatus(name, status, pendingPolls = 0, settlesTo = status) {
      const record = stacks.get(name);
      if (!record) throw missing(name);
      // Another actor's status carries no earlier reason.
      Object.assign(record, {
        status,
        pendingPolls,
        settlesTo,
        statusReason: undefined,
        settlesWithReason: undefined,
      });
    },

    async listStacks() {
      const lost = enter('listStacks', '*');
      const answer = [...stacks.entries()]
        .map(([name, record]) => ({ name, status: record.status }))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (lost) throw injected();
      return answer;
    },

    async describeStack(name) {
      const lost = enter('describeStack', name);
      const record = stacks.get(name);
      let answer: TenantStack | null = null;
      if (record) {
        if (record.status.endsWith('_IN_PROGRESS')) {
          if (record.pendingPolls <= 0) settle(name, record);
          else record.pendingPolls -= 1;
        }
        answer = stacks.has(name) ? snapshot(name, record) : null;
      }
      if (lost) throw injected();
      return answer;
    },

    async getTemplateBody(name) {
      const lost = enter('getTemplateBody', name);
      const record = stacks.get(name);
      if (!record) throw missing(name);
      if (lost) throw injected();
      return record.templateBody;
    },

    async createStack(input) {
      const lost = enter('createStack', input.name);
      if (stacks.has(input.name)) {
        throw new AwsTenantApiError('cloudformation', 'AlreadyExistsException', 400);
      }
      const leaving = failingCreates.get(input.name);
      const fails = failingCreates.delete(input.name);
      const rollbackFails = (leaving?.length ?? 0) > 0;
      generations.set(input.name, (generation += 1));
      stacks.set(input.name, {
        status: 'CREATE_IN_PROGRESS',
        templateBody: input.templateBody,
        parameters: { ...input.parameters },
        tags: { ...input.tags },
        outputs: {},
        pendingPolls: fake.pollsToSettle,
        settlesTo: !fails
          ? 'CREATE_COMPLETE'
          : rollbackFails
            ? 'ROLLBACK_FAILED'
            : 'ROLLBACK_COMPLETE',
        next: fails ? null : input,
        createdAt: now(),
        ...(rollbackFails ? { settlesWithReason: leftReason(leaving!) } : {}),
      });
      if (lost) throw injected();
    },

    async updateStack(input) {
      const lost = enter('updateStack', input.name);
      const record = stacks.get(input.name);
      if (!record) throw missing(input.name);
      if (record.status.endsWith('_IN_PROGRESS')) {
        throw new AwsTenantApiError('cloudformation', 'ValidationError:InProgress', 400);
      }
      const unchanged =
        record.templateBody === input.templateBody &&
        JSON.stringify(record.parameters) === JSON.stringify(input.parameters) &&
        JSON.stringify(record.tags) === JSON.stringify(input.tags);
      if (!unchanged) {
        Object.assign(record, {
          status: 'UPDATE_IN_PROGRESS',
          pendingPolls: fake.pollsToSettle,
          settlesTo: 'UPDATE_COMPLETE',
          next: input,
        });
      }
      if (lost) throw injected();
      return unchanged ? 'no_change' : 'updating';
    },

    async deleteStack(name) {
      const lost = enter('deleteStack', name);
      const record = stacks.get(name);
      if (record && !record.status.endsWith('_IN_PROGRESS')) {
        const leaving = failingDeletes.get(name);
        failingDeletes.delete(name);
        Object.assign(record, {
          status: 'DELETE_IN_PROGRESS',
          pendingPolls: fake.pollsToSettle,
          settlesTo: leaving ? 'DELETE_FAILED' : 'DELETE_COMPLETE',
          settlesWithReason: leaving ? leftReason(leaving) : undefined,
          next: null,
        });
      }
      if (lost) throw injected();
    },
  };
  return fake;
}

// ── RDS Data API and Secrets Manager (MOTIR-10007) ──────────────────────────

export type FakeTenantOperation =
  | FakeCloudFormationOperation
  | 'executeStatement'
  | 'getSecretValue'
  | 'putSecretValue';

/** Faults counted per operation, as the CloudFormation fake counts them. */
function faultCounter(service: string) {
  const faults: Array<{ operation: string; at: number; when: 'before' | 'after' }> = [];
  const counts = new Map<string, number>();
  return {
    failAt(operation: string, n: number, when: 'before' | 'after' = 'before') {
      faults.push({ operation, at: (counts.get(operation) ?? 0) + n, when });
    },
    /** Throws for a `before` fault; answers whether an `after` one is due. */
    enter(operation: string): boolean {
      const count = (counts.get(operation) ?? 0) + 1;
      counts.set(operation, count);
      const index = faults.findIndex((f) => f.operation === operation && f.at === count);
      if (index < 0) return false;
      const [fault] = faults.splice(index, 1);
      if (fault!.when === 'before') throw new AwsTenantApiError(service, 'InjectedFault', null);
      return true;
    },
    injected: () => new AwsTenantApiError(service, 'InjectedFault', null),
  };
}

/** A role on the fake cluster. */
export interface FakeDatabaseRole {
  password: string;
}

export interface FakeTenantRdsData extends TenantRdsData {
  /** Roles by name, and databases by name with their owner. */
  readonly roles: Map<string, FakeDatabaseRole>;
  readonly databases: Map<string, { owner: string }>;
  /** Every statement run, in order. */
  readonly statements: TenantStatement[];
  failAt(operation: 'executeStatement', n: number, when?: 'before' | 'after'): void;
  /** The next `n` statements answer that the cluster is resuming. */
  resumingFor(n: number): void;
}

const ident = String.raw`"([a-z0-9_]+)"`;

/** The fake cluster: understands exactly the statements the database module
 *  sends, and refuses anything else. */
export function createFakeTenantRdsData(mainDatabase = 'app'): FakeTenantRdsData {
  const roles = new Map<string, FakeDatabaseRole>();
  const databases = new Map<string, { owner: string }>([[mainDatabase, { owner: 'motir_master' }]]);
  const statements: TenantStatement[] = [];
  const counter = faultCounter('rds-data');
  let resuming = 0;

  function run(statement: TenantStatement): TenantSqlValue[][] {
    const { sql } = statement;
    const p = statement.parameters ?? {};
    let m: RegExpExecArray | null;
    if (/^SELECT 1 FROM pg_roles WHERE rolname = :name$/.test(sql)) {
      return roles.has(p['name']!) ? [[1]] : [];
    }
    if (/^SELECT 1 FROM pg_database WHERE datname = :name$/.test(sql)) {
      return databases.has(p['name']!) ? [[1]] : [];
    }
    if ((m = new RegExp(`^CREATE ROLE ${ident} WITH LOGIN PASSWORD '([A-Za-z0-9]+)'$`).exec(sql))) {
      if (roles.has(m[1]!)) throw new AwsTenantApiError('rds-data', 'DuplicateObject', 400);
      roles.set(m[1]!, { password: m[2]! });
      return [];
    }
    if ((m = new RegExp(`^ALTER ROLE ${ident} WITH LOGIN PASSWORD '([A-Za-z0-9]+)'$`).exec(sql))) {
      const role = roles.get(m[1]!);
      if (!role) throw new AwsTenantApiError('rds-data', 'UndefinedObject', 400);
      role.password = m[2]!;
      return [];
    }
    if ((m = new RegExp(`^GRANT ${ident} TO CURRENT_USER$`).exec(sql))) {
      if (!roles.has(m[1]!)) throw new AwsTenantApiError('rds-data', 'UndefinedObject', 400);
      return [];
    }
    if ((m = new RegExp(`^CREATE DATABASE ${ident} OWNER ${ident}$`).exec(sql))) {
      if (databases.has(m[1]!)) throw new AwsTenantApiError('rds-data', 'DuplicateDatabase', 400);
      databases.set(m[1]!, { owner: m[2]! });
      return [];
    }
    if ((m = new RegExp(`^ALTER DATABASE ${ident} OWNER TO ${ident}$`).exec(sql))) {
      databases.set(m[1]!, { owner: m[2]! });
      return [];
    }
    if ((m = new RegExp(`^DROP DATABASE IF EXISTS ${ident} WITH \\(FORCE\\)$`).exec(sql))) {
      databases.delete(m[1]!);
      return [];
    }
    if ((m = new RegExp(`^DROP ROLE IF EXISTS ${ident}$`).exec(sql))) {
      roles.delete(m[1]!);
      return [];
    }
    throw new AwsTenantApiError('rds-data', 'UnsupportedStatement', 400);
  }

  return {
    roles,
    databases,
    statements,
    failAt: (operation, n, when) => counter.failAt(operation, n, when),
    resumingFor(n) {
      resuming = n;
    },
    async executeStatement(statement) {
      const lost = counter.enter('executeStatement');
      if (resuming > 0) {
        resuming -= 1;
        throw new AwsTenantApiError('rds-data', 'DatabaseResumingException', 400);
      }
      statements.push(statement);
      const rows = run(statement);
      if (lost) throw counter.injected();
      return rows;
    },
  };
}

export interface FakeTenantSecretsManager extends TenantSecretsManager {
  /** Secret values by ARN. A secret a stack generated reads as
   *  `{"password":…}` the first time it is asked for. */
  readonly values: Map<string, string>;
  /** Values put under a version id, by `<arn>@<versionId>`. */
  readonly versions: Map<string, string>;
  readonly calls: string[];
  failAt(
    operation: 'getSecretValue' | 'putSecretValue',
    n: number,
    when?: 'before' | 'after',
  ): void;
}

/** A generated password, deterministic per secret. */
export function fakeGeneratedPassword(secretArn: string): string {
  return createHash('sha256').update(secretArn).digest('hex').slice(0, 32);
}

export function createFakeTenantSecretsManager(): FakeTenantSecretsManager {
  const values = new Map<string, string>();
  const versions = new Map<string, string>();
  const calls: string[] = [];
  const counter = faultCounter('secretsmanager');
  return {
    values,
    versions,
    calls,
    failAt: (operation, n, when) => counter.failAt(operation, n, when),
    async getSecretValue(secretId) {
      calls.push(`getSecretValue:${secretId}`);
      const lost = counter.enter('getSecretValue');
      if (!values.has(secretId)) {
        if (!secretId.startsWith('arn:aws:secretsmanager:')) {
          throw new AwsTenantApiError('secretsmanager', 'ResourceNotFoundException', 400);
        }
        values.set(secretId, JSON.stringify({ password: fakeGeneratedPassword(secretId) }));
      }
      if (lost) throw counter.injected();
      return values.get(secretId)!;
    },
    async putSecretValue(secretId, value, versionId) {
      calls.push(`putSecretValue:${secretId}`);
      const lost = counter.enter('putSecretValue');
      if (versionId) {
        const key = `${secretId}@${versionId}`;
        const held = versions.get(key);
        // AWS ignores the same value under the same id, and refuses another.
        if (held !== undefined && held !== value) {
          throw new AwsTenantApiError('secretsmanager', 'ResourceExistsException', 400);
        }
        versions.set(key, value);
      }
      values.set(secretId, value);
      if (lost) throw counter.injected();
    },
  };
}

/** The outputs the tenant templates give, for the stack names the README
 *  fixes — so a fake account answers like a real one. Any other stack echoes. */
export function fakeTenantStackOutputs(
  accountId: string,
  region: string,
): (
  name: string,
  parameters: Readonly<Record<string, string>>,
  generation: number,
) => Record<string, string> {
  const secret = (name: string, generation: number) =>
    `arn:aws:secretsmanager:${region}:${accountId}:secret:${name}-g${generation}`;
  return (name, parameters, generation): Record<string, string> => {
    if (name === 'motir-network') {
      return {
        VpcId: 'vpc-fake',
        PrivateSubnetIds: 'subnet-private-a,subnet-private-b',
        PublicSubnetIds: 'subnet-public-a,subnet-public-b',
        DatabaseSecurityGroupId: 'sg-database',
        AppSecurityGroupId: 'sg-app',
        AlbArn: `arn:aws:elasticloadbalancing:${region}:${accountId}:loadbalancer/app/motir-tenant/1`,
        AlbListenerArn: `arn:aws:elasticloadbalancing:${region}:${accountId}:listener/app/motir-tenant/1/2`,
        AlbDnsName: `internal-motir-tenant-1.${region}.elb.amazonaws.com`,
        FrontDoorDomainName: 'd1fake0frontdoor.cloudfront.net',
        FrontDoorVpcOriginId: 'vo_fake0frontdoor',
      };
    }
    let m = /^motir-database-([a-z0-9]+)$/.exec(name);
    if (m) {
      return {
        ClusterArn: `arn:aws:rds:${region}:${accountId}:cluster:motir-${m[1]}`,
        ClusterEndpoint: `motir-${m[1]}.cluster-fake.${region}.rds.amazonaws.com`,
        MasterSecretArn: secret(`motir/${m[1]}/database-master`, generation),
        ProductionConnectionSecretArn: secret(`motir/${m[1]}/production/database`, generation),
        DatabaseName: 'app',
      };
    }
    m = /^motir-database-([a-z0-9]+)-pr([0-9]+)$/.exec(name);
    if (m) {
      return { PreviewSecretArn: secret(`motir/${m[1]}/preview-${m[2]}/database`, generation) };
    }
    m = /^motir-registry-([a-z0-9]+)$/.exec(name);
    if (m) {
      const registry = `${accountId}.dkr.ecr.${region}.amazonaws.com/mh/${m[1]}`;
      const role = (environment: string) =>
        `arn:aws:iam::${accountId}:role/mh-${m![1]}-${environment}-push`;
      return {
        PreviewRepositoryUri: `${registry}/preview`,
        ProductionRepositoryUri: `${registry}/production`,
        PreviewPushRoleArn: role('preview'),
        ProductionPushRoleArn: role('production'),
      };
    }
    return { StackName: name, ...parameters };
  };
}

// ── Lambda and CloudWatch (MOTIR-10008) ─────────────────────────────────────

/** One function, as the release stack made it. */
export interface FakeFunction {
  /** Published versions and the description each was published with. */
  readonly versions: Map<string, string>;
  /** The last version number published; Lambda never reuses one, even after
   *  the version is deleted. */
  lastVersion: number;
  /** The version the stack's own Version resource holds. */
  stackVersion: string | null;
  stackDescription: string | null;
  /** Where `live` points, which a rollback moves outside the stack. */
  alias: string | null;
  /** The versions `live` still routes to while the concurrency on a version it
   *  was just moved to is not ready (MOTIR-12793). */
  aliasWeights: Record<string, number>;
  /** The function's own IAM-auth URL. */
  readonly url: string;
  /** Its front door's public URL (MOTIR-10129), the one a forwarder reaches. */
  readonly frontDoorUrl: string;
  /** The front door's published versions, each as the configuration it was
   *  published from (MOTIR-12786). */
  readonly frontDoorVersions: string[];
  /** The `FrontDoorRevision` the stack's FrontDoorVersion was published for. */
  frontDoorRevision: string | null;
  readonly arn: string;
}

export type FakeLambdaOperation = keyof TenantLambda;

export interface FakeTenantLambda extends TenantLambda {
  readonly functions: Map<string, FakeFunction>;
  /** Every call made, in order: `operation:functionName`. */
  readonly calls: string[];
  /** A version's state; every version is `active` unless set. */
  setState(functionName: string, version: string, state: TenantFunctionState): void;
  /** A version's last update and change time (MOTIR-12104); `successful` and
   *  no time unless set. */
  setVersionFacts(
    functionName: string,
    version: string,
    facts: Partial<Omit<TenantFunctionVersion, 'state'>>,
  ): void;
  /** The provisioned-concurrency status on an alias; none unless set. Setting
   *  `READY` also ends the routing to the version the alias was moved off
   *  (MOTIR-12793). */
  setProvisioned(functionName: string, alias: string, status: string | null): void;
  failAt(operation: FakeLambdaOperation, n: number, when?: 'before' | 'after'): void;
  /** What the release stack does to the function when it settles: create it,
   *  publish a version when the image or config hash changed, point `live` at
   *  the stack's version. Answers the stack's outputs. */
  applyReleaseStack(
    parameters: Readonly<Record<string, string>>,
    generation: number,
    templateBody?: string,
  ): Record<string, string>;
  /** The release stack's delete removes the function and every version. */
  removeFunction(functionName: string): void;
}

/**
 * The release stack's FrontDoorVersion, as Lambda publishes it: a new revision
 * asks for a new version, and Lambda refuses one when the front door function
 * is configured exactly as its latest version — its definition in the template
 * as the parameters resolve it (MOTIR-12786). Checked before the stack changes
 * anything, so a refusal rolls the whole write back.
 */
function publishFrontDoor(
  fn: FakeFunction,
  parameters: Readonly<Record<string, string>>,
  templateBody: string,
): void {
  const revision = parameters['FrontDoorRevision'] ?? '';
  if (revision === fn.frontDoorRevision) return;
  const configuration = JSON.stringify([
    frontDoorDefinition(templateBody).replaceAll('${FrontDoorRevision}', revision),
    parameters['OriginSecret'] ?? '',
    parameters['OriginAccess'] ?? '',
  ]);
  const latest = fn.frontDoorVersions.length;
  if (latest > 0 && fn.frontDoorVersions[latest - 1] === configuration) {
    throw new FakeStackResourceFailure(
      'FrontDoorVersion',
      `A version for this Lambda function exists ( ${latest} ). Modify the function to create a new version.`,
    );
  }
  fn.frontDoorVersions.push(configuration);
  fn.frontDoorRevision = revision;
}

export function createFakeTenantLambda(accountId: string, region: string): FakeTenantLambda {
  const functions = new Map<string, FakeFunction>();
  const states = new Map<string, TenantFunctionState>();
  const versionFacts = new Map<string, Partial<Omit<TenantFunctionVersion, 'state'>>>();
  const provisioned = new Map<string, string>();
  const calls: string[] = [];
  const counter = faultCounter('lambda');
  const missing = () => new AwsTenantApiError('lambda', 'ResourceNotFoundException', 404);

  async function call<T>(operation: FakeLambdaOperation, name: string, act: () => T): Promise<T> {
    calls.push(`${operation}:${name}`);
    const lost = counter.enter(operation);
    const answer = act();
    if (lost) throw counter.injected();
    return answer;
  }

  return {
    functions,
    calls,
    setState(functionName, version, state) {
      states.set(`${functionName}:${version}`, state);
    },
    setVersionFacts(functionName, version, facts) {
      versionFacts.set(`${functionName}:${version}`, facts);
    },
    setProvisioned(functionName, alias, status) {
      if (status === null) provisioned.delete(`${functionName}:${alias}`);
      else provisioned.set(`${functionName}:${alias}`, status);
      const fn = functions.get(functionName);
      if (fn && status !== 'IN_PROGRESS') fn.aliasWeights = {};
    },
    failAt: (operation, n, when) => counter.failAt(operation, n, when),

    applyReleaseStack(parameters, generation, templateBody) {
      const name = parameters['AppRef']!;
      let fn = functions.get(name);
      if (!fn) {
        const idOf = (seed: string) => createHash('sha256').update(seed).digest('hex').slice(0, 32);
        const id = idOf(`${name}:${generation}`);
        fn = {
          versions: new Map(),
          lastVersion: 0,
          stackVersion: null,
          stackDescription: null,
          alias: null,
          aliasWeights: {},
          url: `https://${id}.lambda-url.${region}.on.aws/`,
          frontDoorUrl: `https://${idOf(`${name}:${generation}:front-door`)}.lambda-url.${region}.on.aws/`,
          frontDoorVersions: [],
          frontDoorRevision: null,
          arn: `arn:aws:lambda:${region}:${accountId}:function:${name}`,
        };
        functions.set(name, fn);
      }
      const outputs: Record<string, string> = {
        FunctionName: name,
        FunctionArn: fn.arn,
        EnvironmentSecretArn: `arn:aws:secretsmanager:${region}:${accountId}:secret:motir/${name}/environment-g${generation}`,
      };
      const hash = parameters['ConfigHash'] ?? '';
      if (!hash) return outputs;
      if (templateBody !== undefined) publishFrontDoor(fn, parameters, templateBody);
      const description = `${parameters['ImageUri']} ${hash}`;
      if (description !== fn.stackDescription) {
        fn.lastVersion += 1;
        const version = String(fn.lastVersion);
        fn.versions.set(version, description);
        fn.stackVersion = version;
        fn.stackDescription = description;
      }
      // The stack's alias update waits for the concurrency to be ready.
      fn.alias = fn.stackVersion;
      fn.aliasWeights = {};
      if (provisioned.has(`${name}:live`)) provisioned.set(`${name}:live`, 'READY');
      return {
        ...outputs,
        FunctionUrl: fn.url,
        LiveVersion: fn.stackVersion!,
        FrontDoorUrl: fn.frontDoorUrl,
      };
    },
    removeFunction(functionName) {
      functions.delete(functionName);
    },

    getAlias: (functionName) =>
      call('getAlias', functionName, () => functions.get(functionName)?.alias ?? null),
    updateAlias: (functionName, alias, version) =>
      call('updateAlias', functionName, () => {
        const fn = functions.get(functionName);
        if (!fn || !fn.versions.has(version)) throw missing();
        // An alias that carries provisioned concurrency keeps sending all of its
        // traffic to the version it leaves until the concurrency on the new one
        // is READY (MOTIR-12793) — which `setProvisioned(…, 'READY')` stands for.
        const key = `${functionName}:${alias}`;
        if (provisioned.has(key) && fn.alias !== null && fn.alias !== version) {
          fn.aliasWeights = { [fn.alias]: 1 };
          provisioned.set(key, 'IN_PROGRESS');
        }
        fn.alias = version;
      }),
    getAliasRouting: (functionName) =>
      call('getAliasRouting', functionName, () => {
        const fn = functions.get(functionName);
        if (!fn?.alias) return null;
        return { version: fn.alias, additionalVersionWeights: { ...fn.aliasWeights } };
      }),
    deleteVersion: (functionName, version) =>
      call('deleteVersion', functionName, () => {
        const fn = functions.get(functionName);
        if (!fn?.versions.has(version)) return;
        if (fn.alias === version) {
          throw new AwsTenantApiError('lambda', 'ResourceConflictException', 409);
        }
        fn.versions.delete(version);
      }),
    listVersions: (functionName) =>
      call('listVersions', functionName, () => {
        const fn = functions.get(functionName);
        if (!fn) throw missing();
        return [...fn.versions.keys()];
      }),
    getFunctionState: (functionName, version) =>
      call('getFunctionState', functionName, () => {
        if (!functions.get(functionName)?.versions.has(version)) return null;
        return states.get(`${functionName}:${version}`) ?? 'active';
      }),
    getFunctionVersion: (functionName, version) =>
      call('getFunctionVersion', functionName, () => {
        if (!functions.get(functionName)?.versions.has(version)) return null;
        const key = `${functionName}:${version}`;
        const facts = versionFacts.get(key) ?? {};
        return {
          state: states.get(key) ?? 'active',
          lastUpdateStatus:
            facts.lastUpdateStatus === undefined ? 'successful' : facts.lastUpdateStatus,
          lastModified: facts.lastModified ?? null,
        };
      }),
    getProvisionedConcurrency: (functionName, alias) =>
      call('getProvisionedConcurrency', functionName, () => {
        if (!functions.has(functionName)) throw missing();
        return provisioned.get(`${functionName}:${alias}`) ?? null;
      }),
  };
}

export interface FakeTenantCloudWatch extends TenantCloudWatch {
  /** The `Duration` sum (ms) each function answers, whatever the window. */
  readonly durationSums: Map<string, number>;
  readonly queries: TenantMetricSum[];
  /** The recorded points of each series, keyed by `fakeMetricKey`; a series
   *  answers the points inside the query's window, oldest first (MOTIR-12191). */
  readonly series: Map<string, TenantMetricPoint[]>;
  readonly seriesQueries: TenantMetricSeriesQuery[];
  failAt(operation: 'sumMetric' | 'metricPoints', n: number, when?: 'before' | 'after'): void;
}

/** The fake's key of one metric series: its name and its dimension values. */
export function fakeMetricKey(metricName: string, dimensions: Readonly<Record<string, string>>) {
  const parts = Object.keys(dimensions)
    .sort()
    .map((name) => `${name}=${dimensions[name]}`);
  return [metricName, ...parts].join(':');
}

export function createFakeTenantCloudWatch(): FakeTenantCloudWatch {
  const durationSums = new Map<string, number>();
  const queries: TenantMetricSum[] = [];
  const series = new Map<string, TenantMetricPoint[]>();
  const seriesQueries: TenantMetricSeriesQuery[] = [];
  const counter = faultCounter('cloudwatch');
  return {
    durationSums,
    queries,
    series,
    seriesQueries,
    async metricPoints(query) {
      const lost = counter.enter('metricPoints');
      seriesQueries.push(query);
      const points = (series.get(fakeMetricKey(query.metricName, query.dimensions)) ?? [])
        .filter((p) => p.at >= query.start && p.at < query.end)
        .sort((a, b) => a.at.getTime() - b.at.getTime());
      if (lost) throw counter.injected();
      return points;
    },
    failAt: (operation, n, when) => counter.failAt(operation, n, when),
    async sumMetric(query) {
      const lost = counter.enter('sumMetric');
      queries.push(query);
      const sum =
        query.metricName === 'Duration'
          ? (durationSums.get(query.dimensions['FunctionName'] ?? '') ?? 0)
          : 0;
      if (lost) throw counter.injected();
      return sum;
    },
  };
}

// ── ECS, ELB and SSM (MOTIR-10009) ──────────────────────────────────────────

export interface FakeEcsTask extends TenantEcsTask {
  readonly service: string;
  lastStatus: string;
  stoppedAt: Date | null;
  stopCode: string | null;
  stoppedReason: string | null;
  container: TenantEcsTask['container'];
}

/** How a task stopped, for `stopTask`: a crash of its essential container by
 *  default. */
export interface FakeTaskStop {
  readonly stopCode?: string;
  readonly stoppedReason?: string;
  readonly exitCode?: number | null;
  readonly reason?: string | null;
}

export interface FakeEcsService {
  taskDefinition: string;
  desiredCount: number;
  deployments: TenantEcsDeployment[];
  /** Describes left before the rollout in progress settles. */
  pendingPolls: number;
  /** The rollout in progress ends FAILED. */
  failing: boolean;
}

export interface FakeTaskDefinition {
  readonly family: string;
  readonly revision: number;
  active: boolean;
  readonly cpu: number;
  readonly memory: number;
}

export type FakeEcsOperation = keyof TenantEcs;

export interface FakeTenantEcs extends TenantEcs {
  readonly services: Map<string, FakeEcsService>;
  readonly taskDefinitions: Map<string, FakeTaskDefinition>;
  /** Tasks still listed. */
  readonly tasks: FakeEcsTask[];
  readonly calls: string[];
  failAt(operation: FakeEcsOperation, n: number, when?: 'before' | 'after'): void;
  /** How many describes a rollout lasts (default 0: done at once). */
  rolloutPolls: number;
  /** The next rollout of the service ends FAILED. */
  failNextRollout(service: string): void;
  /** ECS drops stopped tasks from its listing after a while. */
  forgetStoppedTasks(): void;
  /** Stop a running task, as a crash would — ECS starts no replacement here. */
  stopTask(taskArn: string, how?: FakeTaskStop): void;
  /** Start a task of the service's current revision, as ECS does to replace a
   *  stopped one. */
  startTask(service: string): FakeEcsTask;
  applyReleaseStack(
    parameters: Readonly<Record<string, string>>,
    generation: number,
  ): Record<string, string>;
  removeService(appRef: string): void;
}

export function createFakeTenantEcs(
  accountId: string,
  region: string,
  now: () => Date,
): FakeTenantEcs {
  const services = new Map<string, FakeEcsService>();
  const taskDefinitions = new Map<string, FakeTaskDefinition>();
  const tasks: FakeEcsTask[] = [];
  const calls: string[] = [];
  const counter = faultCounter('ecs');
  const failing = new Set<string>();
  /** What each release stack last registered: its revision and its inputs. */
  const stackState = new Map<string, { key: string; taskDefinition: string }>();
  let taskSerial = 0;

  async function call<T>(operation: FakeEcsOperation, name: string, act: () => T): Promise<T> {
    calls.push(`${operation}:${name}`);
    const lost = counter.enter(operation);
    const answer = act();
    if (lost) throw counter.injected();
    return answer;
  }

  function startTask(service: string, taskDefinition: string): FakeEcsTask {
    const def = taskDefinitions.get(taskDefinition)!;
    taskSerial += 1;
    const task: FakeEcsTask = {
      service,
      taskArn: `arn:aws:ecs:${region}:${accountId}:task/${service}/t${String(taskSerial).padStart(4, '0')}`,
      taskDefinition,
      lastStatus: 'RUNNING',
      startedAt: now(),
      stoppedAt: null,
      cpu: def.cpu,
      memory: def.memory,
      stopCode: null,
      stoppedReason: null,
      container: null,
    };
    tasks.push(task);
    return task;
  }

  /** ECS's own stop — a rollout's replacement, a scale-in or a delete: the
   *  scheduler's code, the container stopped by signal. */
  function stop(task: FakeEcsTask, how: FakeTaskStop = {}): void {
    task.lastStatus = 'STOPPED';
    task.stoppedAt = now();
    task.stopCode = how.stopCode ?? 'ServiceSchedulerInitiated';
    task.stoppedReason = how.stoppedReason ?? 'Scaling activity initiated by deployment';
    task.container = {
      exitCode: how.exitCode === undefined ? 143 : how.exitCode,
      reason: how.reason ?? null,
    };
  }

  const running = (service: string) =>
    tasks.filter((t) => t.service === service && t.lastStatus !== 'STOPPED');

  /** Move the service onto `taskDefinition` with `desired` tasks. */
  function rollOut(name: string, svc: FakeEcsService, taskDefinition: string, desired: number) {
    const old = svc.deployments.find((d) => d.status === 'PRIMARY');
    svc.taskDefinition = taskDefinition;
    svc.desiredCount = desired;
    svc.failing = failing.delete(name);
    svc.deployments = [
      {
        taskDefinition,
        status: 'PRIMARY',
        rolloutState: 'IN_PROGRESS',
        createdAt: now(),
        updatedAt: now(),
      },
      ...(old ? [{ ...old, status: 'ACTIVE', updatedAt: now() }] : []),
    ];
    if (desired > 0) startTask(name, taskDefinition);
    svc.pendingPolls = fake.rolloutPolls;
    if (svc.pendingPolls <= 0) settle(name, svc);
  }

  function settle(name: string, svc: FakeEcsService): void {
    const primary = svc.deployments[0]!;
    if (svc.failing) {
      for (const t of running(name)) if (t.taskDefinition === primary.taskDefinition) stop(t);
      svc.deployments = [
        { ...primary, rolloutState: 'FAILED', updatedAt: now() },
        ...svc.deployments.slice(1),
      ];
      return;
    }
    for (const t of running(name)) if (t.taskDefinition !== primary.taskDefinition) stop(t);
    svc.deployments = [{ ...primary, rolloutState: 'COMPLETED', updatedAt: now() }];
  }

  const fake: FakeTenantEcs = {
    services,
    taskDefinitions,
    tasks,
    calls,
    rolloutPolls: 0,
    failAt: (operation, n, when) => counter.failAt(operation, n, when),
    failNextRollout(service) {
      failing.add(service);
    },
    forgetStoppedTasks() {
      for (let i = tasks.length - 1; i >= 0; i -= 1) {
        if (tasks[i]!.lastStatus === 'STOPPED') tasks.splice(i, 1);
      }
    },
    stopTask(taskArn, how) {
      const task = tasks.find((t) => t.taskArn === taskArn);
      if (task) {
        stop(task, {
          stopCode: 'EssentialContainerExited',
          stoppedReason: 'Essential container in task exited',
          exitCode: 1,
          ...how,
        });
      }
    },
    startTask(service) {
      return startTask(service, services.get(service)!.taskDefinition);
    },

    applyReleaseStack(parameters, generation) {
      const name = parameters['AppRef']!;
      const outputs: Record<string, string> = {
        ClusterArn: `arn:aws:ecs:${region}:${accountId}:cluster/${name}`,
        TargetGroupArn: `arn:aws:elasticloadbalancing:${region}:${accountId}:targetgroup/${name}/g${generation}`,
        EnvironmentSecretArn: `arn:aws:secretsmanager:${region}:${accountId}:secret:motir/${name}/environment-g${generation}`,
      };
      // Unpublished: no task definition, no service.
      if (!parameters['ConfigHash']) return outputs;
      const key = ['ImageUri', 'TaskCpu', 'TaskMemory', 'Port', 'ConfigHash']
        .map((k) => parameters[k] ?? '')
        .join('|');
      const state = stackState.get(name);
      let taskDefinition = state?.taskDefinition ?? '';
      if (key !== state?.key) {
        const revision = [...taskDefinitions.values()].filter((d) => d.family === name).length + 1;
        taskDefinition = `arn:aws:ecs:${region}:${accountId}:task-definition/${name}:${revision}`;
        taskDefinitions.set(taskDefinition, {
          family: name,
          revision,
          active: true,
          cpu: Number(parameters['TaskCpu']),
          memory: Number(parameters['TaskMemory']),
        });
      }
      let svc = services.get(name);
      if (!svc) {
        svc = { taskDefinition, desiredCount: 0, deployments: [], pendingPolls: 0, failing: false };
        services.set(name, svc);
        rollOut(name, svc, taskDefinition, 1);
      } else if (taskDefinition !== state?.taskDefinition) {
        rollOut(name, svc, taskDefinition, 1);
      }
      stackState.set(name, { key, taskDefinition });
      return {
        ...outputs,
        ServiceArn: `arn:aws:ecs:${region}:${accountId}:service/${name}/${name}`,
        ServiceName: name,
        TaskDefinitionArn: taskDefinition,
      };
    },
    removeService(appRef) {
      for (const t of running(appRef)) stop(t);
      services.delete(appRef);
      const state = stackState.get(appRef);
      // The stack deletes its current revision; the replaced ones it retained stay.
      if (state) taskDefinitions.get(state.taskDefinition)!.active = false;
      stackState.delete(appRef);
    },

    describeService: (cluster, service) =>
      call('describeService', service, () => {
        const svc = services.get(service);
        if (!svc || cluster !== service) return null;
        if (svc.deployments[0]?.rolloutState === 'IN_PROGRESS') {
          if (svc.pendingPolls <= 0) settle(service, svc);
          else svc.pendingPolls -= 1;
        }
        return {
          taskDefinition: svc.taskDefinition,
          desiredCount: svc.desiredCount,
          runningCount: running(service).filter((t) => t.taskDefinition === svc.taskDefinition)
            .length,
          deployments: svc.deployments.map((d) => ({ ...d })),
        };
      }),
    updateService: (_cluster, service, taskDefinition) =>
      call('updateService', service, () => {
        const svc = services.get(service);
        if (!svc || !taskDefinitions.get(taskDefinition)?.active) {
          throw new AwsTenantApiError('ecs', 'InvalidParameterException', 400);
        }
        rollOut(service, svc, taskDefinition, svc.desiredCount);
      }),
    listTaskDefinitions: (family) =>
      call('listTaskDefinitions', family, () =>
        [...taskDefinitions.entries()]
          .filter(([, d]) => d.family === family && d.active)
          .sort(([, a], [, b]) => a.revision - b.revision)
          .map(([arn]) => arn),
      ),
    deregisterTaskDefinition: (taskDefinition) =>
      call('deregisterTaskDefinition', taskDefinition, () => {
        const def = taskDefinitions.get(taskDefinition);
        if (def) def.active = false;
      }),
    listTasks: (_cluster, service) =>
      call('listTasks', service, () =>
        tasks
          .filter((t) => t.service === service)
          .map(({ service: _service, ...task }) => ({ ...task })),
      ),
  };
  return fake;
}

export interface FakeTenantElb extends TenantElb {
  /** Each release's listener rule priority, by app. */
  readonly rules: Map<string, number>;
  /** Each OPEN release's second rule priority, by app (MOTIR-12128). */
  readonly openRules: Map<string, number>;
  /** Apps whose targets fail their health check. */
  readonly unhealthy: Set<string>;
  readonly calls: string[];
  failAt(operation: keyof TenantElb, n: number, when?: 'before' | 'after'): void;
}

/** Target health follows the fake ECS: a running task of the service's current
 *  revision is a target, `initial` while its rollout is in progress. */
export function createFakeTenantElb(ecs: FakeTenantEcs): FakeTenantElb {
  const rules = new Map<string, number>();
  const openRules = new Map<string, number>();
  const unhealthy = new Set<string>();
  const calls: string[] = [];
  const counter = faultCounter('elasticloadbalancing');
  async function call<T>(operation: keyof TenantElb, name: string, act: () => T): Promise<T> {
    calls.push(`${operation}:${name}`);
    const lost = counter.enter(operation);
    const answer = act();
    if (lost) throw counter.injected();
    return answer;
  }
  return {
    rules,
    openRules,
    unhealthy,
    calls,
    failAt: (operation, n, when) => counter.failAt(operation, n, when),
    describeTargetHealth: (targetGroupArn) =>
      call('describeTargetHealth', targetGroupArn, () => {
        const app = targetGroupArn.split('/')[1]!;
        const svc = ecs.services.get(app);
        if (!svc) throw new AwsTenantApiError('elasticloadbalancing', 'TargetGroupNotFound', 400);
        const settling = svc.deployments[0]?.rolloutState === 'IN_PROGRESS';
        return ecs.tasks
          .filter((t) => t.service === app && t.lastStatus !== 'STOPPED')
          .filter((t) => t.taskDefinition === svc.taskDefinition)
          .map<TenantTargetHealth>(() =>
            settling ? 'initial' : unhealthy.has(app) ? 'unhealthy' : 'healthy',
          );
      }),
    listRulePriorities: (listenerArn) =>
      call('listRulePriorities', listenerArn, () => [...rules.values(), ...openRules.values()]),
  };
}

export interface FakeTenantSsm extends TenantSsm {
  readonly parameters: Map<string, { value: string; tags: Record<string, string> }>;
  readonly calls: string[];
  failAt(operation: keyof TenantSsm, n: number, when?: 'before' | 'after'): void;
}

export function createFakeTenantSsm(): FakeTenantSsm {
  const parameters = new Map<string, { value: string; tags: Record<string, string> }>();
  const calls: string[] = [];
  const counter = faultCounter('ssm');
  async function call<T>(operation: keyof TenantSsm, name: string, act: () => T): Promise<T> {
    calls.push(`${operation}:${name}`);
    const lost = counter.enter(operation);
    const answer = act();
    if (lost) throw counter.injected();
    return answer;
  }
  return {
    parameters,
    calls,
    failAt: (operation, n, when) => counter.failAt(operation, n, when),
    getParameter: (name) => call('getParameter', name, () => parameters.get(name)?.value ?? null),
    putParameter: (name, value, tags) =>
      call('putParameter', name, () => {
        parameters.set(name, { value, tags: { ...parameters.get(name)?.tags, ...tags } });
      }),
    deleteParameter: (name) =>
      call('deleteParameter', name, () => {
        parameters.delete(name);
      }),
  };
}

export interface FakeTenantEc2 extends TenantEc2 {
  /** The AWS-managed prefix lists of the region, by name. */
  readonly prefixLists: Map<string, string>;
  readonly calls: string[];
  failAt(operation: keyof TenantEc2, n: number, when?: 'before' | 'after'): void;
}

/** The fake region carries CloudFront's origin-facing list, as every real one does. */
export const FAKE_CLOUDFRONT_PREFIX_LIST_ID = 'pl-0fa4e0cf';

export function createFakeTenantEc2(): FakeTenantEc2 {
  const prefixLists = new Map([
    ['com.amazonaws.global.cloudfront.origin-facing', FAKE_CLOUDFRONT_PREFIX_LIST_ID],
  ]);
  const calls: string[] = [];
  const counter = faultCounter('ec2');
  return {
    prefixLists,
    calls,
    failAt: (operation, n, when) => counter.failAt(operation, n, when),
    managedPrefixListId: async (name) => {
      calls.push(`managedPrefixListId:${name}`);
      const lost = counter.enter('managedPrefixListId');
      const answer = prefixLists.get(name) ?? null;
      if (lost) throw counter.injected();
      return answer;
    },
  };
}

// ── ECR: a tag's current digest (MOTIR-12784) ──────────────────────────────

/** The digest the fake registry gives `repository:tag` at its `push`th push —
 *  deterministic, so two fakes of one account agree. Push 0 is the image every
 *  tag holds before a test pushes it. */
export function fakeImageDigest(repositoryName: string, tag: string, push = 0): string {
  const seed = push === 0 ? `${repositoryName}:${tag}` : `${repositoryName}:${tag}:${push}`;
  return `sha256:${createHash('sha256').update(seed).digest('hex')}`;
}

export interface FakeTenantEcr extends TenantEcr {
  readonly calls: string[];
  /** Push an image to the tag, replacing the one it named: `digest`, else the
   *  tag's next {@link fakeImageDigest}. Answers the digest the tag now names. */
  push(repositoryName: string, tag: string, digest?: string): string;
  /** Untag the image, so the tag names nothing. */
  removeImage(repositoryName: string, tag: string): void;
  failAt(operation: keyof TenantEcr, n: number, when?: 'before' | 'after'): void;
}

/** The tenant registry's images. A tag no test has pushed or removed reads as
 *  pushed once — the image a repository's CI put there before the deploy — so a
 *  deploy by tag resolves as it does in a real account. */
export function createFakeTenantEcr(): FakeTenantEcr {
  const tags = new Map<string, string | null>();
  const pushes = new Map<string, number>();
  const calls: string[] = [];
  const counter = faultCounter('ecr');
  const key = (repositoryName: string, tag: string) => `${repositoryName}:${tag}`;
  return {
    calls,
    failAt: (operation, n, when) => counter.failAt(operation, n, when),
    push(repositoryName, tag, digest) {
      const k = key(repositoryName, tag);
      const count = (pushes.get(k) ?? 0) + 1;
      pushes.set(k, count);
      const pushed = digest ?? fakeImageDigest(repositoryName, tag, count);
      tags.set(k, pushed);
      return pushed;
    },
    removeImage(repositoryName, tag) {
      tags.set(key(repositoryName, tag), null);
    },
    imageDigest: async (repositoryName, tag) => {
      calls.push(`imageDigest:${repositoryName}:${tag}`);
      const lost = counter.enter('imageDigest');
      const k = key(repositoryName, tag);
      const answer = tags.has(k) ? tags.get(k)! : fakeImageDigest(repositoryName, tag);
      if (lost) throw counter.injected();
      return answer;
    },
  };
}

// ── The request path (MOTIR-12128) ──────────────────────────────────────────

/** What a request to a fake account's address reached: the app that answered,
 *  and the headers it was handed; 403 is the front door's or the listener's
 *  refusal, 404 an address the account does not serve. */
export interface FakeEdgeAnswer {
  readonly status: 200 | 403 | 404;
  readonly appRef: string | null;
  readonly forwardedHeaders: Readonly<Record<string, string>>;
}

export interface FakeTenantEdge {
  /** Send a request to `url` with the viewer's `headers` — a function front
   *  door, the network's shared distribution, or an open release's own. */
  request(url: string, headers?: Readonly<Record<string, string>>): FakeEdgeAnswer;
}

const ORIGIN_SECRET = 'x-motir-origin-secret';
const APP_HEADER = 'x-motir-app';
const withoutSlash = (url: string) => url.replace(/\/+$/, '');

/**
 * The request path of a fake account, as the release stacks build it: a
 * function's front door admits the stack's `OriginSecret`, or anyone when the
 * stack is `open`, and strips the header; the network's distribution and an
 * open release's own forward every header but Host to the load balancer, the
 * open one setting `X-Motir-App` over any viewer's; the listener forwards to the
 * lowest-priority rule that matches — a release's secret rule, or its open
 * rule — and answers 403 when none does.
 */
export function createFakeTenantEdge(cloudformation: FakeTenantCloudFormation): FakeTenantEdge {
  const answer = (
    status: FakeEdgeAnswer['status'],
    appRef: string | null = null,
    forwardedHeaders: Record<string, string> = {},
  ): FakeEdgeAnswer => ({ status, appRef, forwardedHeaders });

  function releases() {
    return [...cloudformation.stacks.entries()]
      .filter(([name]) => name.startsWith('motir-release-'))
      .map(([, record]) => record);
  }

  function loadBalancer(headers: Record<string, string>): FakeEdgeAnswer {
    const rules = releases()
      .filter((record) => isContainerRelease('motir-release-', record.parameters))
      .flatMap((record) => {
        const p = record.parameters;
        const secret = p['OriginSecret'] ?? '';
        const own = {
          priority: Number(p['ListenerRulePriority']),
          app: p['AppRef']!,
          matches: secret !== '' && headers[ORIGIN_SECRET] === secret,
        };
        if (p['OriginAccess'] !== 'open') return [own];
        const open = {
          priority: Number(p['OpenListenerRulePriority']),
          app: p['AppRef']!,
          matches: headers[APP_HEADER] === p['AppRef'],
        };
        return [own, open];
      })
      .sort((a, b) => a.priority - b.priority);
    const hit = rules.find((rule) => rule.matches);
    return hit ? answer(200, hit.app, headers) : answer(403);
  }

  return {
    request(url, viewer = {}) {
      const headers = Object.fromEntries(
        Object.entries(viewer).map(([name, value]) => [name.toLowerCase(), value]),
      );
      const { host: _host, ...forwarded } = headers;
      const target = withoutSlash(url);
      for (const record of releases()) {
        const p = record.parameters;
        const frontDoor = record.outputs['FrontDoorUrl'];
        if (frontDoor && withoutSlash(frontDoor) === target) {
          const secret = p['OriginSecret'] ?? '';
          const admitted =
            p['OriginAccess'] === 'open' || (secret !== '' && headers[ORIGIN_SECRET] === secret);
          if (!admitted) return answer(403);
          const { [ORIGIN_SECRET]: _secret, ...rest } = headers;
          return answer(200, p['AppRef']!, rest);
        }
        const open = record.outputs['OpenUpstreamUrl'];
        if (open && withoutSlash(open) === target) {
          return loadBalancer({ ...forwarded, [APP_HEADER]: p['AppRef']! });
        }
      }
      const shared = cloudformation.stacks.get('motir-network')?.outputs['FrontDoorDomainName'];
      if (shared && `https://${shared}` === target) return loadBalancer(forwarded);
      return answer(404);
    },
  };
}

// ── IAM, by the session that calls it (MOTIR-12130) ─────────────────────────
//
// One account's roles and customer-managed policies, held once, and a SESSION
// per role: the handover reads and writes IAM as `motir-tenant-deploy` or as the
// member access role, and the fake refuses each call the way AWS would —
//
//   - a session is assumed on its first call, and only when the role's trust
//     names the management account (`TenantRoleUnavailableError` otherwise);
//     like an STS session it then outlives a change to that trust;
//   - a call on a session whose role is gone, or holds no policy, is
//     `AccessDenied` — what makes an out-of-order strip fail a test;
//   - the deploy role may act only on the roles its policy names (`motir-*`,
//     `mh-*-push`), never on itself, and on no managed policy, instance profile
//     or account-wide list.

/** The fake's management account. */
export const FAKE_MANAGEMENT_ACCOUNT_ID = '111122223333';
/** The managed policy AWS attaches to the member access role it creates. */
export const FAKE_ADMINISTRATOR_ACCESS_ARN = 'arn:aws:iam::aws:policy/AdministratorAccess';

export interface FakeIamRole {
  path: string;
  trust: TenantPolicyDocument;
  inline: Map<string, TenantPolicyDocument>;
  attached: Set<string>;
  description: string;
  maxSessionSeconds: number;
  tags: Record<string, string>;
  instanceProfiles: Set<string>;
}

export interface FakeIamPolicy {
  name: string;
  path: string;
  /** Versions besides the default one. */
  extraVersions: number;
}

export type FakeIamOperation = keyof TenantIam;

export interface FakeTenantIamAccount {
  readonly accountId: string;
  readonly managementAccountId: string;
  readonly roles: Map<string, FakeIamRole>;
  /** By ARN. */
  readonly policies: Map<string, FakeIamPolicy>;
  readonly instanceProfiles: Set<string>;
  /** Every call, in order: `<session role>:<operation>:<target>`. */
  readonly calls: string[];
  /** The calls that changed something, in the same form. */
  readonly writes: string[];
  /** A session as `role`. */
  session(role: string): TenantIam;
  /** The `n`th call of `operation` (counted from now, on any session) throws
   *  `code` — `before` it acts, or `after`. */
  failAt(operation: FakeIamOperation, n: number, when?: 'before' | 'after', code?: string): void;
  /** Put a role in the account, as another actor would. */
  putRole(name: string, role: Partial<FakeIamRole> & { trust: TenantPolicyDocument }): FakeIamRole;
  /** Put a customer-managed policy in the account; answers its ARN. */
  putPolicy(name: string, path: string, extraVersions?: number): string;
}

/** A trust document whose one statement lets `principal` assume the role. */
export function fakeAwsTrust(principal: string): TenantPolicyDocument {
  return {
    Version: '2012-10-17',
    Statement: [{ Effect: 'Allow', Principal: { AWS: principal }, Action: 'sts:AssumeRole' }],
  };
}

const DEPLOY_ROLE = 'motir-tenant-deploy';
const DEPLOY_SCOPE = /^(motir-.+|mh-.+-push)$/;

export function createFakeTenantIamAccount(
  options: { accountId?: string; managementAccountId?: string } = {},
): FakeTenantIamAccount {
  const accountId = options.accountId ?? '210987654321';
  const managementAccountId = options.managementAccountId ?? FAKE_MANAGEMENT_ACCOUNT_ID;
  const roles = new Map<string, FakeIamRole>();
  const policies = new Map<string, FakeIamPolicy>();
  const instanceProfiles = new Set<string>();
  const calls: string[] = [];
  const writes: string[] = [];
  const faults: Array<{ operation: string; at: number; when: 'before' | 'after'; code: string }> =
    [];
  const counts = new Map<string, number>();

  const denied = () => new AwsTenantApiError('iam', 'AccessDenied', 403);
  const noSuch = () => new AwsTenantApiError('iam', 'NoSuchEntity', 404);
  const roleArn = (name: string, path = '/') => `arn:aws:iam::${accountId}:role${path}${name}`;

  /** Does the trust let the management account (its root or any of its roles)
   *  assume the role? */
  function trustsManagement(trust: TenantPolicyDocument): boolean {
    return trust.Statement.some(
      (st) =>
        st['Effect'] === 'Allow' &&
        JSON.stringify(st['Principal'] ?? '').includes(`:${managementAccountId}:`),
    );
  }

  function putRole(
    name: string,
    role: Partial<FakeIamRole> & { trust: TenantPolicyDocument },
  ): FakeIamRole {
    const record: FakeIamRole = {
      path: role.path ?? '/',
      trust: role.trust,
      inline: role.inline ?? new Map(),
      attached: role.attached ?? new Set(),
      description: role.description ?? '',
      maxSessionSeconds: role.maxSessionSeconds ?? 3600,
      tags: role.tags ?? {},
      instanceProfiles: role.instanceProfiles ?? new Set(),
    };
    for (const profile of record.instanceProfiles) instanceProfiles.add(profile);
    roles.set(name, record);
    return record;
  }

  function putPolicy(name: string, path: string, extraVersions = 0): string {
    const arn = `arn:aws:iam::${accountId}:policy${path}${name}`;
    policies.set(arn, { name, path, extraVersions });
    return arn;
  }

  function snapshot(name: string, role: FakeIamRole): TenantIamRole {
    return {
      name,
      arn: roleArn(name, role.path),
      path: role.path,
      trust: structuredClone(role.trust) as TenantPolicyDocument,
    };
  }

  function session(principal: string): TenantIam {
    let assumed = false;

    /** Assume on the first call; refuse a call the principal may not make;
     *  count it for the faults. Answers the code of an `after` fault that is
     *  due, or null. */
    function enter(operation: FakeIamOperation, target: string, scoped = true): string | null {
      calls.push(`${principal}:${operation}:${target}`);
      const self = roles.get(principal);
      if (!assumed) {
        if (!self || !trustsManagement(self.trust)) {
          throw new TenantRoleUnavailableError(accountId, 'AccessDenied', principal);
        }
        assumed = true;
      }
      if (!self || self.inline.size + self.attached.size === 0) throw denied();
      if (principal === DEPLOY_ROLE) {
        if (!scoped) throw denied();
        if (target === DEPLOY_ROLE || !DEPLOY_SCOPE.test(target)) throw denied();
      }
      const count = (counts.get(operation) ?? 0) + 1;
      counts.set(operation, count);
      const index = faults.findIndex((f) => f.operation === operation && f.at === count);
      if (index < 0) return null;
      const [fault] = faults.splice(index, 1);
      if (fault!.when === 'before') throw new AwsTenantApiError('iam', fault!.code, null);
      return fault!.code;
    }
    const lostAnswer = (lost: string | null) => {
      if (lost) throw new AwsTenantApiError('iam', lost, null);
    };
    const write = (operation: string, target: string) =>
      writes.push(`${principal}:${operation}:${target}`);

    return {
      async getRole(name) {
        const lost = enter('getRole', name);
        const role = roles.get(name);
        lostAnswer(lost);
        return role ? snapshot(name, role) : null;
      },

      async createRole(input) {
        const lost = enter('createRole', input.name);
        if (roles.has(input.name)) throw new AwsTenantApiError('iam', 'EntityAlreadyExists', 409);
        putRole(input.name, {
          path: input.path ?? '/',
          trust: structuredClone(input.trust) as TenantPolicyDocument,
          description: input.description,
          maxSessionSeconds: input.maxSessionSeconds,
          tags: { ...input.tags },
        });
        write('createRole', input.name);
        lostAnswer(lost);
      },

      async updateAssumeRolePolicy(name, trust) {
        const lost = enter('updateAssumeRolePolicy', name);
        const role = roles.get(name);
        if (!role) throw noSuch();
        role.trust = structuredClone(trust) as TenantPolicyDocument;
        write('updateAssumeRolePolicy', name);
        lostAnswer(lost);
      },

      async getRolePolicy(name, policyName) {
        const lost = enter('getRolePolicy', name);
        const document = roles.get(name)?.inline.get(policyName);
        lostAnswer(lost);
        return document ? (structuredClone(document) as TenantPolicyDocument) : null;
      },

      async putRolePolicy(name, policyName, document) {
        const lost = enter('putRolePolicy', name);
        const role = roles.get(name);
        if (!role) throw noSuch();
        role.inline.set(policyName, structuredClone(document) as TenantPolicyDocument);
        write('putRolePolicy', `${name}/${policyName}`);
        lostAnswer(lost);
      },

      async deleteRolePolicy(name, policyName) {
        const lost = enter('deleteRolePolicy', name);
        if (roles.get(name)?.inline.delete(policyName)) {
          write('deleteRolePolicy', `${name}/${policyName}`);
        }
        lostAnswer(lost);
      },

      async listRolePolicies(name) {
        const lost = enter('listRolePolicies', name);
        const role = roles.get(name);
        if (!role) throw noSuch();
        lostAnswer(lost);
        return [...role.inline.keys()];
      },

      async listAttachedRolePolicies(name) {
        const lost = enter('listAttachedRolePolicies', name);
        const role = roles.get(name);
        if (!role) throw noSuch();
        lostAnswer(lost);
        return [...role.attached].map((arn) => ({
          name: arn.slice(arn.lastIndexOf('/') + 1),
          arn,
        }));
      },

      async detachRolePolicy(name, policyArn) {
        const lost = enter('detachRolePolicy', name, false);
        if (roles.get(name)?.attached.delete(policyArn)) {
          write('detachRolePolicy', `${name}/${policyArn}`);
        }
        lostAnswer(lost);
      },

      async listInstanceProfilesForRole(name) {
        const lost = enter('listInstanceProfilesForRole', name, false);
        const role = roles.get(name);
        if (!role) throw noSuch();
        lostAnswer(lost);
        return [...role.instanceProfiles];
      },

      async removeRoleFromInstanceProfile(profile, name) {
        const lost = enter('removeRoleFromInstanceProfile', name, false);
        if (roles.get(name)?.instanceProfiles.delete(profile)) {
          write('removeRoleFromInstanceProfile', `${profile}/${name}`);
        }
        lostAnswer(lost);
      },

      async deleteInstanceProfile(profile) {
        const lost = enter('deleteInstanceProfile', profile, false);
        if ([...roles.values()].some((r) => r.instanceProfiles.has(profile))) {
          throw new AwsTenantApiError('iam', 'DeleteConflict', 409);
        }
        if (instanceProfiles.delete(profile)) write('deleteInstanceProfile', profile);
        lostAnswer(lost);
      },

      async deleteRole(name) {
        const lost = enter('deleteRole', name);
        const role = roles.get(name);
        if (role) {
          if (role.inline.size + role.attached.size + role.instanceProfiles.size > 0) {
            throw new AwsTenantApiError('iam', 'DeleteConflict', 409);
          }
          roles.delete(name);
          write('deleteRole', name);
        }
        lostAnswer(lost);
      },

      async listRoles() {
        const lost = enter('listRoles', '*', false);
        const answer = [...roles.entries()]
          .map(([name, role]) => snapshot(name, role))
          .sort((a, b) => a.name.localeCompare(b.name));
        lostAnswer(lost);
        return answer;
      },

      async listPolicies(pathPrefix) {
        const lost = enter('listPolicies', pathPrefix, false);
        const answer = [...policies.entries()]
          .filter(([, p]) => p.path.startsWith(pathPrefix))
          .map(([arn, p]) => ({ name: p.name, arn }));
        lostAnswer(lost);
        return answer;
      },

      async deletePolicy(policyArn) {
        const lost = enter('deletePolicy', policyArn, false);
        if (policies.has(policyArn)) {
          if ([...roles.values()].some((r) => r.attached.has(policyArn))) {
            throw new AwsTenantApiError('iam', 'DeleteConflict', 409);
          }
          policies.delete(policyArn);
          write('deletePolicy', policyArn);
        }
        lostAnswer(lost);
      },
    };
  }

  return {
    accountId,
    managementAccountId,
    roles,
    policies,
    instanceProfiles,
    calls,
    writes,
    session,
    failAt(operation, n, when = 'before', code = 'InjectedFault') {
      faults.push({ operation, at: (counts.get(operation) ?? 0) + n, when, code });
    },
    putRole,
    putPolicy,
  };
}

/** A tenant account's IAM as Motir leaves it after bring-up: the member access
 *  role Organizations created (AdministratorAccess, trusting the management
 *  account) and `motir-tenant-deploy` with its managed policies, trusting the
 *  management role. */
export function seedFakeTenantIam(account: FakeTenantIamAccount): void {
  account.putRole('OrganizationAccountAccessRole', {
    trust: fakeAwsTrust(`arn:aws:iam::${account.managementAccountId}:root`),
    attached: new Set([FAKE_ADMINISTRATOR_ACCESS_ARN]),
  });
  const deployPolicies = ['compute', 'network', 'data', 'identity'].map((family) =>
    account.putPolicy(`${DEPLOY_ROLE}-${family}`, `/${DEPLOY_ROLE}/`, 1),
  );
  account.putRole(DEPLOY_ROLE, {
    trust: fakeAwsTrust(`arn:aws:iam::${account.managementAccountId}:role/motir-org-admin`),
    attached: new Set(deployPolicies),
  });
}

/** A container release stack: the release template's parameters. */
const isContainerRelease = (name: string, parameters: Readonly<Record<string, string>>) =>
  name.startsWith('motir-release-') && 'TaskCpu' in parameters;

// ── CloudWatch Logs (MOTIR-12104) ───────────────────────────────────────────

/** One event written into a fake log group. */
export interface FakeLogEvent extends CloudWatchLogEvent {
  readonly logStreamName: string;
}

export interface FakeTenantLogs extends TenantLogs {
  /** Each group's events, in the order written. */
  readonly groups: Map<string, FakeLogEvent[]>;
  /** Every query, in order, with its group. */
  readonly queries: Array<CloudWatchFilterInput & { group: string }>;
  /** The most events one page answers (CloudWatch's is 10,000). */
  pageSize: number;
  /** Write a line into the group, creating it. */
  write(group: string, at: Date | number, message: string, stream?: string): void;
  failAt(operation: 'filterLogEvents', n: number, when?: 'before' | 'after'): void;
  /** The next call answers this AWS error code (e.g. `AccessDeniedException`). */
  refuseNext(awsCode: string, status: number): void;
}

/**
 * Whether CloudWatch's filter pattern keeps the line, for the patterns the
 * adapter sends: a `%regex%`, a set of `?term` alternatives, or one term —
 * terms matched case-sensitively, as CloudWatch matches them.
 */
export function fakeFilterPatternMatches(pattern: string, message: string): boolean {
  if (pattern.length > 1 && pattern.startsWith('%') && pattern.endsWith('%')) {
    return new RegExp(pattern.slice(1, -1)).test(message);
  }
  const unquote = (term: string) => term.replace(/^"(.*)"$/, '$1');
  const alternatives = [...pattern.matchAll(/\?("[^"]*"|\S+)/g)].map((m) => unquote(m[1]!));
  if (alternatives.length > 0) return alternatives.some((term) => message.includes(term));
  return message.includes(unquote(pattern));
}

export function createFakeTenantLogs(): FakeTenantLogs {
  const groups = new Map<string, FakeLogEvent[]>();
  const queries: FakeTenantLogs['queries'] = [];
  const counter = faultCounter('logs');
  let refusal: { awsCode: string; status: number } | null = null;
  let serial = 0;
  const fake: FakeTenantLogs = {
    groups,
    queries,
    pageSize: 10_000,
    write(group, at, message, stream = 'app/app/t0001') {
      serial += 1;
      const list = groups.get(group) ?? [];
      list.push({
        eventId: `e${String(serial).padStart(6, '0')}`,
        timestamp: typeof at === 'number' ? at : at.getTime(),
        message,
        logStreamName: stream,
      });
      groups.set(group, list);
    },
    failAt: (operation, n, when) => counter.failAt(operation, n, when),
    refuseNext(awsCode, status) {
      refusal = { awsCode, status };
    },
    async filterLogEvents(group, input) {
      queries.push({ group, ...input });
      if (refusal) {
        const { awsCode, status } = refusal;
        refusal = null;
        throw new AwsTenantApiError('logs', awsCode, status);
      }
      const lost = counter.enter('filterLogEvents');
      const all = groups.get(group);
      if (!all) return null;
      const matching = all
        .filter((e) => e.timestamp >= input.startMs && e.timestamp <= input.endMs)
        .filter(
          (e) => !input.filterPattern || fakeFilterPatternMatches(input.filterPattern, e.message),
        )
        .sort((a, b) => a.timestamp - b.timestamp);
      const offset = input.nextToken ? Number(input.nextToken) : 0;
      const page = matching.slice(offset, offset + fake.pageSize);
      const next = offset + page.length;
      if (lost) throw counter.injected();
      return {
        events: page.map(({ eventId, timestamp, message }) => ({ eventId, timestamp, message })),
        nextToken: next < matching.length ? String(next) : null,
      };
    },
  };
  return fake;
}

/** A function release stack: the release template's parameters. */
const isFunctionRelease = (name: string, parameters: Readonly<Record<string, string>>) =>
  name.startsWith('motir-release-') && 'InvokePrincipalArn' in parameters;

/** A tenant account's clients, all fakes. A release stack's outputs come from
 *  the fake Lambda or ECS, which it creates, publishes and deletes. */
export function createFakeTenantClients(
  options: FakeTenantCloudFormationOptions & { accountId?: string; region?: string } = {},
): TenantClients & {
  readonly cloudformation: FakeTenantCloudFormation;
  readonly rdsData: FakeTenantRdsData;
  readonly secretsManager: FakeTenantSecretsManager;
  readonly lambda: FakeTenantLambda;
  readonly cloudwatch: FakeTenantCloudWatch;
  readonly ecs: FakeTenantEcs;
  readonly elb: FakeTenantElb;
  readonly ssm: FakeTenantSsm;
  readonly ec2: FakeTenantEc2;
  readonly ecr: FakeTenantEcr;
  readonly edge: FakeTenantEdge;
  /** The account's IAM; `iam` is its `motir-tenant-deploy` session. */
  readonly iamAccount: FakeTenantIamAccount;
  readonly logs: FakeTenantLogs;
} {
  const accountId = options.accountId ?? '210987654321';
  const region = options.region ?? 'us-east-1';
  const now = options.now ?? (() => new Date());
  const lambda = createFakeTenantLambda(accountId, region);
  const ecs = createFakeTenantEcs(accountId, region, now);
  const elb = createFakeTenantElb(ecs);
  const templates = fakeTenantStackOutputs(accountId, region);
  const iamAccount = createFakeTenantIamAccount({ accountId });
  seedFakeTenantIam(iamAccount);
  const cloudformation = createFakeTenantCloudFormation({
    outputs:
      options.outputs ??
      ((name, parameters, generation, templateBody) => {
        if (isFunctionRelease(name, parameters)) {
          return lambda.applyReleaseStack(parameters, generation, templateBody);
        }
        if (isContainerRelease(name, parameters)) {
          const app = parameters['AppRef']!;
          elb.rules.set(app, Number(parameters['ListenerRulePriority']));
          const outputs = ecs.applyReleaseStack(parameters, generation);
          if (parameters['OriginAccess'] !== 'open') {
            elb.openRules.delete(app);
            return outputs;
          }
          // The open rule and the release's own distribution (MOTIR-12128).
          elb.openRules.set(app, Number(parameters['OpenListenerRulePriority']));
          const id = createHash('sha256').update(`${app}:${generation}:open`).digest('hex');
          return { ...outputs, OpenUpstreamUrl: `https://d${id.slice(0, 13)}.cloudfront.net` };
        }
        return templates(name, parameters, generation);
      }),
    onDeleted: (name) => {
      options.onDeleted?.(name);
      if (!name.startsWith('motir-release-')) return;
      const appRef = name.slice('motir-release-'.length);
      lambda.removeFunction(appRef);
      if (ecs.services.has(appRef)) ecs.removeService(appRef);
      elb.rules.delete(appRef);
      elb.openRules.delete(appRef);
    },
    now,
  });
  return {
    accountId,
    region,
    cloudformation,
    rdsData: createFakeTenantRdsData(),
    secretsManager: createFakeTenantSecretsManager(),
    lambda,
    cloudwatch: createFakeTenantCloudWatch(),
    ecs,
    elb,
    ssm: createFakeTenantSsm(),
    ec2: createFakeTenantEc2(),
    ecr: createFakeTenantEcr(),
    edge: createFakeTenantEdge(cloudformation),
    iam: iamAccount.session(DEPLOY_ROLE),
    iamAccount,
    logs: createFakeTenantLogs(),
  };
}
