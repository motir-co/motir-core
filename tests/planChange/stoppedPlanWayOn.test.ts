import { describe, expect, it } from 'vitest';
import type { PlanChangeSessionDto, PlanSessionFailureDto } from '@/lib/dto/planChange';
import {
  stoppedPlanWayOn,
  stoppedPlanWayOnForViewer,
  stoppedPlanWayOnOfThread,
} from '@/lib/planChange/stoppedPlanWayOn';

// What finishes a `stopped` plan (Bug MOTIR-13457), from the stored rows and from the thread
// the overlay holds. The real close and the real Resume door are driven in
// `tests/integration/plans/stoppedWalk.test.ts`.

const at = new Date('2026-12-24T10:00:00.000Z');
const plan = { id: 'plan_1', sourceJobId: 'job_1', createdAt: at };
const open = {
  origin: 'conversation',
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
    ['an ended conversation, which a message carries on', { ...open, endedAt: at }, 'reply'],
    ['an ended session of another door', { ...open, origin: 'mcp', endedAt: at }, 'discard'],
    // A message there starts a second plan (`classifySessionTurn`), so it finishes nothing.
    ['an open generation', { ...open, origin: 'generation' }, 'discard'],
    ['an open expand', { ...open, origin: 'expand' }, 'discard'],
    ['an open cadence run', { ...open, origin: 'cadence' }, 'discard'],
    [
      'a generation whose failure cannot be resumed',
      { ...failed, origin: 'generation', failureResumable: false },
      'discard',
    ],
    ['a generation with a resumable failure', { ...failed, origin: 'generation' }, 'resume'],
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
  const thread = (over: Partial<PlanChangeSessionDto>) =>
    ({ origin: 'conversation', endedAt: null, failure: null, ...over }) as PlanChangeSessionDto;
  const ended = { endedAt: at.toISOString(), startedByViewer: true, pendingPlanId: 'plan_1' };
  it.each<[string, Partial<PlanChangeSessionDto>, boolean, string]>([
    ['a failure', { failure: failure() }, false, 'resume'],
    ['no failure', {}, false, 'reply'],
    [
      'an open composer beside the failure',
      { failure: failure({ resumable: false, hasResumableJob: false }) },
      false,
      'reply',
    ],
    ['a failure with no job', { failure: failure({ hasResumableJob: false }) }, false, 'discard'],
    ['an ended conversation, to its starter', ended, false, 'reply'],
    ['an ended conversation, to its starter who may not plan', ended, true, 'discard'],
    [
      'an ended conversation, to anyone else',
      { ...ended, startedByViewer: false },
      false,
      'starter',
    ],
    ['an ended session of another door', { ...ended, origin: 'mcp' }, false, 'discard'],
    ['an open generation', { origin: 'generation' }, false, 'discard'],
  ])('%s → %s', (_name, over, readOnly, expected) => {
    expect(stoppedPlanWayOnOfThread(thread(over), readOnly)).toBe(expected);
  });
});

describe('stoppedPlanWayOnForViewer', () => {
  const other = { sessionEnded: true, startedByViewer: false, mayPlan: false };
  it('changes only the reply of an ended conversation', () => {
    expect(stoppedPlanWayOnForViewer('reply', other)).toBe('starter');
    expect(stoppedPlanWayOnForViewer('reply', { ...other, sessionEnded: false })).toBe('reply');
    expect(stoppedPlanWayOnForViewer('discard', other)).toBe('discard');
  });
});
