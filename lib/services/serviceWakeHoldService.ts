import {
  createEcsServiceWakeRepository,
  type EcsServiceWakeRepository,
  type EcsTaskWakeRead,
} from '@/lib/awsServices/ecsServiceWakeRepository';
import { ServiceStartingError } from '@/lib/serviceWake/errors';
import { createEpochTracker } from '@/lib/serviceWake/memoryEpoch';
import { HEALTH_TARGETS, type HttpHealthTarget } from '@/lib/serviceWake/healthTargets';
import {
  readWakeConfig,
  wakeServices,
  type ServiceWakeReport,
  type ServiceWakeResult,
  type WakeServiceName,
} from '@/lib/services/serviceWakeService';

// THE WAKE HOLD (MOTIR-12658, story MOTIR-12567) — the ONE call every wake point
// makes. `wakeAndHold(trigger, services)` raises the services (the wake service,
// `serviceWakeService.ts`), then WAITS until each named service that has a way
// to answer actually answers (`lib/serviceWake/healthTargets.ts`), then returns.
// The caller sends its request once, after the hold returns: the hold never
// sees, sends or re-sends it, so a wake can never send a ticket or a hand-off
// twice.
//
// THE RULES, each pinned by `tests/serviceWake/serviceWakeHold.test.ts`:
// - The raise is called on EVERY hold, first, even for a service that answered
//   recently: it re-issues the companions, and costs no AWS call for a service
//   the wake service knows is awake.
// - Only the NAMED services are waited on; companions are raised, not waited.
//   A service the raise reported `not_configured`, whose rule is `none`, or
//   whose origin is unset on this install is not waited on.
// - The wait is bounded by {@link WAKE_BOUND_MS}. A probe that fails is data,
//   retried after {@link WAKE_PROBE_PAUSE_MS}; a probe in flight at the bound is
//   cut at it (its timeout is the smaller of 5 s and the time left). At the
//   bound the hold throws ONE typed retryable error, `ServiceStartingError`.
// - Concurrent holds on one service share ONE probe loop per process; a joiner
//   gets that loop's answer or its timeout. A timeout is never remembered.
// - A service that answered within {@link ANSWERED_MEMORY_MS} costs no probe.
// - Each probe loop writes ONE log line (`event: service_wake`), so each
//   service's wake time can be read from the install's logs.
// - Every service the raise reports — companions included — that the hold does
//   not wait on writes ONE `raised` line per {@link ANSWERED_MEMORY_MS} window
//   when the raise actually raised it; `already_desired` writes no line. A raise
//   that FAILED writes one warn line, `raise_failed`, with its reason.

/** The hold's bound — the same figure as the motir-ai client's `MOTIR_AI_SUBMIT_BUDGET_MS`. */
export const WAKE_BOUND_MS = 90_000;
/** The pause between two probes of one service. */
export const WAKE_PROBE_PAUSE_MS = 2_000;
/** One probe's own timeout — `MOTIR_AI_HEALTH_PROBE_TIMEOUT_MS`'s figure, for the same reason. */
export const WAKE_PROBE_TIMEOUT_MS = 5_000;
/** How long an answer is believed — far below the idle period a service must read idle for. */
export const ANSWERED_MEMORY_MS = 60_000;
/** A code-graph API task RUNNING with no container health check counts once it has run this long. */
export const UNKNOWN_HEALTH_SETTLE_MS = 15_000;

/** The log the hold writes to — `console`-shaped, as `lib/jobs/engine/notify.ts`'s. */
export interface WakeHoldLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface WakeHoldDeps {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** An abort signal that fires after `ms`; defaults to `AbortSignal.timeout`. */
  timeout?: (ms: number) => AbortSignal;
  readTasks?: (cluster: string, service: string) => Promise<EcsTaskWakeRead[]>;
  raise?: (trigger: string, services: readonly WakeServiceName[]) => Promise<ServiceWakeReport>;
  log?: WakeHoldLog;
  env?: () => Readonly<Record<string, string | undefined>>;
}

