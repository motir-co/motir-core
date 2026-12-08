import { hostEcsEndpoints } from '@/lib/deployment/identity';
import { scrubbedError } from './monitoring';
import { ecsTaskReplacementProbe } from './ecs/ecsTaskReplacement';
import type { TaskReplacementProbe } from './taskReplacement';

// THE RELAY'S ECS TASK SCALE-IN PROTECTION (MOTIR-12649).
//
// The relay's tasks hold open terminal sessions, and an ECS scale-in stops
// whichever task the service picks, cutting the terminals on it. So the relay
// asks ECS to protect its own task exactly while it holds at least one session,
// and lets the protection go when the last one closes. A protected task is never
// stopped by a scale-in: the service's count comes down, and ECS stops an
// unprotected task instead, or waits until this one clears. That is what lets
// motir-infra turn the relay's terminal policy's scale-in on (its other half).
//
// THE DOOR is the ECS container agent's task-protection endpoint,
// `$ECS_AGENT_URI/task-protection/v1/state`, which every task launched from a
// service has (agent 1.65.0 and later, and Fargate). A PUT of
// `{ ProtectionEnabled, ExpiresInMinutes }` sets it; the agent answers
// `{ protection: { ProtectionEnabled, ExpirationDate, TaskArn } }`, or a
// `failure` / `error` object, which this module treats as a failed call. The task
// role needs `ecs:UpdateTaskProtection` (motir-infra grants it). The agent has
// its own retries, and this module retries on top with a backoff.
//
// THE EXPIRY. Protection always carries an expiry (1 to 2,880 minutes, 120 by
// default), and an expiry longer than needed holds a deploy for as long. So the
// relay asks for a short one (`DEFAULT_EXPIRES_IN_MINUTES`) and renews it while
// sessions stay open (`DEFAULT_RENEW_INTERVAL_MS`, a third of it, so two renewals
// can fail before it lapses). A relay that hangs or dies stops renewing and its
// protection lapses by itself; one that exits clears it on the way out.
//
// NEVER A DEPLOY HELD. ECS honours the protection in a deployment too: a rolling
// update does not stop a protected old task until the protection clears, and a
// terminal can stay open all day. So every protection the relay sets — the first
// and each renewal — first asks `isReplaced` (`taskReplacement.ts`) whether a
// newer deployment of the service has taken over, and the same ask runs once a
// minute while the task is protected. Once it answers yes the relay drops the
// protection for good (`replaced`), and ECS stops the task as it always did. A
// protection it could not confirm is not set: a failed ask is a failed call,
// retried with the backoff, and the protection in place lapses at its expiry.
//
// ONE CALL AT A TIME. The count flips on every connection, so calls are
// serialized and only the latest wanted state is applied: a burst of opens and
// closes ends in at most one more call, never a queue of stale ones.
//
// UNSET MEANS NOTHING: with no ECS endpoints (a local run, a test, any host that
// is not an ECS task) there is no protection to set, and `fromEnv` returns null.

/** The expiry the relay asks for, in minutes; renewed while a session is open. */
export const DEFAULT_EXPIRES_IN_MINUTES = 60;
/** How often a held protection is renewed: a third of the expiry. */
export const DEFAULT_RENEW_INTERVAL_MS = (DEFAULT_EXPIRES_IN_MINUTES * 60_000) / 3;
/** How long one call to the agent may take. */
export const DEFAULT_CALL_TIMEOUT_MS = 10_000;
/** How often a held protection asks whether a deployment replaced the task. */
export const DEFAULT_REPLACEMENT_CHECK_MS = 60_000;
/** The waits before each retry of a failed call; the last repeats. */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000, 60_000];

/** The agent's path under `ECS_AGENT_URI`. */
export const TASK_PROTECTION_PATH = '/task-protection/v1/state';

export interface TaskProtectionDeps {
  /** `ECS_AGENT_URI`, the task's own container-agent endpoint. */
  agentUri: string;
  fetch: typeof globalThis.fetch;
  /** A lifecycle line. */
  log(line: string): void;
  /** Report a failed call (already scrubbed). */
  reportError(err: Error): void;
  /**
   * Whether a newer deployment of the task's service has taken over
   * (`taskReplacement.ts`). Asked before every protection the relay sets and
   * while it holds one; absent, the task is never treated as replaced.
   */
  isReplaced?: TaskReplacementProbe;
  /** Milliseconds; the expiry's clock. */
  now?(): number;
  expiresInMinutes?: number;
  replacementCheckMs?: number;
  renewIntervalMs?: number;
  callTimeoutMs?: number;
  retryDelaysMs?: readonly number[];
}

