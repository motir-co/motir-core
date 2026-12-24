import { describe, expect, it } from 'vitest';
import type { PlanChangeSessionDto, PlanSessionFailureDto } from '@/lib/dto/planChange';
import { stoppedPlanWayOn, stoppedPlanWayOnOfThread } from '@/lib/planChange/stoppedPlanWayOn';

// What finishes a `stopped` plan (Bug MOTIR-13457), from the stored rows and from the thread
// the overlay holds. The real close and the real Resume door are driven in
// `tests/integration/plans/stoppedWalk.test.ts`.

const at = new Date('2026-12-24T10:00:00.000Z');
const plan = { id: 'plan_1', sourceJobId: 'job_1', createdAt: at };
const open = {
  endedAt: null,
  failedAt: null,
  awaitingPersonSince: null,
  failedJobId: null,
  failureResumable: null,
};
const failed = { ...open, failedAt: at, failedJobId: 'job_1' };

describe('stoppedPlanWayOn — from the rows', () => {
  it.each([
    ['a resumable failure', { ...failed, failureResumable: true }, 'resume'],
    ['a failure with no verdict', failed, 'resume'],
    ['no failure', open, 'reply'],
    ['no failure, awaiting its person', { ...open, awaitingPersonSince: at }, 'reply'],
    ['a failure that cannot be resumed', { ...failed, failureResumable: false }, 'reply'],
    ['a failure with no job', { ...failed, failedJobId: null }, 'discard'],
    ["another attempt's failure", { ...failed, failedJobId: 'job_2' }, 'discard'],
    ['an ended session', { ...failed, endedAt: at }, 'discard'],
    ['no session', null, 'discard'],
  ] as const)('%s → %s', (_name, session, expected) => {
    expect(stoppedPlanWayOn(plan, session)).toBe(expected);
  });
});

describe('stoppedPlanWayOnOfThread — from the thread on screen', () => {
  const failure = (over: Partial<PlanSessionFailureDto> = {}): PlanSessionFailureDto => ({
    failedAt: at.toISOString(),
    reason: 'stopped',
    stopPhase: null,
    stopRef: null,
    stopTitle: null,
    ...over,
  });
  it.each<[string, Pick<PlanChangeSessionDto, 'endedAt' | 'failure'>, string]>([
    ['a failure', { endedAt: null, failure: failure() }, 'resume'],
    ['no failure', { endedAt: null, failure: null }, 'reply'],
    [
      'an open composer beside the failure',
      { endedAt: null, failure: failure({ resumable: false, hasResumableJob: false }) },
      'reply',
    ],
    [
      'a failure with no job',
      { endedAt: null, failure: failure({ hasResumableJob: false }) },
      'discard',
    ],
    ['an ended session', { endedAt: at.toISOString(), failure: null }, 'discard'],
  ])('%s → %s', (_name, session, expected) => {
    expect(stoppedPlanWayOnOfThread(session)).toBe(expected);
  });
});
