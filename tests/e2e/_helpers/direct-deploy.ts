import { expect } from '@playwright/test';
import type { DirectDeployState } from '@/generated/prisma/client';
import type { HostingManifest } from '@/lib/hosting/manifest';
import { directBuildDeployTriggerService } from '@/lib/services/directBuildDeployTriggerService';
import { adminDb } from './db-reset';
// The emit path needs the job registry in this process — see that file.
import './job-registry';
import { previewHostingFake } from './preview-hosting';
import { writeProductionReleaseControl } from './production-seed';

// A directly built app going online in a lane (Story MOTIR-13272 · MOTIR-13492). The deploy
// is the real one: the settled build asks for it, and the job worker packages, releases and
// records it over the fake hosting port. The spec's side is what the fakes answer with.

/** The commit every succeeded build of the lane reports (`postSucceededResult`). */
export const FIRST_BUILD_COMMIT = 'c'.repeat(40);

/** The generated app's manifest: the starter's, on the serverless target. */
const GENERATED_APP_MANIFEST: HostingManifest = {
  schemaVersion: 1,
  targets: ['serverless'],
  port: 3000,
  healthCheck: { path: '/api/health' },
  startCommand: 'node server.js',
  buildCommand: 'pnpm build',
  requires: { websockets: false, backgroundWork: false },
  database: { kind: 'postgres', migrateCommand: 'node migrate.js deploy' },
};

/** Give a built repository its manifest, which a release reads before anything else. Call it
 *  before the build succeeds: the deploy starts with the success. */
export async function giveManifest(repositoryId: string): Promise<void> {
  const { githubRepo } = await adminDb.projectRepo.findUniqueOrThrow({
    where: { id: repositoryId },
    include: { githubRepo: true },
  });
  const { owner, name } = githubRepo!;
  writeProductionReleaseControl({
    // The installation the release mints its read token as, as the production room's is.
    installations: { [owner]: 99_100_001 },
    manifests: { [`${owner}/${name}`]: GENERATED_APP_MANIFEST },
  });
}

/** Wait until the deploy of a commit is recorded in `state`. */
export async function deployReaches(
  repositoryId: string,
  state: DirectDeployState,
  commitSha = FIRST_BUILD_COMMIT,
): Promise<void> {
  await expect
    .poll(
      async () =>
        (
          await adminDb.directDeploy.findFirst({
            where: { projectRepositoryId: repositoryId, commitSha },
          })
        )?.state,
      { timeout: 120_000 },
    )
    .toBe(state);
}

/** The repository's hosted application, and the one release of it that is serving. */
export async function servingApp(repositoryId: string) {
  const app = await adminDb.hostedApplication.findUniqueOrThrow({
    where: { projectRepositoryId: repositoryId },
    include: { currentRelease: true },
  });
  return { ...app, address: app.productionAddress!, commitSha: app.currentRelease?.commitSha };
}

/** A change to the app is finished. Writing one is MOTIR-9816's and is not built, so the
 *  spec asks for its deploy where that story will: for the person who asked for it. */
export function finishChange(
  input: { workspaceId: string; repositoryId: string; commitSha: string },
  requestedByUserId: string,
) {
  const { workspaceId, repositoryId: projectRepositoryId, commitSha } = input;
  return directBuildDeployTriggerService.requestDeployForFinishedChange({
    workspaceId,
    projectRepositoryId,
    commitSha,
    requestedByUserId,
  });
}

/** The next deploy the hosting makes fails, once. */
export function failNextDeploy(): void {
  previewHostingFake('serverless').failNext('deploy');
}
