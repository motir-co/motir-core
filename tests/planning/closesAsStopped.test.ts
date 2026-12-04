import { describe, expect, it } from 'vitest';
import { closesAsStopped } from '@/lib/services/abandonedPlanService';

// Bug MOTIR-12525: only a reachable SUCCEEDED job over a plan holding proposals is closed
// `stopped` by the abandoned-plan sweep; every other dead verdict keeps its record.
describe('closesAsStopped', () => {
  const job = (status: 'succeeded' | 'failed' | 'canceled', reachable = true) => ({
    status,
    reachable,
    failure: null,
  });

  it('is true for a succeeded job over a plan with proposals', () => {
    expect(closesAsStopped(job('succeeded'), 3)).toBe(true);
  });

  it.each([
    ['an empty plan', job('succeeded'), 0],
    ['a failed job', job('failed'), 3],
    ['a canceled job', job('canceled'), 3],
    ['an unreachable job', job('succeeded', false), 3],
    ['no job at all', null, 3],
  ] as const)('is false for %s', (_label, j, items) => {
    expect(closesAsStopped(j, items)).toBe(false);
  });
});
