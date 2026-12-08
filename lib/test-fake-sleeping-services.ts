// THE FAKE SLEEPING SERVICES — the acceptance lane's stand-in for the nine
// services that sleep at 0 tasks (Story MOTIR-12567 · MOTIR-12669).
//
// The lane runs no ECS and no service that sleeps, and a browser cannot reach an
// in-process stub. So the REAL wake service and hold
// (`lib/services/serviceWakeService.ts`, `lib/services/serviceWakeHoldService.ts`)
// run in the web server against ONE state file the spec writes and this seam
// answers from, through the two doors the wake leaves the process by:
//
// - THE ECS LEAF (`lib/awsServices/ecsServiceWakeRepository.ts`): its lane
//   override reads a service's desired count, raises it 0 → 1 (stamping when),
//   and lists a RUNNING HEALTHY task once the service answers — the hold's read
//   for the code-graph API, which core has no origin for.
// - THE HEALTH PROBES (`lib/serviceWake/healthTargets.ts`): every `http` target
//   whose origin this install sets is intercepted on the shared MockAgent at the
//   exact URL the hold probes — 200 while the service answers, 503 (a load
//   balancer with no target) while it does not.
//
// A service ANSWERS when the file does not name it (every other spec in the lane
// never writes it, so the wake is invisible to them), or when it is at desired 1,
// is not switched to never answer, and its `answersAfterMs` has passed since its
// raise. The first answer is stamped (`firstAnsweredAt`), which is how a spec
// tells WHEN a sleeping service started answering.
//
// THE FILE IS REPLACED WHOLE (`replaceFixtureFileSync`), so no process reads half
// of it, and it carries an `epoch` the seam hands the wake through
// `lib/serviceWake/memoryEpoch.ts`: a spec that puts a service back to sleep bumps
// it, and every route bundle drops its minute of "known awake" and "answered".
//
// ⚠️ WEB SERVER ONLY. The lane hands this file's path to the web server alone
// (`playwright.acceptance.config.ts`'s `APP_SERVER_ENV`, never the runner's own
// environment), so the job worker — which gets neither the path nor the wake map —
// installs nothing and wakes nothing. Every wake the acceptance spec drives runs
// in a route handler.

import type { EcsServiceWakeRepository } from '@/lib/awsServices/ecsServiceWakeRepository';
import type { WakeServiceName } from '@/lib/services/serviceWakeService';
import { readFixtureFileSync, replaceFixtureFileSync } from '@/lib/test-fixture-file';
import type { MockAgent } from 'undici';

/** The variable the lane hands the web server this seam's state file in. */
export const FAKE_SLEEPING_PATH_ENV_VAR = 'MOTIR_FAKE_SLEEPING_PATH';

/** The ECS service name the lane's wake map gives each logical service. */
export const fakeSleepingEcsName = (service: WakeServiceName): string => `fake-${service}`;

/** One service as the spec sets it and the seam records it. */
export interface FakeSleepingService {
  /** ECS's desired count: 0 asleep, 1 raised. */
  desired: number;
  /** How long after its raise the service starts answering. */
  answersAfterMs: number;
  /** While true the service never answers, raised or not. */
  neverAnswers: boolean;
  /** When the wake raised it 0 → 1 (epoch ms), or null while it has not been. */
  raisedAt: number | null;
  /** How many raises it received. */
  raises: number;
  /** When a probe or task read first found it answering (epoch ms), or null. */
  firstAnsweredAt: number | null;
}

export interface FakeSleepingState {
  /** Bumped by the spec to make every route bundle forget its wake memory. */
  epoch: number;
  services: Partial<Record<WakeServiceName, FakeSleepingService>>;
}

const EMPTY: FakeSleepingState = { epoch: 0, services: {} };

/** The state file's path in this process, or null when the seam is off. */
export function fakeSleepingPath(): string | null {
  return process.env[FAKE_SLEEPING_PATH_ENV_VAR]?.trim() || null;
}

/** The state, or the empty state when the file is absent or unreadable. */
export function readFakeSleepingState(path: string): FakeSleepingState {
  try {
    const parsed = JSON.parse(readFixtureFileSync(path)) as Partial<FakeSleepingState>;
    return { epoch: parsed.epoch ?? 0, services: parsed.services ?? {} };
  } catch {
    return { ...EMPTY, services: {} };
  }
}

/** Read, change and replace the state whole. */
export function updateFakeSleepingState(
  path: string,
  change: (state: FakeSleepingState) => void,
): FakeSleepingState {
  const state = readFakeSleepingState(path);
  change(state);
  replaceFixtureFileSync(path, JSON.stringify(state, null, 2));
  return state;
}

/** Whether a service answers at `now`. An unnamed service always does. */
export function answersNow(service: FakeSleepingService | undefined, now: number): boolean {
  if (!service) return true;
  if (service.neverAnswers || service.desired < 1) return false;
  return service.raisedAt === null || now - service.raisedAt >= service.answersAfterMs;
}

