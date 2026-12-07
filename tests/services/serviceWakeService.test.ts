import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EcsServiceWakeRead,
  EcsServiceWakeRepository,
} from '@/lib/awsServices/ecsServiceWakeRepository';
import {
  createServiceWake,
  KNOWN_AWAKE_MS,
  readWakeConfig,
  resetServiceWakeForTests,
  WAKE_COMPANIONS,
  WAKE_SERVICE_NAMES,
  WAKE_SERVICES_ENV,
  wakeServices,
  type ServiceWake,
  type WakeServiceName,
} from '@/lib/services/serviceWakeService';
import { stripComments } from '../helpers/importGraph';

// THE SERVICE WAKE (MOTIR-12657). Driven over a fake leaf, a fake clock and an
// injected environment — the seam `createServiceWake` exposes, as the Services
// page's tests drive its reader. Each `describe` block is one acceptance
// criterion of the card.

const CLUSTER = 'motir-core';
const MAP: Record<WakeServiceName, string> = {
  relay: 'motir-core-relay',
  conversation: 'motir-ai-conversation',
  planning: 'motir-ai-planning',
  gateway: 'motir-gateway',
  'gateway-run': 'motir-gateway-run',
  'gateway-app': 'motir-gateway-app',
  'codegraph-api': 'motir-codegraph-v2',
  'codegraph-worker': 'motir-codegraph-worker',
  'precise-worker': 'motir-codegraph-precise-worker',
};

function envOf(map: unknown = MAP, cluster: string | undefined = CLUSTER) {
  return {
    MOTIR_ECS_CLUSTER: cluster,
    [WAKE_SERVICES_ENV]: typeof map === 'string' ? map : JSON.stringify(map),
  };
}

/** A fake leaf: each ECS service's state, and every call it was sent. */
class FakeEcs implements EcsServiceWakeRepository {
  readonly state = new Map<string, EcsServiceWakeRead | Error | null>();
  readonly raiseFailures = new Map<string, Error>();
  readonly describes: string[] = [];
  readonly raises: string[] = [];
  /** When set, each call waits on it — so concurrent callers overlap. */
  gate: Promise<void> | null = null;

  set(name: string, desiredCount: number, status = 'ACTIVE') {
    this.state.set(name, { status, desiredCount, runningCount: 0, pendingCount: 0 });
  }

  async describeService(cluster: string, service: string) {
    expect(cluster).toBe(CLUSTER);
    this.describes.push(service);
    if (this.gate) await this.gate;
    const read = this.state.get(service);
    if (read instanceof Error) throw read;
    return read === undefined ? null : read;
  }

  listRunningTasks(): Promise<never[]> {
    throw new Error('the wake service never reads tasks');
  }

  async raiseToOne(cluster: string, service: string) {
    expect(cluster).toBe(CLUSTER);
    this.raises.push(service);
    if (this.gate) await this.gate;
    const failure = this.raiseFailures.get(service);
    if (failure) throw failure;
    const read = this.state.get(service);
    if (read && !(read instanceof Error)) this.state.set(service, { ...read, desiredCount: 1 });
  }

  get calls() {
    return this.describes.length + this.raises.length;
  }
}

let ecs: FakeEcs;
let clock: number;
let env: Record<string, string | undefined>;
let svc: ServiceWake;

beforeEach(() => {
  ecs = new FakeEcs();
  clock = 1_000_000;
  env = envOf();
  svc = createServiceWake({ repository: ecs, now: () => clock, env: () => env });
});

const outcomeOf = (report: Awaited<ReturnType<ServiceWake['wakeServices']>>, name: string) =>
  report.services.find((r) => r.service === name);

describe('a service at desired 0 is raised to 1; at 1 or more it is left alone', () => {
  it('raises a service read at 0 with exactly one raise, and reports it raised', async () => {
    ecs.set('motir-core-relay', 0);
    const report = await svc.wakeServices('terminal', ['relay']);
    expect(report).toEqual({
      trigger: 'terminal',
      services: [
        {
          service: 'relay',
          via: 'requested',
          ecsServiceName: 'motir-core-relay',
          outcome: 'raised',
        },
      ],
    });
    expect(ecs.describes).toEqual(['motir-core-relay']);
    expect(ecs.raises).toEqual(['motir-core-relay']);
  });

  it.each([1, 2, 10])('sends no raise for a service read at desired %i', async (desired) => {
    ecs.set('motir-core-relay', desired);
    const report = await svc.wakeServices('terminal', ['relay']);
    expect(outcomeOf(report, 'relay')?.outcome).toBe('already_desired');
    expect(ecs.raises).toEqual([]);
  });
});

