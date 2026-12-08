import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DescribeTasksCommand, ECSClient, ListTasksCommand } from '@aws-sdk/client-ecs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MotirAiUnavailableError } from '@/lib/ai/errors';
import { MOTIR_AI_SUBMIT_BUDGET_MS } from '@/lib/ai/motirAiClient';
import type { EcsTaskWakeRead } from '@/lib/awsServices/ecsServiceWakeRepository';
import { ServiceStartingError } from '@/lib/serviceWake/errors';
import { HEALTH_TARGETS, relayHealthUrl } from '@/lib/serviceWake/healthTargets';
import {
  ANSWERED_MEMORY_MS,
  resetServiceWakeHoldForTests,
  wakeAndHold,
  WAKE_BOUND_MS,
  type WakeHoldDeps,
} from '@/lib/services/serviceWakeHoldService';
import type {
  ServiceWakeReport,
  WakeOutcome,
  WakeServiceName,
} from '@/lib/services/serviceWakeService';
import { stripComments } from '../helpers/importGraph';

// THE WAKE HOLD (MOTIR-12658). Every seam is a fake: fetch, the ECS task read,
// the raise entry, the clock, the sleep, the probe timeout and the log. No real
// timer is waited on — a `sleep` advances the fake clock.

const ORIGINS = {
  MOTIR_AI_URL: 'http://motir-ai.internal:8080/',
  MOTIR_GATEWAY_URL: 'http://motir-gateway.internal',
  MOTIR_GATEWAY_RUN_URL: 'https://gateway-run.motir.test',
  MOTIR_RELAY_URL: 'wss://relay.motir.test/v1/terminal',
};
const HEALTH = {
  conversation: 'http://motir-ai.internal:8080/health',
  gateway: 'http://motir-gateway.internal/api/status',
  'gateway-run': 'https://gateway-run.motir.test/healthz',
  relay: 'https://relay.motir.test/healthz',
};
const WAKE_ENV = {
  MOTIR_ECS_CLUSTER: 'motir-core',
  MOTIR_WAKE_SERVICES: JSON.stringify({ 'codegraph-api': 'motir-codegraph-v2' }),
};

const saved = { ...process.env };
let clock: number;
let events: string[];
let statuses: Map<string, (number | Error)[]>;
let tasks: (EcsTaskWakeRead[] | Error)[];
let outcomes: Partial<Record<WakeServiceName, WakeOutcome>>;
let info: string[];
let warn: string[];
let fetchCalls: { url: string; method: string | undefined; body: unknown }[];

function respond(url: string): Promise<Response> {
  const queue = statuses.get(url) ?? [];
  const next = queue.length > 1 ? queue.shift()! : (queue[0] ?? 200);
  if (next instanceof Error) return Promise.reject(next);
  return Promise.resolve(new Response(next === 204 ? null : 'ok', { status: next }));
}

