import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// THE INDEX HAND-OFF WAKE (MOTIR-12665), alone. The hold is replaced at its module
// boundary by a swappable fake; `wake.impl = null` runs the REAL hold, which the
// not-configured case uses to show an install with no map for the code-graph
// services hands off exactly as before.
const wake = vi.hoisted(() => ({
  impl: null as null | ((trigger: string, services: readonly string[]) => Promise<void>),
}));
vi.mock('@/lib/services/serviceWakeHoldService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/serviceWakeHoldService')>();
  return {
    ...actual,
    wakeAndHold: vi.fn(
      (
        trigger: string,
        services: Parameters<typeof actual.wakeAndHold>[1],
        deps?: Parameters<typeof actual.wakeAndHold>[2],
      ) => (wake.impl ? wake.impl(trigger, services) : actual.wakeAndHold(trigger, services, deps)),
    ),
  };
});

import { isJobRunDefer, type JobRunDefer } from '@/lib/jobs/engine/defer';
import {
  INDEX_HANDOFF_WAKE_RETRY_MS,
  indexHandoffWakeTargets,
  wakeForIndexHandoff,
} from '@/lib/jobs/indexHandoffWake';
import { ServiceStartingError } from '@/lib/serviceWake/errors';
import { wakeAndHold } from '@/lib/services/serviceWakeHoldService';

const hold = vi.mocked(wakeAndHold);

beforeEach(() => {
  hold.mockClear();
  wake.impl = () => Promise.resolve();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('wakeForIndexHandoff', () => {
  it('a default-branch hand-off wakes the API, its worker and the precise worker, with the trigger given', async () => {
    await expect(wakeForIndexHandoff('t', { defaultBranch: true })).resolves.toBeUndefined();
    expect(hold).toHaveBeenCalledTimes(1);
    expect(hold).toHaveBeenCalledWith('t', ['codegraph-api', 'codegraph-worker', 'precise-worker']);
  });

  it('a pull-request head wakes the API and its worker, never the precise worker', async () => {
    await wakeForIndexHandoff('index-handoff:pr-head', { defaultBranch: false });
    expect(hold).toHaveBeenCalledTimes(1);
    expect(hold).toHaveBeenCalledWith('index-handoff:pr-head', [
      'codegraph-api',
      'codegraph-worker',
    ]);
    expect(indexHandoffWakeTargets(false)).not.toContain('precise-worker');
  });

  it('an unanswered wake is the deferRun signal, due INDEX_HANDOFF_WAKE_RETRY_MS from now', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-08T09:00:00.000Z') });
    wake.impl = () =>
      Promise.reject(new ServiceStartingError('codegraph-api', 'index-handoff:push', 90_000));

    const err = await wakeForIndexHandoff('index-handoff:push', { defaultBranch: true }).catch(
      (e: unknown) => e,
    );

    expect(INDEX_HANDOFF_WAKE_RETRY_MS).toBe(10_000);
    expect(isJobRunDefer(err)).toBe(true);
    expect((err as JobRunDefer).resumeAt.toISOString()).toBe('2026-12-08T09:00:10.000Z');
    expect((err as JobRunDefer).reason).toBe('index handoff: the code-graph service is starting');
  });

  it('any other error propagates unchanged and is not a deferral', async () => {
    const bug = new TypeError('ECS client misconfigured');
    wake.impl = () => Promise.reject(bug);

    const err = await wakeForIndexHandoff('t', { defaultBranch: true }).catch((e: unknown) => e);

    expect(err).toBe(bug);
    expect(isJobRunDefer(err)).toBe(false);
  });

  it.each([
    ['no wake map', undefined],
    ['a map that omits the code-graph services', JSON.stringify({ relay: 'motir-relay' })],
  ])('with %s the real hold is a no-op: no error and no deferral', async (_label, map) => {
    wake.impl = null;
    if (map !== undefined) {
      vi.stubEnv('MOTIR_ECS_CLUSTER', 'motir-test');
      vi.stubEnv('MOTIR_WAKE_SERVICES', map);
    }
    await expect(
      wakeForIndexHandoff('index-handoff:refresh', { defaultBranch: true }),
    ).resolves.toBeUndefined();
  });
});
