import type {
  ContainerDefinition,
  KeyValuePair,
  Service,
  Task,
  TaskDefinition,
} from '@aws-sdk/client-ecs';
import type {
  DeployAws,
  ParameterRead,
  StackRead,
  RegisterTaskDefinitionInput,
  SecretRead,
  WarmHostPullInvocation,
  WarmHostPullTarget,
} from '@/scripts/aws-deploy/ports';
import { ACTION_OF } from '@/scripts/aws-deploy/ports';

// MOTIR-9927 — a recording DeployAws: every call lands in `calls` (method name
// first), the clock only moves through `sleep`, and the migrate task and each
// service's rollout follow scripts a test sets.

export const ACCOUNT = '111122223333';
export const REGISTRY = `${ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com`;
export const CORE_REPO = `${REGISTRY}/motir-prod/motir-core`;
export const OTHER_REPO = `${REGISTRY}/motir-prod/motir-ai`;
export const DIGEST = `sha256:${'a'.repeat(64)}`;
export const OLD_DIGEST = `sha256:${'0'.repeat(64)}`;
/** The release commit: CI pushes the image index at DIGEST under this tag. */
export const COMMIT = 'c'.repeat(40);
/** The index's untagged linux/amd64 child, which the docker loader's `digest` names (MOTIR-11274). */
export const CHILD_DIGEST = `sha256:${'e'.repeat(64)}`;
export const PREFIX = 'motir-prod';
export const CLUSTER = 'motir-prod-core';
export const SECRET_ARN = `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:motir-prod/core/database-owner-AbCdEf`;
export const DATABASE_URL = 'postgresql://owner:hunter2@db.internal:5432/motir_core';

export const TARGET = {
  cluster: CLUSTER,
  subnets: ['subnet-1', 'subnet-2'],
  securityGroups: ['sg-1'],
  migrateFamily: 'motir-prod-core-migrate',
  migrateContainer: 'migrate',
  region: 'us-east-1',
};

/** `registeredBy` on a revision a motir-infra stack update registered. */
export const CLOUDFORMATION = `arn:aws:sts::${ACCOUNT}:assumed-role/cdk-hnb659fds-cfn-exec-role-${ACCOUNT}-us-east-1/AWSCloudFormation`;
/** `registeredBy` on a revision the core deploy registered. */
export const DEPLOY_ROLE = `arn:aws:sts::${ACCOUNT}:assumed-role/motir-core-deploy/GitHubActions`;
/** `registeredBy` on a revision a person registered by hand. */
export const OPERATOR = `arn:aws:sts::${ACCOUNT}:assumed-role/AWSReservedSSO_Admin/operator`;

const tdArn = (family: string, revision: number) =>
  `arn:aws:ecs:us-east-1:${ACCOUNT}:task-definition/${family}:${String(revision)}`;

/** A realistic DescribeTaskDefinition result: read-only fields, secrets, logging. */
export function taskDefinition(
  family: string,
  revision: number,
  containers: ContainerDefinition[],
): TaskDefinition {
  return {
    taskDefinitionArn: tdArn(family, revision),
    family,
    revision,
    status: 'ACTIVE',
    taskRoleArn: `arn:aws:iam::${ACCOUNT}:role/${family}-task`,
    executionRoleArn: `arn:aws:iam::${ACCOUNT}:role/${family}-exec`,
    networkMode: 'awsvpc',
    requiresCompatibilities: ['FARGATE'],
    compatibilities: ['EC2', 'FARGATE'],
    requiresAttributes: [{ name: 'com.amazonaws.ecs.capability.logging-driver.awslogs' }],
    cpu: '512',
    memory: '1024',
    registeredAt: new Date('2026-10-27T10:00:00Z'),
    // motir-infra's CloudFormation registers the services' revisions (MOTIR-11235).
    registeredBy: CLOUDFORMATION,
    containerDefinitions: containers,
  };
}