type Resolved = Required<WakeHoldDeps>;

let leaf: EcsServiceWakeRepository | null = null;

function resolveDeps(deps: WakeHoldDeps): Resolved {
  return {
    fetch: deps.fetch ?? ((url, init) => fetch(url, init)),
    now: deps.now ?? (() => Date.now()),
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    timeout: deps.timeout ?? ((ms) => AbortSignal.timeout(ms)),
    readTasks:
      deps.readTasks ??
      ((cluster, service) =>
        (leaf ??= createEcsServiceWakeRepository()).listRunningTasks(cluster, service)),
    raise: deps.raise ?? wakeServices,
    log: deps.log ?? console,
    env: deps.env ?? (() => process.env),
  };
}

/** One probe loop per service in this process. */
const inflight = new Map<WakeServiceName, Promise<void>>();
/** When each service last answered. */
const answeredAt = new Map<WakeServiceName, number>();
/** When each unwaited service last wrote its `raised` line. */
const raisedLoggedAt = new Map<WakeServiceName, number>();

/** The acceptance lane's "forget now" (`lib/serviceWake/memoryEpoch.ts`); inert elsewhere. */
const epoch = createEpochTracker();

/** Forget every probe loop, answer and logged raise this process holds. */
function forgetHolds(): void {
  inflight.clear();
  answeredAt.clear();
  raisedLoggedAt.clear();
}

/** Test seam: forget every probe loop, answer and logged raise. */
export function resetServiceWakeHoldForTests(): void {
  forgetHolds();
  leaf = null;
}

/** Resolves false when the signal fires, so a probe that ignores its signal still ends. */
function aborted(signal: AbortSignal): Promise<false> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(false);
    else signal.addEventListener('abort', () => resolve(false), { once: true });
  });
}

/** One probe: does the service answer? Never throws. */
type Probe = (signal: AbortSignal) => Promise<boolean>;

function httpProbe(target: HttpHealthTarget, url: string, d: Resolved): Probe {
  return async (signal) => {
    try {
      const res = await d.fetch(url, { method: 'GET', signal });
      // The status is the answer; release the body rather than hold the socket.
      await res.body?.cancel();
      return target.answers(res.status);
    } catch {
      // A transport error or an abort is a failed probe, retried.
      return false;
    }
  };
}

function ecsProbe(cluster: string, ecsServiceName: string, d: Resolved): Probe {
  return async () => {
    try {
      const tasks = await d.readTasks(cluster, ecsServiceName);
      return tasks.some(
        (task) =>
          task.lastStatus === 'RUNNING' &&
          (task.healthStatus === 'HEALTHY' ||
            (task.healthStatus === 'UNKNOWN' &&
              task.startedAt !== null &&
              d.now() - task.startedAt.getTime() >= UNKNOWN_HEALTH_SETTLE_MS)),
      );
    } catch {
      // An ECS read that fails — an access-denied included — is a failed probe.
      return false;
    }
  };
}

function logLine(
  d: Resolved,
  level: 'info' | 'warn',
  fields: {
    service: WakeServiceName;
    trigger: string;
    outcome: string;
    waitedMs?: number;
    reason?: string;
  },
): void {
  const line = JSON.stringify({ event: 'service_wake', ...fields });
  if (level === 'warn') d.log.warn(line);
  else d.log.info(line);
}