describe('twenty concurrent wakes collapse; the known-awake window skips AWS', () => {
  it('twenty concurrent calls cause one describe and one raise and share one outcome', async () => {
    ecs.set('motir-ai-planning', 0);
    ecs.set('motir-gateway', 1);
    ecs.set('motir-codegraph-v2', 1);
    let open!: () => void;
    ecs.gate = new Promise((resolve) => (open = resolve));
    const calls = Array.from({ length: 20 }, () => svc.wakeServices('plan job', ['planning']));
    open();
    const reports = await Promise.all(calls);
    expect(ecs.describes.filter((s) => s === 'motir-ai-planning')).toHaveLength(1);
    expect(ecs.raises).toEqual(['motir-ai-planning']);
    expect(new Set(reports.map((r) => outcomeOf(r, 'planning')?.outcome))).toEqual(
      new Set(['raised']),
    );
  });

  it('makes no call inside the window and describes again once it has passed', async () => {
    ecs.set('motir-core-relay', 0);
    await svc.wakeServices('terminal', ['relay']);
    const before = ecs.calls;

    clock += KNOWN_AWAKE_MS - 1;
    const cached = await svc.wakeServices('terminal', ['relay']);
    expect(outcomeOf(cached, 'relay')?.outcome).toBe('already_desired');
    expect(ecs.calls).toBe(before);

    clock += 1;
    ecs.set('motir-core-relay', 0); // scaled in meanwhile
    const again = await svc.wakeServices('terminal', ['relay']);
    expect(outcomeOf(again, 'relay')?.outcome).toBe('raised');
    expect(ecs.describes).toEqual(['motir-core-relay', 'motir-core-relay']);
  });

  it('caches a service read already desired, as well as one it raised', async () => {
    ecs.set('motir-core-relay', 3);
    await svc.wakeServices('terminal', ['relay']);
    await svc.wakeServices('terminal', ['relay']);
    expect(ecs.describes).toHaveLength(1);
  });

  it('reset forgets the window', async () => {
    ecs.set('motir-core-relay', 1);
    await svc.wakeServices('terminal', ['relay']);
    svc.reset();
    await svc.wakeServices('terminal', ['relay']);
    expect(ecs.describes).toHaveLength(2);
  });
});

describe('a failed wake is a value, is not cached, and is the next call retried', () => {
  it('a describe that throws yields failed with its reason, and the next call retries', async () => {
    ecs.state.set('motir-core-relay', new Error('ThrottlingException'));
    const report = await svc.wakeServices('terminal', ['relay']);
    expect(outcomeOf(report, 'relay')).toMatchObject({
      outcome: 'failed',
      reason: 'ThrottlingException',
    });
    ecs.set('motir-core-relay', 0);
    const retry = await svc.wakeServices('terminal', ['relay']);
    expect(outcomeOf(retry, 'relay')?.outcome).toBe('raised');
    expect(ecs.describes).toHaveLength(2);
  });

  it('a raise that throws yields failed, and is not cached', async () => {
    ecs.set('motir-core-relay', 0);
    ecs.raiseFailures.set('motir-core-relay', new Error('AccessDeniedException'));
    const report = await svc.wakeServices('terminal', ['relay']);
    expect(outcomeOf(report, 'relay')).toMatchObject({
      outcome: 'failed',
      reason: 'AccessDeniedException',
    });
    await svc.wakeServices('terminal', ['relay']);
    expect(ecs.raises).toHaveLength(2);
  });

  it('a thrown non-Error is reported by its text', async () => {
    ecs.describeService = () => Promise.reject('boom' as unknown as Error);
    const report = await svc.wakeServices('terminal', ['relay']);
    expect(outcomeOf(report, 'relay')).toMatchObject({ outcome: 'failed', reason: 'boom' });
  });

  it('a service ECS reports missing yields failed', async () => {
    const report = await svc.wakeServices('terminal', ['relay']);
    expect(outcomeOf(report, 'relay')).toMatchObject({
      outcome: 'failed',
      reason: 'ECS has no service motir-core-relay in motir-core',
    });
  });

  it('a service that is not ACTIVE is never raised and yields failed', async () => {
    ecs.set('motir-core-relay', 0, 'DRAINING');
    const report = await svc.wakeServices('terminal', ['relay']);
    expect(outcomeOf(report, 'relay')).toMatchObject({
      outcome: 'failed',
      reason: 'motir-core-relay is DRAINING, not ACTIVE',
    });
    expect(ecs.raises).toEqual([]);
  });

  it('callers collapsed onto a failure share it, and the next call retries', async () => {
    ecs.state.set('motir-core-relay', new Error('ServerException'));
    let open!: () => void;
    ecs.gate = new Promise((resolve) => (open = resolve));
    const calls = Array.from({ length: 5 }, () => svc.wakeServices('terminal', ['relay']));
    open();
    const reports = await Promise.all(calls);
    expect(ecs.describes).toHaveLength(1);
    for (const report of reports) {
      expect(outcomeOf(report, 'relay')).toMatchObject({
        outcome: 'failed',
        reason: 'ServerException',
      });
    }
    ecs.gate = null;
    await svc.wakeServices('terminal', ['relay']);
    expect(ecs.describes).toHaveLength(2);
  });

  it("one service's failure does not change another's result", async () => {
    ecs.state.set('motir-core-relay', new Error('ThrottlingException'));
    ecs.set('motir-gateway-run', 0);
    const report = await svc.wakeServices('hosted run', ['relay', 'gateway-run']);
    expect(outcomeOf(report, 'relay')?.outcome).toBe('failed');
    expect(outcomeOf(report, 'gateway-run')?.outcome).toBe('raised');
  });
});

