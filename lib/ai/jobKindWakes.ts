import type { JobKind } from '@/lib/ai/types';
import type { WakeServiceName } from '@/lib/services/serviceWakeService';

// WHICH MACHINES A SUBMITTED JOB WAKES (MOTIR-12663, story MOTIR-12567).
//
// motir-ai runs its jobs on two worker pools: CONVERSATION (the kinds a person
// waits on in a live surface) and PLANNING (long or background work). Either
// pool may sleep at 0 tasks, so `submitJob` raises the pool that will claim the
// job before it posts it.
//
// THIS MAP MIRRORS motir-ai's `src/jobs/jobPools.ts` (`JOB_KIND_POOLS`), last
// changed at commit 1c54159 (2026-11-25) and read at motir-ai main on
// 2026-12-08 (decision MOTIR-8785). motir-core cannot import motir-ai — the
// open-core boundary — so the mirror is kept by hand, the way `JOB_KINDS`
// mirrors motir-ai's envelope enum. motir-ai's own extra kinds (`code_audit`,
// `security_audit`) are not core `JobKind`s and so are not listed; like every
// kind motir-ai does not name, they would default to the planning pool there.
//
// Only the PLANNING pool is woken here. The conversation pool is the one every
// call to motir-ai already raises (`motirAiClient`'s conversation wake,
// MOTIR-12662), so a conversation-pool kind needs nothing more. A planning job
// reads the code graph as it starts, so `codegraph-api` is raised with it.

/** The two motir-ai worker pools. */
export type JobKindWakePool = 'conversation' | 'planning';

/** Every core job kind → the motir-ai pool that claims it. */
export const JOB_KIND_WAKE_POOLS: Readonly<Record<JobKind, JobKindWakePool>> = {
  ask_project: 'conversation',
  sharpen_turn: 'conversation',
  guide_work_item: 'conversation',
  author_bug: 'conversation',
  generate_explanation: 'conversation',
  translate: 'conversation',
  plan: 'planning',
  plan_sprint: 'planning',
  discovery: 'planning',
  analyze_bug: 'planning',
  propose_convention: 'planning',
  noop: 'planning',
};

/** What a planning-pool job wakes before it is posted. */
export const PLANNING_JOB_WAKE_TARGETS: readonly WakeServiceName[] = ['planning', 'codegraph-api'];

/**
 * The services to wake before a job of `kind` is posted: the planning pool and
 * the code graph for a planning-pool kind — and for a kind this mirror does not
 * know, as motir-ai defaults an unlisted kind to the planning pool — and nothing
 * for a conversation-pool kind, whose pool the client's own wake raises.
 */
export function wakeTargetsForJobKind(kind: string): readonly WakeServiceName[] {
  const pool = Object.prototype.hasOwnProperty.call(JOB_KIND_WAKE_POOLS, kind)
    ? JOB_KIND_WAKE_POOLS[kind as JobKind]
    : 'planning';
  return pool === 'planning' ? PLANNING_JOB_WAKE_TARGETS : [];
}
