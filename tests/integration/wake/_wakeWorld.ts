import {
  DescribeServicesCommand,
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  UpdateServiceCommand,
} from '@aws-sdk/client-ecs';
import { vi } from 'vitest';
import { ECS_CLUSTER_ENV } from '@/lib/deployment/adapters/ecs/ecsServicesStatus';
import { resetServiceWakeHoldForTests } from '@/lib/services/serviceWakeHoldService';
import {
  resetServiceWakeForTests,
  WAKE_SERVICE_NAMES,
  WAKE_SERVICES_ENV,
  type WakeServiceName,
} from '@/lib/services/serviceWakeService';

// THE WAKE STORY GATE'S WORLD (MOTIR-12668, story MOTIR-12567) — every boundary
// the wake crosses that leaves the process, faked ONCE for the gate's files:
//
// - ECS, at `ECSClient.prototype.send` (as `tests/awsServices/ecsServicesReader.test.ts`
//   drives it). One record per service — desired count, when it was raised, how
//   long its task takes to start — and EVERY command it is sent, so "0 → 1 only,
//   no policy, floor or ceiling" is read off the recorded commands.
// - HTTP, wrapped around whatever `fetch` the file installed (the agent harness,
//   the hand-off world, a file's own stub). A HEALTH path answers only once its
//   service is AWAKE; a WORK path on a service's origin is REFUSED while it is
//   asleep — so a fake that answered work before health could never make a case
//   pass vacuously — and every request is recorded with the state of every
//   service at that instant.
// - The wake's `service_wake` log lines, parsed off `console.info` / `.warn`.
// - Time: vitest fake timers over the timer functions and `Date` ONLY, advanced
//   in small steps with a real pause between them (`drive`), so the real
//   database driver keeps its real I/O and no open transaction outlives its
//   timeout in virtual time.
//
// A service is AWAKE when its desired count is at least 1 and its start time has
// passed since it was raised. A service never raised is as awake as its desired
// count says.

/** The fake install's cluster and its ECS name for each logical service. */
export const GATE_CLUSTER = 'motir-gate-cluster';
export const ecsNameOf = (service: WakeServiceName): string => `motir-gate-${service}`;
const logicalOf = (ecsName: string): WakeServiceName | null =>
  WAKE_SERVICE_NAMES.find((s) => ecsNameOf(s) === ecsName) ?? null;

/** The origins the gate's services answer on. */
export const GATE_ORIGINS = {
  gateway: 'https://gateway.gate.test',
  'gateway-run': 'https://run.gateway.gate.test',
  relay: 'https://relay.gate.test',
} as const;
export const GATE_RELAY_WS_URL = 'wss://relay.gate.test/v1/terminal';

interface ServiceState {
  desired: number;
  /** When the last raise landed (virtual ms), or null when never raised in this case. */
  raisedAt: number | null;
  /** How long after a raise the service answers health and has a healthy task. */
  answersAfterMs: number;
  /** Never answers, whatever its count says. */
  neverAnswers: boolean;
  /** How many of the next raises ECS rejects. */
  failRaises: number;
}

export interface RecordedCommand {
  name: string;
  input: Record<string, unknown>;
}

export interface RecordedRequest {
  url: string;
  method: string;
  /** The service whose origin this is, or null for any other host. */
  service: WakeServiceName | null;
  kind: 'health' | 'work' | 'other';
  /** Every service that was awake at the instant of the request. */
  awake: ReadonlySet<WakeServiceName>;
  at: number;
}

export interface WakeLogLine {
  event: 'service_wake';
  service: WakeServiceName;
  trigger: string;
  outcome: 'answered' | 'timed_out' | 'raised' | 'raise_failed';
  waitedMs?: number;
  reason?: string;
}

const states = new Map<WakeServiceName, ServiceState>();

export const world = {
  commands: [] as RecordedCommand[],
  requests: [] as RecordedRequest[],
  logs: [] as WakeLogLine[],
  /** Every console line written, so a case can show none carries a secret. */
  rawLines: [] as string[],
  /** The origin each HTTP-answering service is reached at, set per file. */
  origins: {} as Partial<Record<WakeServiceName, string>>,
};

const awakeNow = (service: WakeServiceName): boolean => {
  const s = states.get(service)!;
  if (s.desired < 1 || s.neverAnswers) return false;
  return s.raisedAt === null || Date.now() >= s.raisedAt + s.answersAfterMs;
};

/** Every service that answers right now. */
export function awakeSet(): Set<WakeServiceName> {
  return new Set(WAKE_SERVICE_NAMES.filter(awakeNow));
}

