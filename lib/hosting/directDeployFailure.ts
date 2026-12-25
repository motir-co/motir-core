import type { DirectDeployFailureCode } from '@/generated/prisma/client';

// Why a directly built app could not go online, as a person reads it (Story
// MOTIR-13272 · MOTIR-13487). A deploy stores a CODE; this is the one place it
// becomes a sentence's key, so no provider's words, repository name or token can
// reach a page. Pure, so the page and its tests read one mapping.

/** The codes the release path writes, beside `unknown` for anything unexpected. */
export const DIRECT_DEPLOY_FAILURE_CODES = [
  'image_build_failed',
  'release_failed',
  'release_in_progress',
  'unknown',
] as const satisfies readonly DirectDeployFailureCode[];

export interface DirectDeployFailureLabel {
  /** Under `apps.deploy`. */
  labelKey:
    | 'reason.imageBuildFailed'
    | 'reason.releaseFailed'
    | 'reason.releaseInProgress'
    | 'reason.unknown';
  values: Record<string, string>;
}

/** Total over the stored codes: a code added without a row here fails to compile. */
const LABELS: Record<DirectDeployFailureCode, DirectDeployFailureLabel> = {
  image_build_failed: { labelKey: 'reason.imageBuildFailed', values: {} },
  release_failed: { labelKey: 'reason.releaseFailed', values: {} },
  release_in_progress: { labelKey: 'reason.releaseInProgress', values: {} },
  unknown: { labelKey: 'reason.unknown', values: {} },
};

/** A code this build does not know reads as the plain release failure, never as a
 *  cause the deploy did not have. */
export function directDeployFailureLabel(code: string): DirectDeployFailureLabel {
  return Object.hasOwn(LABELS, code)
    ? LABELS[code as DirectDeployFailureCode]
    : LABELS.release_failed;
}