/** Answer whether `name` answers now, stamping its first answer. */
function checkAnswers(path: string, name: WakeServiceName, now: number): boolean {
  const state = readFakeSleepingState(path);
  const service = state.services[name];
  if (!answersNow(service, now)) return false;
  if (service && service.firstAnsweredAt === null) {
    updateFakeSleepingState(path, (s) => {
      const fresh = s.services[name];
      if (fresh && fresh.firstAnsweredAt === null) fresh.firstAnsweredAt = now;
    });
  }
  return true;
}

/** The logical name the lane's wake map gives `ecsName`, or null for a name it does not. */
function logicalNameOf(ecsName: string, names: readonly WakeServiceName[]): WakeServiceName | null {
  return names.find((name) => fakeSleepingEcsName(name) === ecsName) ?? null;
}

/** The wake leaf, answered from the state file. */
export function createFakeSleepingEcs(
  path: string,
  names: readonly WakeServiceName[],
  now: () => number = () => Date.now(),
): EcsServiceWakeRepository {
  return {
    async describeService(_cluster, ecsName) {
      const name = logicalNameOf(ecsName, names);
      if (!name) return null;
      const service = readFakeSleepingState(path).services[name];
      const desired = service ? service.desired : 1;
      return {
        status: 'ACTIVE',
        desiredCount: desired,
        runningCount: answersNow(service, now()) ? desired : 0,
        pendingCount: 0,
      };
    },
    async listRunningTasks(_cluster, ecsName) {
      const name = logicalNameOf(ecsName, names);
      if (!name) return [];
      const service = readFakeSleepingState(path).services[name];
      if (service && service.desired < 1) return [];
      const answering = checkAnswers(path, name, now());
      return [
        {
          lastStatus: answering ? 'RUNNING' : 'PENDING',
          healthStatus: answering ? 'HEALTHY' : 'UNKNOWN',
          startedAt: answering ? new Date(now()) : null,
        },
      ];
    },
    async raiseToOne(_cluster, ecsName) {
      const name = logicalNameOf(ecsName, names);
      if (!name) throw new Error(`the lane's fake ECS has no service ${ecsName}`);
      updateFakeSleepingState(path, (state) => {
        const service = state.services[name];
        // A service the spec never named is awake at 1 already; the wake never
        // raises one, but a raise of it is recorded rather than lost.
        const record: FakeSleepingService = service ?? {
          desired: 1,
          answersAfterMs: 0,
          neverAnswers: false,
          raisedAt: null,
          raises: 0,
          firstAnsweredAt: null,
        };
        if (record.desired < 1) record.raisedAt = now();
        record.desired = 1;
        record.raises += 1;
        state.services[name] = record;
      });
    },
  };
}

/**
 * Intercept each health URL the hold probes, on the shared agent. A target whose
 * origin this install does not set is skipped: the hold does not wait on it.
 */
export function interceptFakeSleepingHealth(
  agent: MockAgent,
  path: string,
  targets: readonly { service: WakeServiceName; url: string }[],
  now: () => number = () => Date.now(),
): void {
  for (const { service, url } of targets) {
    const target = new URL(url);
    agent
      .get(target.origin)
      .intercept({ path: (p) => p.split('?')[0] === target.pathname, method: 'GET' })
      .reply(() =>
        checkAnswers(path, service, now())
          ? { statusCode: 200, data: 'ok' }
          : { statusCode: 503, data: 'no healthy target' },
      )
      .persist();
  }
}

/**
 * Install the seam in THIS process: the wake leaf, the health probes and the
 * memory epoch all read the state file. Answers whether it installed — false,
 * and nothing touched, with the path unset.
 */
export async function installFakeSleepingServicesSeam(agent: MockAgent): Promise<boolean> {
  const path = fakeSleepingPath();
  if (!path) return false;
  const [{ setEcsServiceWakeRepositoryOverrideForTests }, { setWakeMemoryEpochForTests }] =
    await Promise.all([
      import('@/lib/awsServices/ecsServiceWakeRepository'),
      import('@/lib/serviceWake/memoryEpoch'),
    ]);
  const { HEALTH_TARGETS } = await import('@/lib/serviceWake/healthTargets');
  const { WAKE_SERVICE_NAMES } = await import('@/lib/services/serviceWakeService');

  setEcsServiceWakeRepositoryOverrideForTests(createFakeSleepingEcs(path, WAKE_SERVICE_NAMES));
  setWakeMemoryEpochForTests(() => readFakeSleepingState(path).epoch);

  const targets: { service: WakeServiceName; url: string }[] = [];
  for (const service of WAKE_SERVICE_NAMES) {
    const target = HEALTH_TARGETS[service];
    if (target.kind !== 'http') continue;
    try {
      targets.push({ service, url: target.url() });
    } catch {
      // Its origin is unset on this install, so the hold never probes it.
    }
  }
  interceptFakeSleepingHealth(agent, path, targets);
  return true;
}