describe('companions are woken on every call', () => {
  it('the table: conversation → gateway; planning → gateway, codegraph-api; no other', () => {
    expect(WAKE_COMPANIONS).toEqual({
      conversation: ['gateway'],
      planning: ['gateway', 'codegraph-api'],
    });
  });

  it('waking conversation also evaluates the gateway, marked companion', async () => {
    ecs.set('motir-ai-conversation', 0);
    ecs.set('motir-gateway', 0);
    const report = await svc.wakeServices('plan screen', ['conversation']);
    expect(report.services).toEqual([
      {
        service: 'conversation',
        via: 'requested',
        ecsServiceName: 'motir-ai-conversation',
        outcome: 'raised',
      },
      { service: 'gateway', via: 'companion', ecsServiceName: 'motir-gateway', outcome: 'raised' },
    ]);
  });

  it('waking planning also evaluates the gateway and codegraph-api', async () => {
    ecs.set('motir-ai-planning', 1);
    ecs.set('motir-gateway', 1);
    ecs.set('motir-codegraph-v2', 0);
    const report = await svc.wakeServices('plan job', ['planning']);
    expect(report.services.map((r) => [r.service, r.via, r.outcome])).toEqual([
      ['planning', 'requested', 'already_desired'],
      ['gateway', 'companion', 'already_desired'],
      ['codegraph-api', 'companion', 'raised'],
    ]);
  });

  it.each(WAKE_SERVICE_NAMES.filter((n) => n !== 'conversation' && n !== 'planning'))(
    '%s has no companions',
    async (name) => {
      ecs.set(MAP[name], 1);
      const report = await svc.wakeServices('t', [name]);
      expect(report.services.map((r) => r.service)).toEqual([name]);
    },
  );

  it('a companion already requested appears once, as requested; duplicates collapse', async () => {
    for (const name of Object.values(MAP)) ecs.set(name, 1);
    const report = await svc.wakeServices('t', ['gateway', 'planning', 'conversation', 'planning']);
    expect(report.services.map((r) => [r.service, r.via])).toEqual([
      ['gateway', 'requested'],
      ['planning', 'requested'],
      ['conversation', 'requested'],
      ['codegraph-api', 'companion'],
    ]);
  });

  it("a cached primary's companion is still evaluated, through its own window", async () => {
    ecs.set('motir-ai-conversation', 1);
    ecs.set('motir-gateway', 1);
    // The gateway's window opens at t0; conversation's at t0 + 30 s (the gateway
    // is still fresh then, so that call describes conversation alone).
    await svc.wakeServices('gateway alone', ['gateway']);
    clock += 30_000;
    await svc.wakeServices('plan screen', ['conversation']);
    expect(ecs.describes).toEqual(['motir-gateway', 'motir-ai-conversation']);
    clock += 40_000; // gateway's window (opened at t0) passed; conversation's (t0+30s) did not
    ecs.describes.length = 0;
    ecs.set('motir-gateway', 0);
    const report = await svc.wakeServices('plan screen', ['conversation']);
    expect(ecs.describes).toEqual(['motir-gateway']);
    expect(report.services).toEqual([
      {
        service: 'conversation',
        via: 'requested',
        ecsServiceName: 'motir-ai-conversation',
        outcome: 'already_desired',
      },
      { service: 'gateway', via: 'companion', ecsServiceName: 'motir-gateway', outcome: 'raised' },
    ]);
  });
});

