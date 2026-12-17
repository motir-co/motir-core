// ── The hosting target a PLAN chooses for a Motir repository (MOTIR-12927) ─────
//
// The planner picks where a Motir repo's app runs from the use case and size, with
// no decision card, and the choice has to reach `projectRepoSetService.setHosting`
// without a person retyping it. It travels on the PROPOSAL (`hostingChoice`), is
// stored on the init card that creates the repository (`work_item.init_hosting`)
// and is saved by the creation door, or — for a repository that already exists —
// by the approve hook. This module is the carrier's ONE shape rule and its
// storage codec. PURE: no read, no context.

import {
  HOSTING_SHAPES,
  HOSTING_SIZES,
  HOSTING_TARGETS,
  HOSTING_USE_CASES,
  SHAPED_HOSTING_TARGET,
  isHostingShape,
  isHostingSize,
  isHostingTarget,
  isHostingUseCase,
} from '@/lib/hosting/vocabulary';

/** The values `setHosting` takes. */
export type HostingValues = {
  target: string;
  useCase: string;
  size: string;
  /** Only on `aws`. Omitted keeps what is recorded. */
  shape?: string | null;
};

/** A plan's hosting choice: the values, and the repository they are for. */
export type HostingChoice = HostingValues & {
  /** The BARE name of the Motir repository the choice is for. */
  repository: string;
};

/** The first thing wrong with hosting values, or null when they are well-formed. */
export function hostingValuesProblem(v: Partial<HostingValues> | null | undefined): string | null {
  if (v === null || typeof v !== 'object') return 'must be an object.';
  if (typeof v.target !== 'string' || !isHostingTarget(v.target)) {
    return `\`target\` must be one of ${HOSTING_TARGETS.join(', ')}.`;
  }
  if (typeof v.useCase !== 'string' || !isHostingUseCase(v.useCase)) {
    return `\`useCase\` must be one of ${HOSTING_USE_CASES.join(', ')}.`;
  }
  if (typeof v.size !== 'string' || !isHostingSize(v.size)) {
    return `\`size\` must be one of ${HOSTING_SIZES.join(', ')}.`;
  }
  if (v.shape != null) {
    if (typeof v.shape !== 'string' || !isHostingShape(v.shape)) {
      return `\`shape\` must be one of ${HOSTING_SHAPES.join(', ')}.`;
    }
    if (v.target !== SHAPED_HOSTING_TARGET) {
      return `only the ${SHAPED_HOSTING_TARGET} target takes a \`shape\`.`;
    }
  }
  return null;
}

/** The stored form of the values (what `work_item.init_hosting` holds). */
export function toStoredHosting(v: HostingValues): HostingValues {
  return {
    target: v.target,
    useCase: v.useCase,
    size: v.size,
    ...(v.shape != null ? { shape: v.shape } : {}),
  };
}

/** Read the stored column back; anything malformed is none. */
export function readStoredHosting(raw: unknown): HostingValues | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Partial<HostingValues>;
  return hostingValuesProblem(v) === null ? toStoredHosting(v as HostingValues) : null;
}
