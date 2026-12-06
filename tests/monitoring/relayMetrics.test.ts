import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMF_INTERVAL_MS } from '@/lib/monitoring/cloudwatchMetrics';
import {
  OPEN_TERMINAL_SESSIONS_METRIC,
  startOpenTerminalSessionsPublisher,
  stopOpenTerminalSessionsPublisherForTests,
} from '@/lib/monitoring/relayMetrics';

// MOTIR-12617 — the relay's open connection count as the OpenTerminalSessions
// gauge: nothing when the namespace is unset, one dimensionless Count line a
// minute otherwise, 0 included, and a bad reading skipped rather than invented.

const SET = {
  MONITORING_CLOUDWATCH_NAMESPACE: 'Motir/Test',
  MONITORING_CLOUDWATCH_SERVICE: 'relay',
};

let written: string[];

function lines(): Record<string, unknown>[] {
  return written.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function tick(times = 1): void {
  vi.advanceTimersByTime(EMF_INTERVAL_MS * times);
}

beforeEach(() => {
  stopOpenTerminalSessionsPublisherForTests();
  written = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(() => {
  stopOpenTerminalSessionsPublisherForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('unset means nothing', () => {
  it.each([
    ['unset', {}],
    ['empty', { MONITORING_CLOUDWATCH_NAMESPACE: '' }],
    ['whitespace-only', { MONITORING_CLOUDWATCH_NAMESPACE: '   ' }],
  ])('%s: returns null, starts no timer, never reads the count', (_label, env) => {
    const readCount = vi.fn(() => 3);
    expect(startOpenTerminalSessionsPublisher(readCount, env)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    tick(5);
    expect(readCount).not.toHaveBeenCalled();
    expect(written).toEqual([]);
  });
});

describe('with the namespace set', () => {
  it('writes one dimensionless Count line per tick with the value read at that tick', () => {
    startOpenTerminalSessionsPublisher(() => 4, SET);
    tick();
    expect(written).toHaveLength(1);
    expect(written[0]?.endsWith('\n')).toBe(true);
    const [line] = lines();
    const aws = line?.['_aws'] as { CloudWatchMetrics: unknown[] };
    expect(aws.CloudWatchMetrics).toEqual([
      {
        Namespace: 'Motir/Test',
        Dimensions: [[]],
        Metrics: [{ Name: OPEN_TERMINAL_SESSIONS_METRIC, Unit: 'Count' }],
      },
    ]);
    expect(line?.[OPEN_TERMINAL_SESSIONS_METRIC]).toBe(4);
    expect(Object.keys(line ?? {}).sort()).toEqual(['OpenTerminalSessions', '_aws']);
    expect(line).not.toHaveProperty('Service');
  });

  it('names the metric OpenTerminalSessions', () => {
    expect(OPEN_TERMINAL_SESSIONS_METRIC).toBe('OpenTerminalSessions');
  });

  it('writes 0 when no connection is open', () => {
    startOpenTerminalSessionsPublisher(() => 0, SET);
    tick();
    expect(lines()[0]?.[OPEN_TERMINAL_SESSIONS_METRIC]).toBe(0);
  });

  it('reports a changing count as read at each tick', () => {
    let count = 2;
    startOpenTerminalSessionsPublisher(() => count, SET);
    tick();
    count = 5;
    tick();
    count = 0;
    tick();
    expect(lines().map((line) => line[OPEN_TERMINAL_SESSIONS_METRIC])).toEqual([2, 5, 0]);
  });

  it('writes nothing before the first tick', () => {
    const readCount = vi.fn(() => 1);
    startOpenTerminalSessionsPublisher(readCount, SET);
    vi.advanceTimersByTime(EMF_INTERVAL_MS - 1);
    expect(readCount).not.toHaveBeenCalled();
    expect(written).toEqual([]);
  });

  it('skips a tick whose reader throws, and keeps ticking', () => {
    let fail = true;
    startOpenTerminalSessionsPublisher(() => {
      if (fail) throw new Error('relay gone');
      return 3;
    }, SET);
    expect(() => tick()).not.toThrow();
    expect(written).toEqual([]);
    fail = false;
    tick();
    expect(lines().map((line) => line[OPEN_TERMINAL_SESSIONS_METRIC])).toEqual([3]);
  });

  it.each([
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    ['not a number', '2' as unknown as number],
  ])('skips a %s reading, and keeps ticking', (_label, bad) => {
    let value: number = bad;
    startOpenTerminalSessionsPublisher(() => value, SET);
    tick();
    expect(written).toEqual([]);
    value = 1;
    tick();
    expect(lines().map((line) => line[OPEN_TERMINAL_SESSIONS_METRIC])).toEqual([1]);
  });
});

describe('one publisher per process', () => {
  it('unrefs its timer', () => {
    const publisher = startOpenTerminalSessionsPublisher(() => 0, SET);
    expect(publisher?.timer.hasRef()).toBe(false);
  });

  it('a second start returns the first, held under the registered symbol', () => {
    const first = startOpenTerminalSessionsPublisher(() => 1, SET);
    const second = startOpenTerminalSessionsPublisher(() => 9, SET);
    expect(second).toBe(first);
    expect(
      (globalThis as Record<symbol, unknown>)[Symbol.for('motir.relayMetrics.publisher')],
    ).toBe(first);
    expect(vi.getTimerCount()).toBe(1);
    tick();
    expect(lines().map((line) => line[OPEN_TERMINAL_SESSIONS_METRIC])).toEqual([1]);
  });

  it('stop clears it, so a later start builds a new one', () => {
    const first = startOpenTerminalSessionsPublisher(() => 1, SET);
    stopOpenTerminalSessionsPublisherForTests();
    expect(vi.getTimerCount()).toBe(0);
    const second = startOpenTerminalSessionsPublisher(() => 7, SET);
    expect(second).not.toBe(first);
    tick();
    expect(lines().map((line) => line[OPEN_TERMINAL_SESSIONS_METRIC])).toEqual([7]);
  });

  it('stop with nothing running is harmless', () => {
    expect(() => stopOpenTerminalSessionsPublisherForTests()).not.toThrow();
  });
});

describe('the relay entrypoint', () => {
  const source = readFileSync(join(process.cwd(), 'scripts/relay.ts'), 'utf8');

  it('starts it exactly once, with the relay’s live count, after the relay is built', () => {
    const call = 'startOpenTerminalSessionsPublisher(() => relay.liveConnections);';
    expect(source.split(call)).toHaveLength(2);
    expect(source.match(/startOpenTerminalSessionsPublisher\(/g)).toHaveLength(1);
    const built = source.indexOf('const relay = createTerminalRelay(');
    expect(built).toBeGreaterThan(0);
    expect(source.indexOf(call)).toBeGreaterThan(built);
  });

  it('does not start it inside initMonitoring', () => {
    const init = source.indexOf('function initMonitoring(): void {');
    const body = source.slice(init, source.indexOf('async function main(): Promise<void> {'));
    expect(body).not.toContain('startOpenTerminalSessionsPublisher');
  });
});