export function container(name: string, image: string): ContainerDefinition {
  return {
    name,
    image,
    essential: true,
    secrets: [{ name: 'MOTIR_DB_PASSWORD', valueFrom: `${SECRET_ARN}:password::` }],
    logConfiguration: {
      logDriver: 'awslogs',
      options: {
        'awslogs-group': `/motir-prod/core/${name}`,
        'awslogs-stream-prefix': name,
        'awslogs-region': 'us-east-1',
      },
    },
  };
}

export type MigrateScript = (poll: number) => Task | undefined;
export type RolloutScript = (
  poll: number,
  rolledTo: string,
  previous: string,
) => { primary: string; state: string };

export const migrateExits =
  (exitCode: number, afterPolls = 1): MigrateScript =>
  (poll) =>
    poll < afterPolls
      ? { lastStatus: 'RUNNING' }
      : { lastStatus: 'STOPPED', containers: [{ name: 'migrate', exitCode }] };

export const completesAfter =
  (polls: number): RolloutScript =>
  (poll, rolledTo) => ({ primary: rolledTo, state: poll < polls ? 'IN_PROGRESS' : 'COMPLETED' });

export class FakeDeployAws implements DeployAws {
  readonly calls: string[][] = [];
  readonly registered: RegisterTaskDefinitionInput[] = [];
  readonly params = new Map<string, string>();
  /** `<repository>|<digest>` → the image's ECR tags. */
  readonly images = new Map<string, string[]>([
    [`motir-prod/motir-core|${DIGEST}`, [COMMIT]],
    [`motir-prod/motir-core|${CHILD_DIGEST}`, []],
  ]);
  readonly logLines: string[] = [];
  migrate: MigrateScript = migrateExits(0);
  rollouts = new Map<string, RolloutScript>();
  /** name → current task definition ARN */
  readonly services = new Map<string, string>();
  private readonly definitions = new Map<string, TaskDefinition>();
  private readonly rolledTo = new Map<string, string>();
  private readonly polls = new Map<string, number>();
  private clock = 0;
  migratePolls = 0;
  failUpdateOf: string | null = null;
  /** Secrets Manager, by secret id (MOTIR-10883). */
  readonly secrets = new Map<string, string>();
  /** The role holds no grant on the secrets, as before motir-infra adds it. */
  secretsGranted = true;
  /** A secret whose write is refused. */
  failPutSecretOf: string | null = null;
  /** The role holds no grant on the pinned parameter, as before MOTIR-10988. */
  pinParameterGranted = true;
  /** A parameter whose write is refused. */
  failPutParameterOf: string | null = null;
  /** The services stack's status on each read, by read number (MOTIR-11235). */
  stack: (read: number) => StackRead = () => ({ state: 'granted', value: 'UPDATE_COMPLETE' });
  stackReads = 0;
  /** name → the capacity provider its strategy names; absent ones are on Fargate's launch type. */
  readonly capacityProviders = new Map<string, string>();
  /** The warm-host pulls sent (MOTIR-12577), and whether the next send is refused. */
  readonly pulls: { target: WarmHostPullTarget; images: string[] }[] = [];
  failPullSend: Error | null = null;
  /** Each host's run of the pull, by outcome read number; a function that throws fails the read. */
  pullOutcome: (read: number) => WarmHostPullInvocation[] = () => [
    { instanceId: 'i-0aaa', status: 'Success' },
  ];
  pullReads = 0;

  constructor() {
    this.params.set(`/${PREFIX}/core/deploy-target`, JSON.stringify(TARGET));
    this.params.set(`/${PREFIX}/core/image-digest`, OLD_DIGEST);
    this.addDefinition(
      taskDefinition(TARGET.migrateFamily, 3, [container('migrate', `${CORE_REPO}@${OLD_DIGEST}`)]),
    );
  }

  addDefinition(definition: TaskDefinition): string {
    const arn = definition.taskDefinitionArn ?? '';
    this.definitions.set(arn, definition);
    this.definitions.set(`${String(definition.family)}:${String(definition.revision)}`, definition);
    // The family name reads its newest revision, as DescribeTaskDefinition does;
    // a definition with no revision number replaces it outright.
    const latest = this.definitions.get(definition.family ?? '');
    if (definition.revision === undefined || (latest?.revision ?? 0) <= definition.revision) {
      this.definitions.set(definition.family ?? '', definition);
    }
    return arn;
  }

