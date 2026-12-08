import { ECS_CLUSTER_ENV } from '@/lib/deployment/adapters/ecs/ecsServicesStatus';
import {
  createEcsServiceWakeRepository,
  type EcsServiceWakeRepository,
} from '@/lib/awsServices/ecsServiceWakeRepository';
import { createEpochTracker } from '@/lib/serviceWake/memoryEpoch';

// THE SERVICE WAKE (MOTIR-12657, story MOTIR-12567). Nine services sleep at 0
// tasks when idle (story MOTIR-12566); when work arrives for one, core raises it
// from 0 to 1. This module holds every rule of that raise; the AWS calls are the
// leaf `lib/awsServices/ecsServiceWakeRepository.ts`.
//
// THE GUARANTEES, each a rule a test pins:
// - A raise is only ever 0 → 1. The leaf's raise has no count parameter, and a
//   service read at desired ≥ 1 is never written. Floors, ceilings and policies
//   belong to Application Auto Scaling, which nothing in core imports.
// - Concurrent wakes of one service in one process share ONE in-flight promise:
//   one describe and at most one raise. Across processes two may each read 0 and
//   each write 1, which is idempotent, so no cross-process lock is built.
// - A service known to have desired ≥ 1 within the last {@link KNOWN_AWAKE_MS}
//   costs no AWS call. The window sits far below the idle period a service must
//   read idle for before it is scaled to 0, so a cached "awake" never outlives a
//   scale-in.
// - A failure is a VALUE, never a throw, and never cached: the next call retries.
// - Companions are evaluated on EVERY call, each through its own window, so a
//   companion is re-checked even when its primary is cached.
// - Configuration is read at CALL time. There is no default cluster: an install
//   that configured no wake makes no AWS call and answers `not_configured`.
//
// It never waits for a service to answer: `already_desired` means ECS says the
// desired count is at least 1, NOT that a task is serving.

/** The variable motir-infra puts the logical name → ECS service name map in (MOTIR-12655). */
export const WAKE_SERVICES_ENV = 'MOTIR_WAKE_SERVICES';

/** The nine services core may wake, by the logical names motir-infra's map uses. */
export const WAKE_SERVICE_NAMES = [
  'relay',
  'conversation',
  'planning',
  'gateway',
  'gateway-run',
  'gateway-app',
  'codegraph-api',
  'codegraph-worker',
  'precise-worker',
] as const;

/** One of the nine logical names. */
export type WakeServiceName = (typeof WAKE_SERVICE_NAMES)[number];

/**
 * What else a wake of a service raises, because the woken service calls it at
 * once. One level only: a companion's own companions are not expanded.
 */
export const WAKE_COMPANIONS: Readonly<
  Partial<Record<WakeServiceName, readonly WakeServiceName[]>>
> = {
  conversation: ['gateway'],
  planning: ['gateway', 'codegraph-api'],
};

/** How long a service read (or raised) at desired ≥ 1 is taken as awake with no AWS call. */
export const KNOWN_AWAKE_MS = 60_000;

export type WakeOutcome = 'raised' | 'already_desired' | 'not_configured' | 'failed';

/** One service's result in a wake. */
export interface ServiceWakeResult {
  service: WakeServiceName;
  /** `requested` by the caller, or woken as a `companion` of one that was. */
  via: 'requested' | 'companion';
  /** The ECS service name the install maps it to, or null when it maps none. */
  ecsServiceName: string | null;
  outcome: WakeOutcome;
  /** Why, on `failed`. */
  reason?: string;
}

export interface ServiceWakeReport {
  trigger: string;
  services: ServiceWakeResult[];
}

export interface ServiceWakeDeps {
  repository: EcsServiceWakeRepository;
  /** Milliseconds now; defaults to `Date.now`. */
  now?: () => number;
  /** The environment config is read from at each call; defaults to `process.env`. */
  env?: () => Readonly<Record<string, string | undefined>>;
}

export interface ServiceWake {
  wakeServices(trigger: string, services: readonly WakeServiceName[]): Promise<ServiceWakeReport>;
  /** Forget every in-flight wake and known-awake service (tests only). */
  reset(): void;
}

interface WakeConfig {
  cluster: string;
  names: Partial<Record<WakeServiceName, string>>;
}

/**
 * The cluster and name map, or null when the install configured no wake. A map
 * that is not a JSON object reads as empty; an entry that is not a non-empty
 * string reads as omitted.
 */