async function probeLoop(
  service: WakeServiceName,
  trigger: string,
  probe: Probe,
  d: Resolved,
): Promise<void> {
  const start = d.now();
  const left = () => WAKE_BOUND_MS - (d.now() - start);
  while (left() > 0) {
    const signal = d.timeout(Math.min(WAKE_PROBE_TIMEOUT_MS, left()));
    if (await Promise.race([probe(signal), aborted(signal)])) {
      answeredAt.set(service, d.now());
      logLine(d, 'info', { service, trigger, outcome: 'answered', waitedMs: d.now() - start });
      return;
    }
    if (left() <= 0) break;
    await d.sleep(Math.min(WAKE_PROBE_PAUSE_MS, left()));
  }
  const waitedMs = d.now() - start;
  logLine(d, 'warn', { service, trigger, outcome: 'timed_out', waitedMs });
  throw new ServiceStartingError(service, trigger, waitedMs);
}

/** The probe for one named service, or null when it is not waited on here. */
function probeFor(service: WakeServiceName, d: Resolved): Probe | null {
  const target = HEALTH_TARGETS[service];
  if (target.kind === 'none') return null;
  if (target.kind === 'ecs') {
    const config = readWakeConfig(d.env());
    const ecsServiceName = config?.names[service];
    return config && ecsServiceName ? ecsProbe(config.cluster, ecsServiceName, d) : null;
  }
  let url: string;
  try {
    url = target.url();
  } catch {
    // The origin's variable is not set on this install: nothing to wait on.
    return null;
  }
  return httpProbe(target, url, d);
}

function hold(service: WakeServiceName, trigger: string, d: Resolved): Promise<void> {
  const answered = answeredAt.get(service);
  if (answered !== undefined && d.now() - answered < ANSWERED_MEMORY_MS) return Promise.resolve();
  const pending = inflight.get(service);
  if (pending) return pending;
  const probe = probeFor(service, d);
  if (!probe) return Promise.resolve();
  const loop = probeLoop(service, trigger, probe, d).finally(() => inflight.delete(service));
  inflight.set(service, loop);
  return loop;
}

/**
 * Log what the raise did for every service the hold will not wait on — the
 * companions and the services with no way to answer — read from the raise's own
 * report, so the line says what happened rather than what was asked. A waited
 * service's loop writes its own line; `not_configured` and `already_desired`
 * write none.
 */
function logRaiseReport(
  results: readonly ServiceWakeResult[],
  trigger: string,
  waited: ReadonlySet<WakeServiceName>,
  d: Resolved,
): void {
  for (const { service, outcome, reason } of results) {
    if (outcome === 'failed') {
      logLine(d, 'warn', {
        service,
        trigger,
        outcome: 'raise_failed',
        reason: reason ?? 'unknown',
      });
      continue;
    }
    if (outcome !== 'raised' || waited.has(service)) continue;
    // One `raised` line per window, so every wake leaves a trace without a
    // line per request.
    const logged = raisedLoggedAt.get(service);
    if (logged !== undefined && d.now() - logged < ANSWERED_MEMORY_MS) continue;
    raisedLoggedAt.set(service, d.now());
    logLine(d, 'info', { service, trigger, outcome: 'raised' });
  }
}

/**
 * Raise the named services (and their companions) from 0, then wait until each
 * named service that can answer does. Resolves when every one has; rejects with
 * {@link ServiceStartingError} (retryable) naming the first, in the caller's
 * order, that did not answer within {@link WAKE_BOUND_MS}.
 */
export async function wakeAndHold(
  trigger: string,
  services: readonly WakeServiceName[],
  deps: WakeHoldDeps = {},
): Promise<void> {
  const d = resolveDeps(deps);
  if (epoch.moved()) forgetHolds();
  const report = await d.raise(trigger, services);
  const notConfigured = new Set(
    report.services.filter((r) => r.outcome === 'not_configured').map((r) => r.service),
  );
  const named = [...new Set(services)].filter((service) => !notConfigured.has(service));
  logRaiseReport(
    report.services,
    trigger,
    new Set(named.filter((service) => probeFor(service, d) !== null)),
    d,
  );
  const settled = await Promise.allSettled(named.map((service) => hold(service, trigger, d)));
  const failure = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (failure) throw failure.reason;
}