function deps(over: WakeHoldDeps = {}): WakeHoldDeps {
  return {
    fetch: (url, init) => {
      events.push(`fetch ${url}`);
      fetchCalls.push({ url, method: init.method, body: init.body });
      return respond(url);
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    // A probe's own timeout never fires unless a test arranges it.
    timeout: () => new AbortController().signal,
    readTasks: async (cluster, service) => {
      events.push(`tasks ${cluster}/${service}`);
      const next = tasks.length > 1 ? tasks.shift()! : (tasks[0] ?? []);
      if (next instanceof Error) throw next;
      return next;
    },
    raise: async (trigger, services): Promise<ServiceWakeReport> => {
      events.push(`raise ${trigger} ${services.join(',')}`);
      return {
        trigger,
        services: services.map((service) => ({
          service,
          via: 'requested' as const,
          ecsServiceName: service,
          outcome: outcomes[service] ?? 'raised',
        })),
      };
    },
    log: { info: (line) => info.push(line), warn: (line) => warn.push(line) },
    env: () => WAKE_ENV,
    ...over,
  };
}

const lines = () => [...info, ...warn].map((line) => JSON.parse(line) as Record<string, unknown>);
const probes = () => events.filter((e) => e.startsWith('fetch') || e.startsWith('tasks'));

beforeEach(() => {
  Object.assign(process.env, ORIGINS);
  resetServiceWakeHoldForTests();
  clock = 1_000_000;
  events = [];
  statuses = new Map();
  tasks = [];
  outcomes = {};
  info = [];
  warn = [];
  fetchCalls = [];
});

afterEach(() => {
  process.env = { ...saved };
  vi.restoreAllMocks();
});

describe('raise first, then wait', () => {
  it('calls the raise entry with the same trigger and services before any probe, on every call', async () => {
    await wakeAndHold('terminal', ['relay'], deps());
    clock += 1_000; // inside the answered window
    await wakeAndHold('terminal', ['relay'], deps());
    expect(events).toEqual([
      'raise terminal relay',
      `fetch ${HEALTH.relay}`,
      'raise terminal relay',
    ]);
  });

  it('lets an error of the raise entry pass', async () => {
    const boom = new Error('raise broke');
    await expect(
      wakeAndHold('t', ['relay'], deps({ raise: () => Promise.reject(boom) })),
    ).rejects.toBe(boom);
  });

  it('uses the real seams by default and, unconfigured, returns without a probe', async () => {
    delete process.env.MOTIR_ECS_CLUSTER;
    delete process.env.MOTIR_WAKE_SERVICES;
    await expect(wakeAndHold('t', ['conversation', 'codegraph-api'])).resolves.toBeUndefined();
  });
});

describe('the real seams', () => {
  it('real fetch, clock, sleep, timeout, ECS leaf and console log', async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits += 1;
      res.statusCode = hits === 1 ? 503 : 200;
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      process.env.MOTIR_AI_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      Object.assign(process.env, WAKE_ENV);
      const send = vi
        .spyOn(ECSClient.prototype, 'send')
        .mockImplementation((async (command: unknown) =>
          command instanceof ListTasksCommand
            ? { taskArns: ['arn:task/1'] }
            : command instanceof DescribeTasksCommand
              ? { tasks: [{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY' }] }
              : {}) as never);
      const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      await wakeAndHold('plan job', ['conversation', 'codegraph-api'], {
        raise: deps().raise!,
      });
      expect(hits).toBe(2);
      expect(send).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledTimes(2);
    } finally {
      server.close();
    }
  }, 15_000);
});

describe('the health paths', () => {
  it.each(Object.entries(HEALTH))('%s is probed at its own path with GET', async (service, url) => {
    await wakeAndHold('t', [service as WakeServiceName], deps());
    expect(fetchCalls).toEqual([{ url, method: 'GET', body: undefined }]);
  });

  it('the relay origin reads ws as http and keeps any other scheme', () => {
    process.env.MOTIR_RELAY_URL = 'ws://localhost:3100/v1/terminal';
    expect(relayHealthUrl()).toBe('http://localhost:3100/healthz');
    process.env.MOTIR_RELAY_URL = 'https://relay.example/v1/terminal';
    expect(relayHealthUrl()).toBe('https://relay.example/healthz');
  });

  it('a 503, then a connection error, then a 200: the hold returns on the third probe', async () => {
    statuses.set(HEALTH.conversation, [503, new TypeError('fetch failed'), 200]);
    await wakeAndHold('plan screen', ['conversation'], deps());
    expect(probes()).toHaveLength(3);
    expect(clock).toBe(1_000_000 + 4_000);
  });

  it.each([401, 403, 204])('the gateway also answers with %i', async (status) => {
    statuses.set(HEALTH.gateway, [status]);
    await wakeAndHold('t', ['gateway'], deps());
    expect(probes()).toHaveLength(1);
  });

  it.each([401, 403, 404, 500])('no other service answers with %i', async (status) => {
    statuses.set(HEALTH['gateway-run'], [status, 200]);
    await wakeAndHold('t', ['gateway-run'], deps());
    expect(probes()).toHaveLength(2);
  });

  it('only GET health paths reach the network — never a request of the caller', async () => {
    tasks = [[{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY', startedAt: null }]];
    await wakeAndHold(
      'hosted run',
      ['conversation', 'gateway', 'gateway-run', 'relay', 'codegraph-api'],
      deps(),
    );
    expect(fetchCalls.map((c) => c.method)).toEqual(['GET', 'GET', 'GET', 'GET']);
    expect(fetchCalls.every((c) => c.body === undefined)).toBe(true);
    expect(fetchCalls.map((c) => c.url).sort()).toEqual(Object.values(HEALTH).sort());
  });

  it('no probe goes through aiFetch or a function that calls it', () => {
    for (const file of [
      'lib/services/serviceWakeHoldService.ts',
      'lib/serviceWake/healthTargets.ts',
    ]) {
      const source = stripComments(readFileSync(file, 'utf8'));
      expect(source).not.toMatch(/\baiFetch\b|\bisMotirAiAnswering\b/);
    }
  });
});

describe('the code-graph API is read from ECS', () => {
  const started = (agoMs: number) => new Date(clock - agoMs);

  it('answers on a RUNNING task that is HEALTHY', async () => {
    tasks = [[{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY', startedAt: started(1) }]];
    await wakeAndHold('code-graph read', ['codegraph-api'], deps());
    expect(probes()).toEqual(['tasks motir-core/motir-codegraph-v2']);
  });

  it('answers on a RUNNING task with UNKNOWN health once it has run 15 s', async () => {
    tasks = [[{ lastStatus: 'RUNNING', healthStatus: 'UNKNOWN', startedAt: started(15_000) }]];
    await wakeAndHold('t', ['codegraph-api'], deps());
    expect(probes()).toHaveLength(1);
  });

  it.each<[string, EcsTaskWakeRead[]]>([
    ['no task', []],
    ['a PENDING task', [{ lastStatus: 'PENDING', healthStatus: 'UNKNOWN', startedAt: null }]],
    [
      'a RUNNING task that is UNHEALTHY',
      [{ lastStatus: 'RUNNING', healthStatus: 'UNHEALTHY', startedAt: new Date(0) }],
    ],
    [
      'a RUNNING task with UNKNOWN health for under 15 s',
      [{ lastStatus: 'RUNNING', healthStatus: 'UNKNOWN', startedAt: new Date(999_000) }],
    ],
    [
      'a RUNNING task with UNKNOWN health and no start time',
      [{ lastStatus: 'RUNNING', healthStatus: 'UNKNOWN', startedAt: null }],
    ],
  ])('%s does not answer: probed again', async (_label, first) => {
    tasks = [first, [{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY', startedAt: null }]];
    await wakeAndHold('t', ['codegraph-api'], deps());
    expect(probes()).toHaveLength(2);
  });

  it('a read that throws (access denied) is a failed probe, retried', async () => {
    tasks = [
      new Error('AccessDeniedException'),
      [{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY', startedAt: null }],
    ];
    await wakeAndHold('t', ['codegraph-api'], deps());
    expect(probes()).toHaveLength(2);
  });

  it('with no ECS name for it in the map, it is not waited on', async () => {
    await wakeAndHold('t', ['codegraph-api'], deps({ env: () => ({}) }));
    expect(probes()).toEqual([]);
  });
});

describe('services that are raised and not waited on', () => {
  it.each(['planning', 'codegraph-worker', 'precise-worker', 'gateway-app'] as const)(
    '%s: no probe and no ECS read',
    async (service) => {
      await wakeAndHold('t', [service], deps());
      expect(events).toEqual([`raise t ${service}`]);
    },
  );

  it('a service whose origin is unset is skipped the same way, and logged as raised', async () => {
    delete process.env.MOTIR_AI_URL;
    delete process.env.MOTIR_GATEWAY_URL;
    delete process.env.MOTIR_GATEWAY_RUN_URL;
    await wakeAndHold('t', ['conversation', 'gateway', 'gateway-run'], deps());
    expect(probes()).toEqual([]);
    expect(lines()).toEqual(
      (['conversation', 'gateway', 'gateway-run'] as const).map((service) => ({
        event: 'service_wake',
        service,
        trigger: 't',
        outcome: 'raised',
      })),
    );
  });

  it('not_configured: no probe, no ECS read, no log line — even with MOTIR_AI_URL set', async () => {
    outcomes = { conversation: 'not_configured', 'codegraph-api': 'not_configured' };
    await wakeAndHold('plan screen', ['conversation', 'codegraph-api'], deps());
    expect(probes()).toEqual([]);
    expect(lines()).toEqual([]);
  });

  it('the table names a rule for every one of the nine', () => {
    expect(Object.keys(HEALTH_TARGETS)).toHaveLength(9);
  });
});

describe('the bound', () => {
  it('is 90 000 ms, the same figure as MOTIR_AI_SUBMIT_BUDGET_MS', () => {
    expect(WAKE_BOUND_MS).toBe(90_000);
    expect(WAKE_BOUND_MS).toBe(MOTIR_AI_SUBMIT_BUDGET_MS);
  });

  it('a service that never answers rejects with ServiceStartingError at the bound', async () => {
    statuses.set(HEALTH.relay, [503]);
    const error = await wakeAndHold('terminal', ['relay'], deps()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceStartingError);
    expect(error).toBeInstanceOf(MotirAiUnavailableError);
    expect(error).toMatchObject({
      code: 'MOTIR_AI_UNAVAILABLE',
      service: 'relay',
      trigger: 'terminal',
      waitedMs: WAKE_BOUND_MS,
    });
    expect(probes()).toHaveLength(WAKE_BOUND_MS / 2_000);
    // A timeout is not remembered: the next call starts a new loop.
    statuses.set(HEALTH.relay, [200]);
    events = [];
    await wakeAndHold('terminal', ['relay'], deps());
    expect(probes()).toHaveLength(1);
  });

  it('a probe that hangs is cut at the bound and never runs past it', async () => {
    const start = clock;
    const hanging = deps({
      fetch: () => new Promise<Response>(() => {}),
      timeout: (ms) => {
        const controller = new AbortController();
        setTimeout(() => {
          clock += ms;
          controller.abort();
        }, 0);
        return controller.signal;
      },
    });
    const error = await wakeAndHold('hosted run', ['gateway'], hanging).catch((e: unknown) => e);
    expect(error).toMatchObject({ service: 'gateway', waitedMs: WAKE_BOUND_MS });
    expect(clock - start).toBe(WAKE_BOUND_MS);
  });

  it('a probe that times out after its signal is already aborted still ends', async () => {
    const aborted = new AbortController();
    aborted.abort();
    statuses.set(HEALTH.gateway, [200]);
    const error = await wakeAndHold(
      't',
      ['gateway'],
      deps({
        fetch: () => new Promise<Response>(() => {}),
        timeout: () => aborted.signal,
        sleep: async (ms) => {
          clock += ms;
        },
      }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceStartingError);
  });

  it('names the first service, in the caller order, that did not answer', async () => {
    statuses.set(HEALTH.relay, [503]);
    statuses.set(HEALTH.gateway, [503]);
    await expect(wakeAndHold('t', ['gateway', 'relay'], deps())).rejects.toMatchObject({
      service: 'gateway',
    });
  });

  it('an ECS error never escapes as another error type', async () => {
    tasks = [new Error('ThrottlingException')];
    await expect(wakeAndHold('t', ['codegraph-api'], deps())).rejects.toBeInstanceOf(
      ServiceStartingError,
    );
  });
});

describe('one probe loop per service per process', () => {
  it('twenty concurrent holds start one loop and all return on its one answer', async () => {
    statuses.set(HEALTH.conversation, [503, 200]);
    await Promise.all(
      Array.from({ length: 20 }, () => wakeAndHold('plan screen', ['conversation'], deps())),
    );
    expect(probes()).toHaveLength(2);
    expect(lines()).toHaveLength(1);
  });

  it('twenty concurrent holds all reject with the same error when it times out', async () => {
    statuses.set(HEALTH.conversation, [503]);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => wakeAndHold('plan screen', ['conversation'], deps())),
    );
    const reasons = results.map((r) => (r.status === 'rejected' ? (r.reason as unknown) : null));
    expect(new Set(reasons).size).toBe(1);
    expect(reasons[0]).toBeInstanceOf(ServiceStartingError);
    expect(probes()).toHaveLength(WAKE_BOUND_MS / 2_000);
    expect(warn).toHaveLength(1);
  });
});

describe('an answered service is remembered for 60 s', () => {
  it('inside the window no probe; after it, a probe again', async () => {
    tasks = [[{ lastStatus: 'RUNNING', healthStatus: 'HEALTHY', startedAt: null }]];
    await wakeAndHold('t', ['relay', 'codegraph-api'], deps());
    expect(probes()).toHaveLength(2);

    clock += ANSWERED_MEMORY_MS - 1;
    await wakeAndHold('t', ['relay', 'codegraph-api'], deps());
    expect(probes()).toHaveLength(2);

    clock += 1;
    await wakeAndHold('t', ['relay', 'codegraph-api'], deps());
    expect(probes()).toHaveLength(4);
  });
});

describe('the log line', () => {
  it('one line per probe loop: service, trigger, outcome and the wait', async () => {
    statuses.set(HEALTH.gateway, [503, 503, 200]);
    await wakeAndHold('hosted run', ['gateway'], deps());
    expect(lines()).toEqual([
      {
        event: 'service_wake',
        service: 'gateway',
        trigger: 'hosted run',
        outcome: 'answered',
        waitedMs: 4_000,
      },
    ]);
    expect(warn).toEqual([]);
  });

  it('a timeout writes one warn line', async () => {
    statuses.set(HEALTH.relay, [503]);
    await wakeAndHold('terminal', ['relay'], deps()).catch(() => undefined);
    expect(info).toEqual([]);
    expect(warn.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        event: 'service_wake',
        service: 'relay',
        trigger: 'terminal',
        outcome: 'timed_out',
        waitedMs: WAKE_BOUND_MS,
      },
    ]);
  });

  it('a raised, unwaited service writes one raised line per 60 s window', async () => {
    await wakeAndHold('push', ['codegraph-worker', 'precise-worker'], deps());
    await wakeAndHold('push', ['codegraph-worker'], deps());
    clock += ANSWERED_MEMORY_MS - 1;
    await wakeAndHold('push', ['codegraph-worker'], deps());
    expect(lines()).toEqual([
      { event: 'service_wake', service: 'codegraph-worker', trigger: 'push', outcome: 'raised' },
      { event: 'service_wake', service: 'precise-worker', trigger: 'push', outcome: 'raised' },
    ]);
    clock += 1;
    await wakeAndHold('push', ['codegraph-worker'], deps());
    expect(lines()).toHaveLength(3);
  });

  it('a companion the raise raised writes one raised line, and is not waited on', async () => {
    const raise = async (trigger: string): Promise<ServiceWakeReport> => ({
      trigger,
      services: [
        { service: 'planning', via: 'requested', ecsServiceName: 'planning', outcome: 'raised' },
        { service: 'gateway', via: 'companion', ecsServiceName: 'gateway', outcome: 'raised' },
      ],
    });
    await wakeAndHold('plan', ['planning'], deps({ raise }));
    await wakeAndHold('plan', ['planning'], deps({ raise }));
    expect(probes()).toEqual([]);
    expect(lines()).toEqual([
      { event: 'service_wake', service: 'planning', trigger: 'plan', outcome: 'raised' },
      { event: 'service_wake', service: 'gateway', trigger: 'plan', outcome: 'raised' },
    ]);
  });

  it('already_desired writes no raised line, for a named service or a companion', async () => {
    outcomes = { 'codegraph-worker': 'already_desired' };
    const raise = async (trigger: string): Promise<ServiceWakeReport> => ({
      trigger,
      services: [
        {
          service: 'codegraph-worker',
          via: 'requested',
          ecsServiceName: 'codegraph-worker',
          outcome: 'already_desired',
        },
        {
          service: 'gateway',
          via: 'companion',
          ecsServiceName: 'gateway',
          outcome: 'already_desired',
        },
      ],
    });
    await wakeAndHold('push', ['codegraph-worker'], deps({ raise }));
    expect(lines()).toEqual([]);
  });

  it('a waited service the raise raised writes only its probe line', async () => {
    statuses.set(HEALTH.gateway, [200]);
    await wakeAndHold('run', ['gateway'], deps());
    expect(lines()).toEqual([expect.objectContaining({ service: 'gateway', outcome: 'answered' })]);
  });

  it('a raise that failed writes one warn line with its reason, a companion included', async () => {
    const raise = async (trigger: string): Promise<ServiceWakeReport> => ({
      trigger,
      services: [
        {
          service: 'precise-worker',
          via: 'requested',
          ecsServiceName: 'precise-worker',
          outcome: 'failed',
          reason: 'AccessDeniedException',
        },
        { service: 'gateway', via: 'companion', ecsServiceName: 'gateway', outcome: 'failed' },
      ],
    });
    await wakeAndHold('push', ['precise-worker'], deps({ raise }));
    expect(info).toEqual([]);
    expect(warn.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        event: 'service_wake',
        service: 'precise-worker',
        trigger: 'push',
        outcome: 'raise_failed',
        reason: 'AccessDeniedException',
      },
      {
        event: 'service_wake',
        service: 'gateway',
        trigger: 'push',
        outcome: 'raise_failed',
        reason: 'unknown',
      },
    ]);
  });
});