export function readWakeConfig(
  env: Readonly<Record<string, string | undefined>>,
): WakeConfig | null {
  const cluster = env[ECS_CLUSTER_ENV]?.trim();
  if (!cluster) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(env[WAKE_SERVICES_ENV] ?? '');
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const names: Partial<Record<WakeServiceName, string>> = {};
  for (const name of WAKE_SERVICE_NAMES) {
    const value = (parsed as Record<string, unknown>)[name];
    if (typeof value === 'string' && value.trim() !== '') names[name] = value.trim();
  }
  return Object.keys(names).length === 0 ? null : { cluster, names };
}

/** The requested services, then each one's companions, each name once. */
function withCompanions(
  services: readonly WakeServiceName[],
): { service: WakeServiceName; via: 'requested' | 'companion' }[] {
  const out: { service: WakeServiceName; via: 'requested' | 'companion' }[] = [];
  const seen = new Set<WakeServiceName>();
  for (const service of services) {
    if (seen.has(service)) continue;
    seen.add(service);
    out.push({ service, via: 'requested' });
  }
  for (const service of services) {
    for (const companion of WAKE_COMPANIONS[service] ?? []) {
      if (seen.has(companion)) continue;
      seen.add(companion);
      out.push({ service: companion, via: 'companion' });
    }
  }
  return out;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type RaiseVerdict =
  | { outcome: 'raised' | 'already_desired' }
  | { outcome: 'failed'; reason: string };

/** A wake service over an injected leaf, clock and environment. */
export function createServiceWake(deps: ServiceWakeDeps): ServiceWake {
  const now = deps.now ?? (() => Date.now());
  const env = deps.env ?? (() => process.env);
  /** `<cluster>/<ecs service>` → when it was last known at desired ≥ 1. */
  const knownAwakeAt = new Map<string, number>();
  /** `<cluster>/<ecs service>` → the wake in flight for it. */
  const inflight = new Map<string, Promise<RaiseVerdict>>();
  /** The acceptance lane's "forget now" (`lib/serviceWake/memoryEpoch.ts`); inert elsewhere. */
  const epoch = createEpochTracker();

  async function raise(cluster: string, ecsServiceName: string): Promise<RaiseVerdict> {
    try {
      const read = await deps.repository.describeService(cluster, ecsServiceName);
      if (!read)
        return { outcome: 'failed', reason: `ECS has no service ${ecsServiceName} in ${cluster}` };
      if (read.status !== 'ACTIVE') {
        return { outcome: 'failed', reason: `${ecsServiceName} is ${read.status}, not ACTIVE` };
      }
      if (read.desiredCount >= 1) return { outcome: 'already_desired' };
      await deps.repository.raiseToOne(cluster, ecsServiceName);
      return { outcome: 'raised' };
    } catch (error) {
      return { outcome: 'failed', reason: describeError(error) };
    }
  }

  function wakeOne(cluster: string, ecsServiceName: string): Promise<RaiseVerdict> {
    const key = `${cluster}/${ecsServiceName}`;
    const awakeAt = knownAwakeAt.get(key);
    if (awakeAt !== undefined && now() - awakeAt < KNOWN_AWAKE_MS) {
      return Promise.resolve({ outcome: 'already_desired' });
    }
    const pending = inflight.get(key);
    if (pending) return pending;
    const wake = raise(cluster, ecsServiceName)
      .then((verdict) => {
        if (verdict.outcome === 'failed') knownAwakeAt.delete(key);
        else knownAwakeAt.set(key, now());
        return verdict;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, wake);
    return wake;
  }

  return {
    async wakeServices(trigger, services) {
      if (epoch.moved()) {
        knownAwakeAt.clear();
        inflight.clear();
      }
      const config = readWakeConfig(env());
      const results = await Promise.all(
        withCompanions(services).map(async ({ service, via }): Promise<ServiceWakeResult> => {
          const ecsServiceName = config?.names[service] ?? null;
          if (!config || !ecsServiceName) {
            return { service, via, ecsServiceName, outcome: 'not_configured' };
          }
          const verdict = await wakeOne(config.cluster, ecsServiceName);
          return { service, via, ecsServiceName, ...verdict };
        }),
      );
      return { trigger, services: results };
    },
    reset() {
      knownAwakeAt.clear();
      inflight.clear();
    },
  };
}

let defaultWake: ServiceWake | null = null;
const wake = () =>
  (defaultWake ??= createServiceWake({ repository: createEcsServiceWakeRepository() }));

/**
 * Wake each named service (and its companions) from 0 to 1, over the real ECS
 * leaf. Resolves once the describe and raise calls return; never throws for an
 * AWS problem and never waits for a service to answer.
 */
export function wakeServices(
  trigger: string,
  services: readonly WakeServiceName[],
): Promise<ServiceWakeReport> {
  return wake().wakeServices(trigger, services);
}

/** Test seam: forget the default instance's in-flight wakes and known-awake services. */
export function resetServiceWakeForTests(): void {
  defaultWake?.reset();
}
