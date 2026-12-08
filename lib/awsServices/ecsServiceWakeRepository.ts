import {
  DescribeServicesCommand,
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  UpdateServiceCommand,
} from '@aws-sdk/client-ecs';

// THE SERVICE WAKE'S AWS LEAF (MOTIR-12657, story MOTIR-12567) — the ONE WRITE in
// this directory. Every other file here reads; this one may also lift a sleeping
// service (desired count 0, story MOTIR-12566) to exactly one task. The rules —
// when to raise, the known-awake window, collapsing concurrent wakes, companions
// — live in `lib/services/serviceWakeService.ts`; this file only speaks to ECS
// and answers in plain objects, so that service is tested with a fake.
//
// ⚠️ EACH METHOD IS ONE SDK CALL (the task read one SDK read SEQUENCE).
// `describeService` sends one DescribeServices for one named service;
// `listRunningTasks` sends one ListTasks and, when it lists any, one
// DescribeTasks (the wake hold's probe for a service core has no origin for,
// MOTIR-12658); `raiseToOne` sends one UpdateService carrying exactly
// the cluster, the service and `desiredCount: 1`. It has NO count parameter, so
// it can never lower a service or lift it above one task, and it sends no other
// field (no task definition, no deployment configuration, no force-deploy).
// Floors, ceilings and scaling policies belong to Application Auto Scaling,
// which nothing in core imports.
//
// ⚠️ NO CREDENTIALS ARE PASSED, as in `ecsServicesReader.ts` beside it: the
// client resolves them and the region through the SDK's default chain — on ECS,
// the task's role. The matching grant (`ecs:UpdateService` on exactly the
// sleeping services, `ecs:DescribeServices`, `ecs:ListTasks` and
// `ecs:DescribeTasks` for the reads) is motir-infra's
// services stack (MOTIR-12655), not this repository's.

/** One ECS service, as the wake reads it. */
export interface EcsServiceWakeRead {
  /** ECS's service status: `ACTIVE`, `DRAINING` or `INACTIVE`. */
  status: string;
  desiredCount: number;
  runningCount: number;
  pendingCount: number;
}

/** One task a service runs, as the wake hold reads it. */
export interface EcsTaskWakeRead {
  /** ECS's last status: `PROVISIONING` · `PENDING` · `RUNNING` · `STOPPED` …, or `UNKNOWN`. */
  lastStatus: string;
  /** `HEALTHY` · `UNHEALTHY` · `UNKNOWN` (no container health check). */
  healthStatus: string;
  /** When the task started running, or null when it has not. */
  startedAt: Date | null;
}

/** The wake's AWS calls. Each throws when ECS does not answer. */
export interface EcsServiceWakeRepository {
  /** One named service in the cluster, or null when ECS reports it missing. */
  describeService(cluster: string, service: string): Promise<EcsServiceWakeRead | null>;
  /** The tasks of the named service whose desired status is RUNNING. */
  listRunningTasks(cluster: string, service: string): Promise<EcsTaskWakeRead[]>;
  /** Set the named service's desired count to exactly 1. */
  raiseToOne(cluster: string, service: string): Promise<void>;
}

/**
 * THE LANE'S ECS, for the acceptance lane only (MOTIR-12669). The lane's
 * fake sleeping services (`lib/test-fake-sleeping-services.ts`) install a
 * repository answered from one state file, so the REAL wake service and hold run
 * against a service that sleeps and wakes on the spec's say-so.
 *
 * Held on `globalThis`, as `lib/orchestrator`'s EC2 override is: the seam installs
 * at instrumentation, and each route bundle holds its own copy of this module, so
 * a module variable set there is not the binding a route reads. Read on EVERY
 * call, so a repository made before the seam installed still defers to it. Unset
 * in every real deployment, and with it unset every call below is unchanged.
 */
const ECS_SERVICE_WAKE_OVERRIDE_KEY = Symbol.for('motir.serviceWake.e2eEcsRepository');
type EcsServiceWakeOverrideHolder = {
  [ECS_SERVICE_WAKE_OVERRIDE_KEY]?: EcsServiceWakeRepository;
};

/** Install (or with `null`, remove) the lane's ECS repository — tests and the lane only. */
export function setEcsServiceWakeRepositoryOverrideForTests(
  repository: EcsServiceWakeRepository | null,
): void {
  const holder = globalThis as EcsServiceWakeOverrideHolder;
  if (repository) holder[ECS_SERVICE_WAKE_OVERRIDE_KEY] = repository;
  else delete holder[ECS_SERVICE_WAKE_OVERRIDE_KEY];
}

/** The lane's ECS repository, or null outside it. */
function laneOverride(): EcsServiceWakeRepository | null {
  return (globalThis as EcsServiceWakeOverrideHolder)[ECS_SERVICE_WAKE_OVERRIDE_KEY] ?? null;
}

/** The leaf over the default credential chain and region; the client is made on first use. */
export function createEcsServiceWakeRepository(): EcsServiceWakeRepository {
  let client: ECSClient | null = null;
  const ecs = () => (client ??= new ECSClient({}));
  return {
    async describeService(cluster, service) {
      const lane = laneOverride();
      if (lane) return lane.describeService(cluster, service);
      const { services = [], failures = [] } = await ecs().send(
        new DescribeServicesCommand({ cluster, services: [service] }),
      );
      const failure = failures[0];
      if (failure) {
        if (failure.reason === 'MISSING') return null;
        throw new Error(
          `ECS could not describe ${service} in ${cluster}: ${failure.reason ?? 'no reason given'}`,
        );
      }
      const described = services[0];
      if (!described) throw new Error(`ECS described nothing for ${service} in ${cluster}`);
      return {
        status: described.status ?? 'UNKNOWN',
        desiredCount: described.desiredCount ?? 0,
        runningCount: described.runningCount ?? 0,
        pendingCount: described.pendingCount ?? 0,
      };
    },
    async listRunningTasks(cluster, service) {
      const lane = laneOverride();
      if (lane) return lane.listRunningTasks(cluster, service);
      const { taskArns = [] } = await ecs().send(
        new ListTasksCommand({ cluster, serviceName: service, desiredStatus: 'RUNNING' }),
      );
      if (taskArns.length === 0) return [];
      const { tasks = [] } = await ecs().send(
        new DescribeTasksCommand({ cluster, tasks: taskArns }),
      );
      return tasks.map((task) => ({
        lastStatus: task.lastStatus ?? 'UNKNOWN',
        healthStatus: task.healthStatus ?? 'UNKNOWN',
        startedAt: task.startedAt ?? null,
      }));
    },
    async raiseToOne(cluster, service) {
      const lane = laneOverride();
      if (lane) return lane.raiseToOne(cluster, service);
      await ecs().send(new UpdateServiceCommand({ cluster, service, desiredCount: 1 }));
    },
  };
}
