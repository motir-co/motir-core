import type { ProjectDTO, ProjectPhase } from '@/lib/dto/projects';

/**
 * The `context` key the project's PHASE rides on, as motir-ai's planning job reads
 * it (Story MOTIR-7137 · MOTIR-13809 producer ↔ MOTIR-13812 consumer).
 *
 * Declared `as const` so a computed-key literal still type-checks against
 * `JobContextBag`'s `projectPhase`. There is no shared type across the open-core
 * boundary, so the string is spelled here once and every submit names this constant.
 */
export const PROJECT_PHASE_CONTEXT_FIELD = 'projectPhase' as const;

/**
 * The phase a planning submit carries: the value itself, never a boolean, so the
 * consumer branches on the phase.
 *
 * ⚠️ ABSENT IS NOT `developing` ON THE WIRE. `developing` says the project is
 * developing; ABSENT says the producer predates this field. So every planning submit
 * sends it UNCONDITIONALLY, whichever phase.
 *
 * A pure read of the `ProjectDTO` the submit already holds: no round-trip.
 */
export function projectPhaseContextFor(project: Pick<ProjectDTO, 'phase'>): ProjectPhase {
  return project.phase;
}