/** Put a service to sleep at 0 tasks; it answers `answersAfterMs` after a raise. */
export function asleep(
  service: WakeServiceName,
  opts: { answersAfterMs?: number; neverAnswers?: boolean; failRaises?: number } = {},
): void {
  states.set(service, {
    desired: 0,
    raisedAt: null,
    answersAfterMs: opts.answersAfterMs ?? 0,
    neverAnswers: opts.neverAnswers ?? false,
    failRaises: opts.failRaises ?? 0,
  });
}

/** A service running at `desired` tasks (a scaling policy may have taken it above 1). */
export function awake(service: WakeServiceName, desired = 1): void {
  states.set(service, {
    desired,
    raisedAt: null,
    answersAfterMs: 0,
    neverAnswers: false,
    failRaises: 0,
  });
}

/** A service that was never answering starts answering now (its task becomes healthy). */
export function startsAnswering(service: WakeServiceName): void {
  const s = states.get(service)!;
  s.neverAnswers = false;
  s.answersAfterMs = 0;
}

export const desiredOf = (service: WakeServiceName): number => states.get(service)!.desired;

/** The UpdateService commands sent for one logical service. */
export const raisesOf = (service: WakeServiceName): RecordedCommand[] =>
  world.commands.filter(
    (c) => c.name === 'UpdateServiceCommand' && c.input['service'] === ecsNameOf(service),
  );

/** Every command naming one logical service (describe, raise, task list). */
export const commandsFor = (service: WakeServiceName): RecordedCommand[] =>
  world.commands.filter(
    (c) =>
      c.input['service'] === ecsNameOf(service) ||
      c.input['serviceName'] === ecsNameOf(service) ||
      (Array.isArray(c.input['services']) &&
        (c.input['services'] as unknown[]).includes(ecsNameOf(service))) ||
      (Array.isArray(c.input['tasks']) &&
        (c.input['tasks'] as unknown[]).includes(taskArnOf(service))),
  );

export const healthProbesOf = (service: WakeServiceName): RecordedRequest[] =>
  world.requests.filter((r) => r.service === service && r.kind === 'health');

export const workRequestsOf = (service: WakeServiceName): RecordedRequest[] =>
  world.requests.filter((r) => r.service === service && r.kind === 'work');

export const logsOf = (service: WakeServiceName): WakeLogLine[] =>
  world.logs.filter((l) => l.service === service);

const taskArnOf = (service: WakeServiceName) => `arn:aws:ecs:gate:task/${ecsNameOf(service)}`;

function ecsAnswer(command: unknown): unknown {
  if (command instanceof DescribeServicesCommand) {
    const name = (command.input.services ?? [])[0] ?? '';
    const service = logicalOf(name);
    if (!service) return { services: [], failures: [{ arn: name, reason: 'MISSING' }] };
    const s = states.get(service)!;
    return {
      services: [
        {
          serviceName: name,
          status: 'ACTIVE',
          desiredCount: s.desired,
          runningCount: awakeNow(service) ? s.desired : 0,
          pendingCount: awakeNow(service) ? 0 : s.desired,
        },
      ],
      failures: [],
    };
  }
  if (command instanceof UpdateServiceCommand) {
    const service = logicalOf(command.input.service ?? '');
    if (!service) throw new Error(`ServiceNotFoundException: ${command.input.service}`);
    const s = states.get(service)!;
    if (s.failRaises > 0) {
      s.failRaises -= 1;
      throw new Error('ThrottlingException: Rate exceeded');
    }
    s.desired = command.input.desiredCount ?? s.desired;
    s.raisedAt = Date.now();
    return { service: { serviceName: command.input.service, desiredCount: s.desired } };
  }
  if (command instanceof ListTasksCommand) {
    const service = logicalOf(command.input.serviceName ?? '');
    if (!service || states.get(service)!.desired < 1) return { taskArns: [] };
    return { taskArns: [taskArnOf(service)] };
  }
  if (command instanceof DescribeTasksCommand) {
    return {
      tasks: (command.input.tasks ?? []).map((arn) => {
        const service = WAKE_SERVICE_NAMES.find((s) => taskArnOf(s) === arn)!;
        const up = awakeNow(service);
        return {
          taskArn: arn,
          lastStatus: up ? 'RUNNING' : 'PROVISIONING',
          healthStatus: up ? 'HEALTHY' : 'UNKNOWN',
          startedAt: up ? new Date(Date.now() - 60_000) : undefined,
        };
      }),
      failures: [],
    };
  }
  throw new Error(`the gate's ECS fake does not answer ${(command as object).constructor.name}`);
}

/** The service whose origin a URL is on, and whether the path is its health path. */
function classify(url: URL): { service: WakeServiceName | null; kind: RecordedRequest['kind'] } {
  for (const [service, origin] of Object.entries(world.origins) as [WakeServiceName, string][]) {
    if (new URL(origin).origin !== url.origin) continue;
    const health =
      (service === 'conversation' && url.pathname === '/health') ||
      (service === 'gateway' && url.pathname === '/api/status') ||
      ((service === 'gateway-run' || service === 'relay') && url.pathname === '/healthz');
    return { service, kind: health ? 'health' : 'work' };
  }
  return { service: null, kind: 'other' };
}

