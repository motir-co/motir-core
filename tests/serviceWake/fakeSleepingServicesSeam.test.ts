import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher, type Dispatcher } from 'undici';
import {
  createEcsServiceWakeRepository,
  setEcsServiceWakeRepositoryOverrideForTests,
  type EcsServiceWakeRepository,
} from '@/lib/awsServices/ecsServiceWakeRepository';
import {
  createEpochTracker,
  setWakeMemoryEpochForTests,
  wakeMemoryEpoch,
} from '@/lib/serviceWake/memoryEpoch';
import {
  createServiceWake,
  WAKE_SERVICE_NAMES,
  WAKE_SERVICES_ENV,
} from '@/lib/services/serviceWakeService';
import { resetServiceWakeHoldForTests, wakeAndHold } from '@/lib/services/serviceWakeHoldService';
import {
  answersNow,
  createFakeSleepingEcs,
  fakeSleepingEcsName,
  installFakeSleepingServicesSeam,
  interceptFakeSleepingHealth,
  readFakeSleepingState,
  updateFakeSleepingState,
  type FakeSleepingService,
} from '@/lib/test-fake-sleeping-services';
import { E2E_MOCK_SEAMS } from '@/lib/test-mock-seams';
import {
  FAKE_SLEEPING_SERVICE_NAMES,
  FAKE_SLEEPING_STATE_PATH,
  FAKE_SLEEPING_WAKE_MAP,
} from '../e2e/_helpers/fake-sleeping-const';

// THE FAKE SLEEPING SERVICES (Story MOTIR-12567 · MOTIR-12669) — the acceptance
// lane's file-backed stand-in for the nine services that sleep, and the two
// test-only doors it opens in production code: the ECS leaf's lane override and
// the wake memory's epoch. The first block is the safety claim: with nothing
// installed, every production path behaves as before.

const ROOT = join(__dirname, '..', '..');
const NOW = 1_800_000_000_000;

let dir: string;
let path: string;

const sleeping = (over: Partial<FakeSleepingService> = {}): FakeSleepingService => ({
  desired: 0,
  answersAfterMs: 5_000,
  neverAnswers: false,
  raisedAt: null,
  raises: 0,
  firstAnsweredAt: null,
  ...over,
});

const writeState = (services: Record<string, FakeSleepingService>, epoch = 0) =>
  writeFileSync(path, JSON.stringify({ epoch, services }));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fake-sleeping-'));
  path = join(dir, 'state.json');
});

