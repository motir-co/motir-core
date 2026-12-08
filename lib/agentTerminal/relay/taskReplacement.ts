import { DescribeServicesCommand, DescribeTasksCommand, ECSClient } from '@aws-sdk/client-ecs';

// HAS A DEPLOYMENT REPLACED THIS RELAY TASK? (MOTIR-12649)
//
// The relay holds its task's ECS scale-in protection while a terminal session
// is open (`taskProtection.ts`). ECS honours that protection in a DEPLOYMENT as
// well as in a scale-in: a rolling update starts the new tasks but does not stop
// a protected old one until its protection is cleared or expires, and the
// deployment (and the CloudFormation update that made it, which gives up after
// three hours) waits on it. A terminal can stay open all day, so a relay that
// kept renewing would hold every deploy of it for as long.
//
// So the relay asks, before each protection it sets and once a minute while it
// holds one, whether its task still belongs to the service's PRIMARY
// deployment. ECS starts every task of a service deployment with `startedBy` set
// to that deployment's id (`ecs-svc/…`), and a new deployment becomes PRIMARY the
// moment the service is updated. A task whose deployment is no longer PRIMARY is
// being replaced: the relay lets its protection go for good and keeps serving
// until ECS stops it, exactly as it did before protection existed (its sessions
// close 1012 and the browser reconnects to a new task, where the shell is
// still running).
//
// THE READS, and the only ones: the task metadata endpoint's `/task` (the
// cluster and this task's ARN), `ecs:DescribeTasks` on this one task (its
// `startedBy` and its service, from `group` = `service:<name>`) and
// `ecs:DescribeServices` on that one service. motir-infra grants the two actions
// on the relay's own cluster. The identity is read once and kept; only the
// service is read again on each ask.
//
// A TASK NO SERVICE STARTED (a one-off run, a local container) is never
// replaced: it has no deployment to compare. Any failed read throws, and the
// caller treats it as a failed protection call — it sets no protection it could
// not confirm, so a broken read can only let the protection lapse, never hold a
// deploy.

/** One task as `DescribeTasks` answers it, as far as the probe reads it. */
export interface DescribedTask {
  readonly startedBy?: string;
  readonly group?: string;
}

/** One deployment as `DescribeServices` answers it, as far as the probe reads it. */
export interface DescribedDeployment {
  readonly id?: string;
  readonly status?: string;
}

export interface TaskReplacementDeps {
  /** `ECS_CONTAINER_METADATA_URI_V4`. */
  metadataUri: string;
  fetch: typeof globalThis.fetch;
  /** Describe one task; null when ECS does not know it. */
  describeTask(input: {
    region: string;
    cluster: string;
    task: string;
  }): Promise<DescribedTask | null>;
  /** The deployments of one service; null when ECS does not know it. */
  describeDeployments(input: {
    region: string;
    cluster: string;
    service: string;
  }): Promise<readonly DescribedDeployment[] | null>;
  /** How long the metadata read may take. */
  callTimeoutMs?: number;
}

/** Answers true once the service's PRIMARY deployment is not the one that started this task. */
export type TaskReplacementProbe = () => Promise<boolean>;

/** What the probe keeps about its own task after the first read. */
interface OwnTask {
  region: string;
  cluster: string;
  /** null for a task no service deployment started: never replaced. */
  service: string | null;
  deployment: string | null;
}

/** The read failed in a way worth a code; never carries an ARN or a name. */
export class TaskReplacementReadFailed extends Error {
  readonly code: string;
  constructor(code: string) {
    super('task replacement read failed');
    this.name = 'TaskReplacementReadFailed';
    this.code = code;
  }
}

const TASK_ARN = /^arn:[^:]+:ecs:([^:]+):[^:]*:task\//;
const SERVICE_GROUP = 'service:';
const DEPLOYMENT_STARTER = 'ecs-svc/';

export function createTaskReplacementProbe(deps: TaskReplacementDeps): TaskReplacementProbe {
  let own: OwnTask | null = null;

  async function readOwnTask(): Promise<OwnTask> {
    const res = await deps.fetch(`${deps.metadataUri.replace(/\/+$/, '')}/task`, {
      signal: AbortSignal.timeout(deps.callTimeoutMs ?? 10_000),
    });
    if (!res.ok) throw new TaskReplacementReadFailed(`METADATA_HTTP_${res.status}`);
    const meta = (await res.json().catch(() => ({}))) as { Cluster?: unknown; TaskARN?: unknown };
    const taskArn = typeof meta.TaskARN === 'string' ? meta.TaskARN : '';
    const region = TASK_ARN.exec(taskArn)?.[1];
    if (!region || typeof meta.Cluster !== 'string' || !meta.Cluster) {
      throw new TaskReplacementReadFailed('METADATA_UNREADABLE');
    }
    const task = await deps.describeTask({ region, cluster: meta.Cluster, task: taskArn });
    if (!task) throw new TaskReplacementReadFailed('TASK_NOT_FOUND');
    const fromService =
      task.group?.startsWith(SERVICE_GROUP) && task.startedBy?.startsWith(DEPLOYMENT_STARTER);
    return {
      region,
      cluster: meta.Cluster,
      service: fromService ? task.group!.slice(SERVICE_GROUP.length) : null,
      deployment: fromService ? task.startedBy! : null,
    };
  }

  return async () => {
    own ??= await readOwnTask();
    if (!own.service) return false;
    const deployments = await deps.describeDeployments({
      region: own.region,
      cluster: own.cluster,
      service: own.service,
    });
    if (!deployments) throw new TaskReplacementReadFailed('SERVICE_NOT_FOUND');
    const primary = deployments.find((d) => d.status === 'PRIMARY')?.id;
    if (!primary) throw new TaskReplacementReadFailed('NO_PRIMARY_DEPLOYMENT');
    return primary !== own.deployment;
  };
}

/**
 * The probe over the AWS SDK: one client per region (the task's own, read from
 * its ARN, so it needs no `AWS_REGION`), credentials from the default chain —
 * on ECS, the relay's task role.
 */
export function ecsTaskReplacementProbe(
  metadataUri: string,
  fetch: typeof globalThis.fetch,
): TaskReplacementProbe {
  const clients = new Map<string, ECSClient>();
  const client = (region: string) => {
    let c = clients.get(region);
    if (!c) clients.set(region, (c = new ECSClient({ region })));
    return c;
  };
  return createTaskReplacementProbe({
    metadataUri,
    fetch,
    async describeTask({ region, cluster, task }) {
      const out = await client(region).send(new DescribeTasksCommand({ cluster, tasks: [task] }));
      return out.tasks?.[0] ?? null;
    },
    async describeDeployments({ region, cluster, service }) {
      const out = await client(region).send(
        new DescribeServicesCommand({ cluster, services: [service] }),
      );
      return out.services?.[0]?.deployments ?? null;
    },
  });
}
