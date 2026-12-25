import { OrchestratorNotConfiguredError } from '@motir/orchestrator';

// WHAT A RELEASE IMAGE BUILD IS (Story MOTIR-13272 · MOTIR-13493): its builder
// image, how long it may live, and the exit codes of its entry point
// (`infra/direct-build/entrypoint.sh`). The builder is `./directBuildImageBuilder`.

/** The env var holding the builder image, pinned in
 *  `infra/image-pins/motir-direct-build-image`. */
export const DIRECT_BUILD_IMAGE_ENV_VAR = 'MOTIR_DIRECT_BUILD_IMAGE';

/** The container's hard kill: an install, a build and a push of one app. */
export const DIRECT_BUILD_TIMEOUT_SECONDS = 25 * 60;

/** How long its fleet slot counts, and a machine is taken for a live build: the
 *  hard kill, the boot and the teardown. */
export const DIRECT_BUILD_SLOT_TTL_SECONDS = DIRECT_BUILD_TIMEOUT_SECONDS + 5 * 60;

/**
 * The entry point's exit codes: all a container can say about itself. Each stays
 * below 125, so 137 is always the kernel's kill. `tests/hosting/
 * directBuildImageEntrypoint.test.ts` holds the script to them.
 */
export const DIRECT_BUILD_EXIT = {
  PUSHED: 0,
  CONFIG: 10,
  FETCH: 20,
  BUILD: 30,
  PUSH: 40,
  CREDENTIAL_REFUSED: 50,
  UNEXPECTED: 70,
} as const;

/** The builder image, by digest. A tag is refused: a publish must not change what
 *  a running deployment boots with a registry login in its environment. */
export function directBuildImage(): string {
  const image = process.env[DIRECT_BUILD_IMAGE_ENV_VAR]?.trim();
  if (!image) throw new OrchestratorNotConfiguredError(`set ${DIRECT_BUILD_IMAGE_ENV_VAR}`);
  if (!/@sha256:[0-9a-f]{64}$/.test(image)) {
    throw new OrchestratorNotConfiguredError(
      `${DIRECT_BUILD_IMAGE_ENV_VAR} must be pinned by digest (…@sha256:<64 hex>), not a tag`,
    );
  }
  return image;
}

/** One commit's image in the app's production push namespace. `imageRepository` is
 *  the namespace with its registry host, as the hosting port answers it. */
export function directBuildArtifactRef(imageRepository: string, commitSha: string): string {
  return `${imageRepository}:${commitSha}`;
}