export interface TaskProtection {
  /** The relay's open session count changed: protect at 1 or more, release at 0. */
  sessionsChanged(count: number): void;
  /** True while a protection ECS confirmed has not expired. */
  readonly protected: boolean;
  /** True once a newer deployment took over: the task is never protected again. */
  readonly replaced: boolean;
  /**
   * Stop renewing, checking and retrying. Waits for the call in flight, then, if
   * the task is still protected with no session wanting it, makes one last
   * attempt (no retry) to release it, so a relay that has closed its sessions
   * leaves its task unprotected on the way out.
   */
  stop(): Promise<void>;
}

/** The agent's answer to a PUT, as far as this module reads it. */
interface AgentAnswer {
  protection?: { ProtectionEnabled?: unknown };
  failure?: { Reason?: unknown };
  error?: { Code?: unknown };
}

/** A refusal the agent answered with: its code, when it is a plain identifier. */
class TaskProtectionRefused extends Error {
  readonly code: string | undefined;
  constructor(code: unknown) {
    super('task protection refused');
    this.name = 'TaskProtectionRefused';
    this.code = typeof code === 'string' ? code : undefined;
  }
}

/**
 * The answer's refusal code, or null when it is a success confirming `enabled`.
 * The agent's own code comes first; an HTTP error without one is named by its
 * status.
 */
function refusalOf(status: number, ok: boolean, answer: AgentAnswer, enabled: boolean): unknown {
  if (ok && answer.protection?.ProtectionEnabled === enabled) return null;
  return (
    answer.error?.Code ?? answer.failure?.Reason ?? (ok ? 'UNEXPECTED_ANSWER' : `HTTP_${status}`)
  );
}