afterEach(() => {
  setEcsServiceWakeRepositoryOverrideForTests(null);
  setWakeMemoryEpochForTests(null);
  resetServiceWakeHoldForTests();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('with nothing installed, production is unchanged', () => {
  it('the epoch reads null and never moves', () => {
    expect(wakeMemoryEpoch()).toBeNull();
    const tracker = createEpochTracker();
    expect(tracker.moved()).toBe(false);
    expect(tracker.moved()).toBe(false);
  });

  it('the seam installs nothing without its path', async () => {
    vi.stubEnv('MOTIR_FAKE_SLEEPING_PATH', '');
    const agent = new MockAgent();
    expect(await installFakeSleepingServicesSeam(agent)).toBe(false);
    expect(wakeMemoryEpoch()).toBeNull();
  });

  it('the seam table turns it on only where its path is set, like the fake AWS', () => {
    const seam = E2E_MOCK_SEAMS.find((s) => s.flag === 'MOTIR_FAKE_SLEEPING_PATH')!;
    expect(seam).toBeDefined();
    vi.stubEnv('MOTIR_FAKE_SLEEPING_PATH', '  ');
    expect(seam.active!()).toBe(false);
    vi.stubEnv('MOTIR_FAKE_SLEEPING_PATH', path);
    expect(seam.active!()).toBe(true);
  });
});

describe('the lane wiring', () => {
  it('names the same nine services the wake does, mapped to the seam’s ECS names', () => {
    expect([...FAKE_SLEEPING_SERVICE_NAMES]).toEqual([...WAKE_SERVICE_NAMES]);
    expect(JSON.parse(FAKE_SLEEPING_WAKE_MAP)).toEqual(
      Object.fromEntries(WAKE_SERVICE_NAMES.map((n) => [n, fakeSleepingEcsName(n)])),
    );
    expect(FAKE_SLEEPING_STATE_PATH).toMatch(/^\/.*\.fake-sleeping-services\.json$/);
  });

  it('hands the web server the map and the path, and the job worker neither', () => {
    const config = readFileSync(join(ROOT, 'playwright.acceptance.config.ts'), 'utf8');
    expect(config).toMatch(/MOTIR_WAKE_SERVICES: FAKE_SLEEPING_WAKE_MAP,/);
    expect(config).toMatch(/MOTIR_FAKE_SLEEPING_PATH: FAKE_SLEEPING_STATE_PATH,/);
    // Not on the runner, whose environment the worker inherits.
    expect(config).not.toMatch(/process\.env\['MOTIR_FAKE_SLEEPING_PATH'\]/);
    expect(config).not.toMatch(/process\.env\['MOTIR_WAKE_SERVICES'\]/);
    const worker = readFileSync(join(ROOT, 'tests/e2e/_helpers/job-worker-process.ts'), 'utf8');
    expect(worker).not.toMatch(/MOTIR_FAKE_SLEEPING_PATH|MOTIR_WAKE_SERVICES/);
  });
});

describe('the state file', () => {
  it('reads empty when absent or unreadable', () => {
    expect(readFakeSleepingState(path)).toEqual({ epoch: 0, services: {} });
    writeFileSync(path, '{ half a fi');
    expect(readFakeSleepingState(path)).toEqual({ epoch: 0, services: {} });
  });

  it('is replaced whole, leaving no sibling behind', () => {
    updateFakeSleepingState(path, (s) => {
      s.epoch = 3;
      s.services.relay = sleeping();
    });
    expect(readFakeSleepingState(path)).toEqual({ epoch: 3, services: { relay: sleeping() } });
    expect(readFileSync(path, 'utf8')).toContain('"epoch": 3');
  });

  it('a service answers when unnamed, or raised, past its delay and not switched off', () => {
    expect(answersNow(undefined, NOW)).toBe(true);
    expect(answersNow(sleeping(), NOW)).toBe(false);
    expect(answersNow(sleeping({ desired: 1, raisedAt: NOW - 4_999 }), NOW)).toBe(false);
    expect(answersNow(sleeping({ desired: 1, raisedAt: NOW - 5_000 }), NOW)).toBe(true);
    expect(answersNow(sleeping({ desired: 1, raisedAt: null }), NOW)).toBe(true);
    expect(
      answersNow(sleeping({ desired: 1, raisedAt: NOW - 60_000, neverAnswers: true }), NOW),
    ).toBe(false);
  });
});

describe('the fake ECS', () => {
  const now = vi.fn(() => NOW);
  const ecs = () => createFakeSleepingEcs(path, WAKE_SERVICE_NAMES, now);

  it('describes an unnamed service awake at 1 and a name outside the map as missing', async () => {
    expect(await ecs().describeService('c', 'fake-gateway')).toEqual({
      status: 'ACTIVE',
      desiredCount: 1,
      runningCount: 1,
      pendingCount: 0,
    });
    expect(await ecs().describeService('c', 'web')).toBeNull();
    expect(await ecs().listRunningTasks('c', 'web')).toEqual([]);
    await expect(ecs().raiseToOne('c', 'web')).rejects.toThrow(/no service web/);
  });

  it('raises a sleeping service 0 → 1 once, then reports a healthy task after its delay', async () => {
    writeState({ 'codegraph-api': sleeping() });
    expect(await ecs().describeService('c', 'fake-codegraph-api')).toMatchObject({
      desiredCount: 0,
      runningCount: 0,
    });
    expect(await ecs().listRunningTasks('c', 'fake-codegraph-api')).toEqual([]);

    await ecs().raiseToOne('c', 'fake-codegraph-api');
    expect(readFakeSleepingState(path).services['codegraph-api']).toMatchObject({
      desired: 1,
      raisedAt: NOW,
      raises: 1,
    });
    expect(await ecs().listRunningTasks('c', 'fake-codegraph-api')).toEqual([
      { lastStatus: 'PENDING', healthStatus: 'UNKNOWN', startedAt: null },
    ]);

    now.mockReturnValue(NOW + 5_000);
    expect(await ecs().listRunningTasks('c', 'fake-codegraph-api')).toEqual([
      { lastStatus: 'RUNNING', healthStatus: 'HEALTHY', startedAt: new Date(NOW + 5_000) },
    ]);
    expect(readFakeSleepingState(path).services['codegraph-api']!.firstAnsweredAt).toBe(
      NOW + 5_000,
    );

    // A second raise of a service already at 1 keeps its raise time.
    now.mockReturnValue(NOW + 9_000);
    await ecs().raiseToOne('c', 'fake-codegraph-api');
    expect(readFakeSleepingState(path).services['codegraph-api']).toMatchObject({
      raisedAt: NOW,
      raises: 2,
      firstAnsweredAt: NOW + 5_000,
    });
  });

  it('records a raise of a service the spec never named', async () => {
    await ecs().raiseToOne('c', 'fake-planning');
    expect(readFakeSleepingState(path).services.planning).toMatchObject({
      desired: 1,
      raisedAt: null,
      raises: 1,
    });
  });
});

describe('the health probes', () => {
  let original: Dispatcher;
  beforeEach(() => {
    original = getGlobalDispatcher();
  });
  afterEach(() => setGlobalDispatcher(original));

  it('answer 503 while a service sleeps and 200 once it answers, stamping the first answer', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    let clock = NOW;
    writeState({ relay: sleeping({ answersAfterMs: 2_000 }) });
    interceptFakeSleepingHealth(
      agent,
      path,
      [
        { service: 'relay', url: 'http://relay.test:3291/healthz' },
        { service: 'conversation', url: 'http://ai.test/health' },
      ],
      () => clock,
    );

    expect((await fetch('http://relay.test:3291/healthz')).status).toBe(503);
    updateFakeSleepingState(path, (s) => {
      s.services.relay!.desired = 1;
      s.services.relay!.raisedAt = NOW;
    });
    expect((await fetch('http://relay.test:3291/healthz?probe=1')).status).toBe(503);
    clock = NOW + 2_000;
    expect((await fetch('http://relay.test:3291/healthz')).status).toBe(200);
    expect(readFakeSleepingState(path).services.relay!.firstAnsweredAt).toBe(NOW + 2_000);
    // An unnamed service answers, and stamps nothing.
    expect((await fetch('http://ai.test/health')).status).toBe(200);
    expect(readFakeSleepingState(path).services.conversation).toBeUndefined();
  });
});

describe('installed, the real wake and hold run against the file', () => {
  let original: Dispatcher;
  beforeEach(() => {
    original = getGlobalDispatcher();
  });
  afterEach(() => setGlobalDispatcher(original));

  it('the ECS leaf defers to the lane override on every call, and the epoch reads the file', async () => {
    vi.stubEnv('MOTIR_FAKE_SLEEPING_PATH', path);
    vi.stubEnv('MOTIR_AI_URL', 'http://motir-ai.fake.test');
    const agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    const leaf = createEcsServiceWakeRepository();
    expect(await installFakeSleepingServicesSeam(agent)).toBe(true);

    writeState({ conversation: sleeping({ answersAfterMs: 0 }) }, 7);
    expect(wakeMemoryEpoch()).toBe(7);
    expect(await leaf.describeService('c', 'fake-conversation')).toMatchObject({
      desiredCount: 0,
    });
    await leaf.raiseToOne('c', 'fake-conversation');
    expect(await leaf.listRunningTasks('c', 'fake-conversation')).toEqual([
      expect.objectContaining({ lastStatus: 'RUNNING', healthStatus: 'HEALTHY' }),
    ]);
    // The hold's probe of conversation reaches the intercept at its real URL.
    expect((await fetch('http://motir-ai.fake.test/health')).status).toBe(200);
  });

  it('the wake service forgets a known-awake service when the epoch moves', async () => {
    let epoch = 1;
    setWakeMemoryEpochForTests(() => epoch);
    const repository: EcsServiceWakeRepository = {
      describeService: vi.fn(async () => ({
        status: 'ACTIVE',
        desiredCount: 1,
        runningCount: 1,
        pendingCount: 0,
      })),
      listRunningTasks: vi.fn(async () => []),
      raiseToOne: vi.fn(async () => undefined),
    };
    const env = {
      MOTIR_ECS_CLUSTER: 'c',
      [WAKE_SERVICES_ENV]: JSON.stringify({ relay: 'fake-relay' }),
    };
    const wake = createServiceWake({ repository, env: () => env });

    await wake.wakeServices('t', ['relay']);
    await wake.wakeServices('t', ['relay']);
    expect(repository.describeService).toHaveBeenCalledTimes(1);

    epoch = 2;
    await wake.wakeServices('t', ['relay']);
    expect(repository.describeService).toHaveBeenCalledTimes(2);
  });

  it('the hold forgets an answer when the epoch moves', async () => {
    let epoch = 1;
    setWakeMemoryEpochForTests(() => epoch);
    const fetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const deps = {
      fetch,
      raise: async () => ({
        trigger: 't',
        services: [
          {
            service: 'relay' as const,
            via: 'requested' as const,
            ecsServiceName: 'fake-relay',
            outcome: 'already_desired' as const,
          },
        ],
      }),
      log: { info: () => {}, warn: () => {} },
    };
    vi.stubEnv('MOTIR_RELAY_URL', 'ws://relay.test:3291/v1/terminal');

    await wakeAndHold('t', ['relay'], deps);
    await wakeAndHold('t', ['relay'], deps);
    expect(fetch).toHaveBeenCalledTimes(1);

    epoch = 2;
    await wakeAndHold('t', ['relay'], deps);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