  /** A service running one container from `repository`. */
  addService(name: string, repository: string, rollout: RolloutScript = completesAfter(1)) {
    const arn = this.addDefinition(
      taskDefinition(`motir-prod-core-${name}`, 7, [
        container(name, `${repository}@${OLD_DIGEST}`),
      ]),
    );
    this.services.set(name, arn);
    this.rollouts.set(name, rollout);
    return arn;
  }

  /**
   * Point `name` at a hand-registered breach revision, as a breach card does
   * (MOTIR-10093): the breach command, and the guard set on its container.
   */
  addBreachRevision(name: string) {
    const live = this.definitions.get(this.services.get(name) ?? '');
    const [main] = live?.containerDefinitions ?? [];
    const arn = this.addDefinition(
      taskDefinition(`motir-prod-core-${name}`, 9, [
        {
          ...main,
          command: ['node', 'breach/breach.mjs', 'memory', '--percent', '90'],
          environment: [{ name: 'MOTIR_BREACH_ENABLED', value: 'true' }],
        },
      ]),
    );
    const breach = this.definitions.get(arn);
    if (breach) breach.registeredBy = OPERATOR;
    this.services.set(name, arn);
    return arn;
  }

  /**
   * Register `name`'s next revision the way motir-infra's CloudFormation update
   * does — the same container, with `environment` added — and point the service
   * at it, as its UpdateService does (MOTIR-11235).
   */
  addCdkRevision(name: string, revision: number, environment: KeyValuePair[]) {
    const arn = this.addDefinition(
      taskDefinition(`motir-prod-core-${name}`, revision, [
        { ...container(name, `${CORE_REPO}@${OLD_DIGEST}`), environment },
      ]),
    );
    this.services.set(name, arn);
    return arn;
  }

  /** The AWS action names issued, in order. */
  actions(): string[] {
    return this.calls.map(([method]) => ACTION_OF[method as keyof typeof ACTION_OF] ?? method);
  }

  methods(): string[] {
    return this.calls.map(([method]) => method ?? '');
  }

  private record(method: string, ...args: string[]) {
    this.calls.push([method, ...args]);
  }

  getParameter(name: string) {
    this.record('getParameter', name);
    return Promise.resolve(this.params.get(name));
  }

  putParameter(name: string, value: string) {
    this.record('putParameter', name, value);
    if (this.failPutParameterOf === name) {
      return Promise.reject(new Error(`put ${name} refused`));
    }
    this.params.set(name, value);
    return Promise.resolve();
  }

  readParameter(name: string): Promise<ParameterRead> {
    this.record('readParameter', name);
    if (!this.pinParameterGranted) return Promise.resolve({ state: 'not_granted' });
    return Promise.resolve({ state: 'granted', value: this.params.get(name) });
  }

  imageTags(repositoryName: string, digest: string) {
    this.record('imageTags', repositoryName, digest);
    return Promise.resolve(this.images.get(`${repositoryName}|${digest}`) ?? null);
  }

  describeTaskDefinition(familyOrArn: string) {
    this.record('describeTaskDefinition', familyOrArn);
    const found = this.definitions.get(familyOrArn);
    return found ? Promise.resolve(structuredClone(found)) : Promise.reject(new Error('no such'));
  }

  registerTaskDefinition(input: RegisterTaskDefinitionInput) {
    this.record('registerTaskDefinition', input.family ?? '');
    this.registered.push(structuredClone(input));
    const latest = this.definitions.get(input.family ?? '');
    const revision = (latest?.revision ?? 0) + 1;
    return Promise.resolve(
      this.addDefinition({
        ...input,
        revision,
        status: 'ACTIVE',
        registeredBy: DEPLOY_ROLE,
        taskDefinitionArn: tdArn(input.family ?? '', revision),
      }),
    );
  }