/** One PUT to the agent; resolves when ECS confirmed `enabled`, rejects otherwise. */
async function putProtection(
  deps: TaskProtectionDeps,
  enabled: boolean,
  expiresInMinutes: number,
): Promise<void> {
  const body = enabled
    ? { ProtectionEnabled: true, ExpiresInMinutes: expiresInMinutes }
    : { ProtectionEnabled: false };
  const res = await deps.fetch(`${deps.agentUri.replace(/\/+$/, '')}${TASK_PROTECTION_PATH}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(deps.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS),
  });
  const answer = (await res.json().catch(() => ({}))) as AgentAnswer;
  const refusal = refusalOf(res.status, res.ok, answer, enabled);
  if (refusal !== null) throw new TaskProtectionRefused(refusal);
}

/**
 * Hold the task's scale-in protection while the relay has a session open and no
 * newer deployment has replaced the task. Starts unprotected, as every new task
 * does, and calls nothing until the first session opens.
 */
export function createTaskProtection(deps: TaskProtectionDeps): TaskProtection {
  const expiresInMinutes = deps.expiresInMinutes ?? DEFAULT_EXPIRES_IN_MINUTES;
  const renewIntervalMs = deps.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS;
  const checkMs = deps.replacementCheckMs ?? DEFAULT_REPLACEMENT_CHECK_MS;
  const retryDelays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const now = deps.now ?? Date.now;
  let sessions = false;
  let replaced = false;
  /** When the protection ECS last confirmed runs out; 0 when it is off. */
  let protectedUntil = 0;
  let renewDue = false;
  let failures = 0;
  let checkFailing = false;
  let stopped = false;
  let inflight: Promise<void> | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let renewTimer: NodeJS.Timeout | null = null;
  let checkTimer: NodeJS.Timeout | null = null;

  const clear = (timer: NodeJS.Timeout | null) => {
    if (timer) clearTimeout(timer);
    return null;
  };
  const isProtected = () => protectedUntil > now();
  const wanted = () => sessions && !replaced;

  function later(ms: number, run: () => void): NodeJS.Timeout {
    const timer = setTimeout(run, ms);
    timer.unref();
    return timer;
  }

  /** Renew and watch for a replacing deployment while protected; neither otherwise. */
  function scheduleWhileProtected(): void {
    renewTimer = clear(renewTimer);
    checkTimer = clear(checkTimer);
    if (!isProtected() || stopped) return;
    renewTimer = later(renewIntervalMs, () => {
      renewTimer = null;
      renewDue = true;
      kick();
    });
    if (deps.isReplaced) checkTimer = later(checkMs, () => void check());
  }

  function markReplaced(): void {
    if (replaced) return;
    replaced = true;
    deps.log(
      '[relay] a newer deployment replaced this task: scale-in protection released for good',
    );
  }

  /** The once-a-minute ask while protected; a failure is reported once per streak. */
  async function check(): Promise<void> {
    checkTimer = null;
    try {
      if (await deps.isReplaced!()) markReplaced();
      checkFailing = false;
    } catch (err) {
      if (!checkFailing) {
        deps.reportError(
          scrubbedError('relay: reading whether a deployment replaced the task failed', err),
        );
      }
      checkFailing = true;
    }
    if (replaced) kick();
    else if (!stopped && !checkTimer && isProtected())
      checkTimer = later(checkMs, () => void check());
  }

  function scheduleRetry(): void {
    const delay = retryDelays[Math.min(failures, retryDelays.length) - 1] ?? 0;
    retryTimer = later(delay, () => {
      retryTimer = null;
      kick();
    });
  }

  async function apply(enable: boolean): Promise<void> {
    const renewing = enable && isProtected();
    renewDue = false;
    const askedAt = now();
    try {
      if (enable && deps.isReplaced && (await deps.isReplaced())) {
        markReplaced();
        enable = false;
      }
      await putProtection(deps, enable, expiresInMinutes);
      protectedUntil = enable ? askedAt + expiresInMinutes * 60_000 : 0;
      failures = 0;
      if (!renewing) {
        deps.log(
          enable
            ? `[relay] scale-in protection on (expires in ${expiresInMinutes} min, renewed while a session is open)`
            : `[relay] scale-in protection off (${replaced ? 'task replaced' : 'no session open'})`,
        );
      }
      scheduleWhileProtected();
    } catch (err) {
      failures += 1;
      if (renewing) renewDue = true;
      deps.reportError(
        scrubbedError(`relay: ${enable ? 'setting' : 'clearing'} scale-in protection failed`, err),
      );
      if (!stopped) scheduleRetry();
    }
  }

  /** The call the state needs now, if any: protect, renew or release. */
  function needed(): boolean | null {
    const on = isProtected();
    if (wanted()) return !on || renewDue ? true : null;
    return on ? false : null;
  }

  function kick(): void {
    if (stopped || inflight || retryTimer) return;
    const enable = needed();
    if (enable === null) return;
    inflight = apply(enable).finally(() => {
      inflight = null;
      kick();
    });
  }

  return {
    sessionsChanged(count: number) {
      sessions = count > 0;
      // A change of mind that leaves nothing to do drops the pending retry; one
      // that still needs a call keeps its backoff, so a flapping count cannot
      // turn a failing agent into a busy loop.
      if (retryTimer && needed() === null) {
        retryTimer = clear(retryTimer);
        failures = 0;
      }
      kick();
    },
    get protected() {
      return isProtected();
    },
    get replaced() {
      return replaced;
    },
    async stop() {
      stopped = true;
      retryTimer = clear(retryTimer);
      renewTimer = clear(renewTimer);
      checkTimer = clear(checkTimer);
      while (inflight) await inflight;
      // A protection is only ever released here: one set during shutdown would
      // hold the stop it is part of.
      if (needed() === false) await apply(false);
    },
  };
}

/**
 * The relay's protection on an ECS task, or null off ECS (no agent or metadata
 * endpoint: nothing to protect). It asks the task's own service whether a newer
 * deployment replaced it (`ecsTaskReplacementProbe`).
 */
export function taskProtectionFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  deps: Omit<TaskProtectionDeps, 'agentUri' | 'isReplaced'>,
  probe: (
    metadataUri: string,
    fetch: typeof globalThis.fetch,
  ) => TaskReplacementProbe = ecsTaskReplacementProbe,
): TaskProtection | null {
  const endpoints = hostEcsEndpoints(env);
  if (!endpoints) return null;
  return createTaskProtection({
    ...deps,
    agentUri: endpoints.agentUri,
    isReplaced: probe(endpoints.metadataUri, deps.fetch),
  });
}