describe('an install without the service behaves as before', () => {
  it.each([
    ['no cluster variable', { [WAKE_SERVICES_ENV]: JSON.stringify(MAP) }],
    ['a blank cluster', envOf(MAP, '  ')],
    ['no name map', { MOTIR_ECS_CLUSTER: CLUSTER }],
    ['a map that is not JSON', envOf('{relay:')],
    ['a map that is an array', envOf(['motir-core-relay'])],
    ['a map that is null', envOf('null')],
    ['an empty map', envOf({})],
    ['a map of non-strings', envOf({ relay: 1, gateway: '', planning: null })],
  ])('%s: every service is not_configured and no SDK call is made', async (_label, value) => {
    env = value;
    const report = await svc.wakeServices('t', ['relay', 'planning']);
    expect(report.services.map((r) => [r.service, r.ecsServiceName, r.outcome])).toEqual([
      ['relay', null, 'not_configured'],
      ['planning', null, 'not_configured'],
      ['gateway', null, 'not_configured'],
      ['codegraph-api', null, 'not_configured'],
    ]);
    expect(ecs.calls).toBe(0);
  });

  it('a map that omits one service: that one is not_configured, the others proceed', async () => {
    const { gateway: _omitted, ...rest } = MAP;
    env = envOf(rest);
    ecs.set('motir-ai-conversation', 0);
    const report = await svc.wakeServices('plan screen', ['conversation']);
    expect(report.services).toEqual([
      {
        service: 'conversation',
        via: 'requested',
        ecsServiceName: 'motir-ai-conversation',
        outcome: 'raised',
      },
      { service: 'gateway', via: 'companion', ecsServiceName: null, outcome: 'not_configured' },
    ]);
    expect(ecs.describes).toEqual(['motir-ai-conversation']);
  });

  it('reads the configuration at call time, and trims the names it reads', () => {
    expect(readWakeConfig(envOf({ relay: '  motir-core-relay ', other: 'x' }, ' c '))).toEqual({
      cluster: 'c',
      names: { relay: 'motir-core-relay' },
    });
  });

  it('there is no default cluster', () => {
    expect(readWakeConfig({ [WAKE_SERVICES_ENV]: JSON.stringify(MAP) })).toBeNull();
  });
});

describe('queue workers are raised and nothing waits on them', () => {
  it.each(['codegraph-worker', 'precise-worker'] as const)(
    '%s: one describe and, at 0, one raise — no polling of running counts',
    async (name) => {
      ecs.set(MAP[name], 0);
      const report = await svc.wakeServices('precise run', [name]);
      expect(outcomeOf(report, name)?.outcome).toBe('raised');
      expect(ecs.describes).toEqual([MAP[name]]);
      expect(ecs.raises).toEqual([MAP[name]]);
    },
  );
});

describe('the default instance', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    resetServiceWakeForTests();
  });

  it('reads process.env and, unconfigured, makes no AWS call', async () => {
    delete process.env.MOTIR_ECS_CLUSTER;
    delete process.env[WAKE_SERVICES_ENV];
    const report = await wakeServices('t', ['relay']);
    expect(report.services).toEqual([
      { service: 'relay', via: 'requested', ecsServiceName: null, outcome: 'not_configured' },
    ]);
  });

  it('defaults the clock to Date.now', async () => {
    const now = vi.spyOn(Date, 'now');
    const wake = createServiceWake({ repository: ecs, env: () => envOf() });
    ecs.set('motir-core-relay', 1);
    await wake.wakeServices('t', ['relay']);
    await wake.wakeServices('t', ['relay']);
    expect(now).toHaveBeenCalled();
    expect(ecs.describes).toHaveLength(1);
  });
});

describe('the raise is only ever 0 → 1, by construction', () => {
  const ROOTS = ['lib', 'app'];
  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) return walk(path);
      return /\.tsx?$/.test(entry) ? [path] : [];
    });
  }
  const files = ROOTS.flatMap(walk).map((file) => ({
    file,
    source: stripComments(readFileSync(file, 'utf8')),
  }));

  it('only the leaf names the ECS UpdateService command', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(
      files.filter((f) => /\bUpdateServiceCommand\b/.test(f.source)).map((f) => f.file),
    ).toEqual([join('lib', 'awsServices', 'ecsServiceWakeRepository.ts')]);
  });

  it('nothing imports an Application Auto Scaling client', () => {
    expect(
      files
        .filter((f) => /@aws-sdk\/client-application-auto-scaling/.test(f.source))
        .map((f) => f.file),
    ).toEqual([]);
  });
});
