import { describe, expect, it } from 'vitest';
import { closesAsStopped, mayBeStrandedSucceededWalk } from '@/lib/services/abandonedPlanService';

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

// Bug MOTIR-12525: a plan stranded BEFORE the fix holds the record the sweep wrote for a
// succeeded job — `internal`, no detail, no stop point — and only that shape is asked again.
describe('mayBeStrandedSucceededWalk', () => {
  const stranded = {
    failedJobId: 'job-1',
    failureReason: 'internal',
    failureDetail: null,
    failureStopPhase: null,
  };

  it('is true for the record a succeeded job left, over a plan with proposals', () => {
    expect(mayBeStrandedSucceededWalk(stranded, 'job-1', 2)).toBe(true);
  });

  it.each([
    ['an empty plan', stranded, 'job-1', 0],
    ['no job on the plan', stranded, null, 2],
    ['a failure recorded for another job', stranded, 'job-2', 2],
    ['another reason', { ...stranded, failureReason: 'stopped' }, 'job-1', 2],
    ['a failure with a detail', { ...stranded, failureDetail: 'refused' }, 'job-1', 2],
    ['a failure with a stop point', { ...stranded, failureStopPhase: 'author' }, 'job-1', 2],
  ] as const)('is false for %s', (_label, session, jobId, items) => {
    expect(mayBeStrandedSucceededWalk(session, jobId, items)).toBe(false);
  });
});
