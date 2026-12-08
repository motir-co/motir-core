import { describe, expect, it } from 'vitest';
import {
  JOB_KIND_WAKE_POOLS,
  PLANNING_JOB_WAKE_TARGETS,
  wakeTargetsForJobKind,
} from '@/lib/ai/jobKindWakes';
import { JOB_KINDS } from '@/lib/ai/types';

// The mirror of motir-ai's `src/jobs/jobPools.ts` (MOTIR-12663). A new core job
// kind fails the both-direction check below until it is placed in a pool here,
// as motir-ai places it there.

const PLANNING = ['plan', 'plan_sprint', 'discovery', 'analyze_bug', 'propose_convention', 'noop'];
const CONVERSATION = [
  'ask_project',
  'sharpen_turn',
  'guide_work_item',
  'author_bug',
  'generate_explanation',
  'translate',
];

const kindsIn = (pool: 'planning' | 'conversation') =>
  Object.entries(JOB_KIND_WAKE_POOLS)
    .filter(([, p]) => p === pool)
    .map(([k]) => k)
    .sort();

describe('JOB_KIND_WAKE_POOLS', () => {
  it('places exactly the planning kinds motir-ai runs on its planning pool', () => {
    expect(kindsIn('planning')).toEqual([...PLANNING].sort());
  });

  it('places exactly the conversation kinds motir-ai runs on its conversation pool', () => {
    expect(kindsIn('conversation')).toEqual([...CONVERSATION].sort());
  });

  it('names every core JobKind, and nothing that is not one', () => {
    expect(Object.keys(JOB_KIND_WAKE_POOLS).sort()).toEqual([...JOB_KINDS].sort());
  });
});

describe('wakeTargetsForJobKind', () => {
  it.each(PLANNING)('%s wakes the planning pool and the code graph', (kind) => {
    expect(wakeTargetsForJobKind(kind)).toEqual(['planning', 'codegraph-api']);
  });

  it.each(CONVERSATION)('%s wakes nothing beyond the client’s conversation wake', (kind) => {
    expect(wakeTargetsForJobKind(kind)).toEqual([]);
  });

  it.each(['code_audit', 'not_a_kind', 'toString', '__proto__'])(
    'an unknown kind (%s) defaults to the planning pool, as motir-ai does',
    (kind) => {
      expect(wakeTargetsForJobKind(kind)).toBe(PLANNING_JOB_WAKE_TARGETS);
    },
  );
});