const realSetTimeout = globalThis.setTimeout;

/**
 * Install the world for one case: every service awake at desired 1, the wake
 * map naming all nine on the gate's cluster, ECS faked, the wake's memory
 * forgotten, the log captured, and the file's current `fetch` wrapped. Call it
 * AFTER the file has stubbed its own `fetch`.
 */
export function installWakeWorld(origins: Partial<Record<WakeServiceName, string>>): void {
  for (const service of WAKE_SERVICE_NAMES) awake(service);
  world.commands = [];
  world.requests = [];
  world.logs = [];
  world.rawLines = [];
  world.origins = origins;
  resetServiceWakeForTests();
  resetServiceWakeHoldForTests();
  vi.stubEnv(ECS_CLUSTER_ENV, GATE_CLUSTER);
  vi.stubEnv(
    WAKE_SERVICES_ENV,
    JSON.stringify(Object.fromEntries(WAKE_SERVICE_NAMES.map((s) => [s, ecsNameOf(s)]))),
  );
  vi.spyOn(ECSClient.prototype, 'send').mockImplementation((async (command: unknown) => {
    const { input } = command as { input: Record<string, unknown> };
    world.commands.push({ name: (command as object).constructor.name, input: { ...input } });
    return ecsAnswer(command);
  }) as never);

  for (const level of ['info', 'warn', 'log', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      const line = args
        .map((a) =>
          typeof a === 'string' ? a : a instanceof Error ? a.message : JSON.stringify(a),
        )
        .join(' ');
      world.rawLines.push(line);
      if (line.startsWith('{"event":"service_wake"')) world.logs.push(JSON.parse(line));
    });
  }

  const inner = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    const { service, kind } = classify(url);
    const up = awakeSet();
    world.requests.push({
      url: href,
      method: init?.method ?? 'GET',
      service,
      kind,
      awake: up,
      at: Date.now(),
    });
    // A sleeping service answers nothing at all: the transport fails, as undici does.
    if (service && !up.has(service)) throw new TypeError('fetch failed');
    if (kind === 'health') {
      return new Response(JSON.stringify({ status: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return inner(input as never, init);
  });
}

/** Drive the clock until `until` holds — a background wake no caller awaits. */
export async function driveUntil(until: () => boolean, opts?: { realPauseMs?: number }) {
  let done = false;
  const poll = async (): Promise<void> => {
    while (!until()) await new Promise((resolve) => setTimeout(resolve, 50));
    done = true;
  };
  await drive(poll(), opts);
  return done;
}

/** Clear what a case's setup recorded, so its assertions read only its own act. */
export function clearRecords(): void {
  world.commands = [];
  world.requests = [];
  world.logs = [];
}

/** Forget the wake's process memory, as a fresh process would. */
export function forgetWakeMemory(): void {
  resetServiceWakeForTests();
  resetServiceWakeHoldForTests();
}

/** Virtual time from `start`: timers and `Date` only. */
export function useVirtualTime(start = '2026-12-08T09:00:00.000Z'): void {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    now: new Date(start),
  });
}

/**
 * Settle `work` under virtual time: advance the clock `stepMs` at a time, with a
 * real `realPauseMs` pause between steps so real database I/O completes in a
 * sliver of virtual time — a transaction open across many steps would otherwise
 * outlive its own (faked) timeout. A caller whose work opens long transactions
 * passes a longer pause. Stops at `maxVirtualMs` and rejects then, so a case
 * that hangs fails instead of timing out.
 */
export async function drive<T>(
  work: Promise<T>,
  { stepMs = 50, realPauseMs = 1, maxVirtualMs = 200_000 } = {},
): Promise<T> {
  let done = false;
  const settled = work.finally(() => {
    done = true;
  });
  settled.catch(() => undefined);
  for (let elapsed = 0; !done; elapsed += stepMs) {
    if (elapsed > maxVirtualMs) throw new Error(`still pending after ${maxVirtualMs} virtual ms`);
    await new Promise((resolve) => realSetTimeout(resolve, realPauseMs));
    if (!done) await vi.advanceTimersByTimeAsync(stepMs);
  }
  return settled;
}

/** Settle `work` and answer its rejection, or fail when it resolved. */
export async function driveToError(
  work: Promise<unknown>,
  opts?: { stepMs?: number; realPauseMs?: number; maxVirtualMs?: number },
) {
  try {
    await drive(work, opts);
  } catch (err) {
    return err;
  }
  throw new Error('expected the work to reject, and it resolved');
}