  runTask(input: Parameters<DeployAws['runTask']>[0]) {
    this.record('runTask', JSON.stringify(input));
    return Promise.resolve(`arn:aws:ecs:us-east-1:${ACCOUNT}:task/${CLUSTER}/abc123`);
  }

  describeTask(cluster: string, taskArn: string) {
    this.record('describeTask', cluster, taskArn);
    return Promise.resolve(this.migrate(this.migratePolls++));
  }

  stopTask(cluster: string, taskArn: string, reason: string) {
    this.record('stopTask', cluster, taskArn, reason);
    return Promise.resolve();
  }

  listServices(cluster: string) {
    this.record('listServices', cluster);
    return Promise.resolve(
      [...this.services.keys()].map(
        (n) => `arn:aws:ecs:us-east-1:${ACCOUNT}:service/${cluster}/${n}`,
      ),
    );
  }

  describeServices(cluster: string, services: string[]) {
    this.record('describeServices', cluster, ...services);
    return Promise.resolve(
      services.map((s): Service => {
        const name = s.slice(s.lastIndexOf('/') + 1);
        const current = this.services.get(name) ?? '';
        const provider = this.capacityProviders.get(name);
        const placement: Service = provider
          ? { capacityProviderStrategy: [{ capacityProvider: provider, weight: 1 }] }
          : { launchType: 'FARGATE' };
        const rolledTo = this.rolledTo.get(name);
        if (!rolledTo) return { serviceName: name, taskDefinition: current, ...placement };
        const poll = this.polls.get(name) ?? 0;
        this.polls.set(name, poll + 1);
        const script = this.rollouts.get(name) ?? completesAfter(1);
        const { primary, state } = script(poll, rolledTo, current);
        return {
          serviceName: name,
          taskDefinition: primary,
          deployments: [
            { status: 'PRIMARY', taskDefinition: primary, rolloutState: state as never },
          ],
        };
      }),
    );
  }

  updateService(cluster: string, service: string, taskDefinition: string) {
    this.record('updateService', cluster, service, taskDefinition);
    if (this.failUpdateOf === service)
      return Promise.reject(new Error(`update ${service} refused`));
    if (this.rolledTo.has(service)) {
      // A rollback: the service is back on the revision it is given.
      this.rolledTo.delete(service);
      this.services.set(service, taskDefinition);
    } else {
      this.rolledTo.set(service, taskDefinition);
    }
    return Promise.resolve();
  }

  tailLog(group: string, stream: string, limit: number) {
    this.record('tailLog', group, stream, String(limit));
    return Promise.resolve(this.logLines.slice(-limit));
  }

  getSecretValue(secretId: string): Promise<SecretRead> {
    this.record('getSecretValue', secretId);
    if (!this.secretsGranted) return Promise.resolve({ state: 'not_granted' });
    return Promise.resolve({ state: 'granted', value: this.secrets.get(secretId) });
  }

  putSecretValue(secretId: string, value: string) {
    this.record('putSecretValue', secretId, value);
    if (this.failPutSecretOf === secretId) {
      return Promise.reject(new Error(`put ${secretId} refused`));
    }
    this.secrets.set(secretId, value);
    return Promise.resolve();
  }

  stackStatus(stackName: string): Promise<StackRead> {
    this.record('stackStatus', stackName);
    return Promise.resolve(this.stack(this.stackReads++));
  }

  sendWarmHostPull(target: WarmHostPullTarget, images: string[]) {
    this.record(
      'sendWarmHostPull',
      target.document,
      target.tag,
      target.autoScalingGroup,
      ...images,
    );
    if (this.failPullSend) return Promise.reject(this.failPullSend);
    this.pulls.push({ target, images });
    return Promise.resolve(`command-${String(this.pulls.length)}`);
  }

  warmHostPullOutcome(commandId: string) {
    this.record('warmHostPullOutcome', commandId);
    try {
      return Promise.resolve(this.pullOutcome(this.pullReads++));
    } catch (err) {
      return Promise.reject(err as Error);
    }
  }

  sleep(ms: number) {
    this.clock += ms;
    return Promise.resolve();
  }

  now() {
    return this.clock;
  }
}
