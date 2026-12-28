import type { DirectDeployFailureCode, DirectDeployState } from '@/generated/prisma/client';
import { DirectDeployTransitionError } from '@/lib/buildDirectly/errors';
import type { DirectDeployDTO } from '@/lib/dto/directDeploy';
import type { HostedReleaseDto } from '@/lib/dto/hostedApplications';
import {
  defaultBuildAndPushImage,
  type BuildAndPushImage,
} from '@/lib/hosting/directBuildArtifact';
import {
  DirectBuildImageFailedError,
  DirectBuildImageNoRoomError,
  ReleaseInProgressError,
} from '@/lib/hosting/errors';
import { hostedReleaseRepository } from '@/lib/repositories/hostedReleaseRepository';
import { directBuildDeployService } from '@/lib/services/directBuildDeployService';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import {
  productionReleaseService,
  type ProductionReleaseDeps,
} from '@/lib/services/productionReleaseService';
import { withSystemContext } from '@/lib/workspaces/context';

// CARRYING ONE DEPLOY ONLINE (Story MOTIR-13272 · MOTIR-13487): a `going_online`
// row in, the running app on motir.site out. Nothing here is a second way to
// production: the image is built by Motir, `deployProductionRelease` releases it, and
// the row's moves are `directBuildDeployService`'s.
//
// ⚠️ ORDER. The release path migrates before it deploys and swaps the live pointer
// last, so any failure leaves the app on its previous release. The address is stored
// BEFORE the row moves to `online`, so nothing is left to do once a person reads it.
//
// ⚠️ TWO RUNS, ONE RELEASE. The release path's lock on the application row admits one.
// The other finds that release in flight at its own commit and leaves the row to it.

/** What carrying a deploy came to. `in_progress`: another run is carrying it. `no_room`:
 *  the fleet had no room to build its image, and nothing was started (MOTIR-13510). */
export type DirectReleaseOutcome =
  | { readonly outcome: 'online'; readonly deploy: DirectDeployDTO }
  | {
      readonly outcome: 'failed';
      readonly reason: DirectDeployFailureCode;
      readonly deploy: DirectDeployDTO;
    }
  | { readonly outcome: 'in_progress'; readonly deploy: DirectDeployDTO }
  | { readonly outcome: 'no_room'; readonly deploy: DirectDeployDTO };

export interface DirectBuildReleaseInput {
  readonly workspaceId: string;
  readonly deployId: string;
}

export interface DirectBuildReleaseDeps extends ProductionReleaseDeps {
  /** Build the commit's image and push it; the fake one under the fake orchestrator. */
  readonly buildAndPushImage?: BuildAndPushImage;
}

/** A failure whose cause is known, told by its stored code. */
class DeployStepFailed extends Error {
  constructor(
    readonly reason: DirectDeployFailureCode,
    readonly detail: string | null,
  ) {
    super(reason);
  }
}

/** Another run of this same deploy is carrying it. */
class CarriedElsewhere extends Error {}

/** The fleet has no room for the image build yet. The row stays going online. */
class WaitingForRoom extends Error {}

/** The recorded outcome of a row, whoever wrote it. */
function outcomeOf(deploy: DirectDeployDTO): DirectReleaseOutcome {
  switch (deploy.state) {
    case 'online':
      return { outcome: 'online', deploy };
    case 'failed':
      return { outcome: 'failed', reason: deploy.failureReason ?? 'unknown', deploy };
    case 'going_online':
      return { outcome: 'in_progress', deploy };
  }
}

async function readDeploy({ workspaceId, deployId }: DirectBuildReleaseInput) {
  const deploy = await directBuildDeployService.getDeploy(workspaceId, deployId);
  if (!deploy) throw new DirectDeployTransitionError('direct_deploy_not_found');
  return deploy;
}

/** The app is already serving this commit: an earlier run landed and was not recorded. */
function alreadyServing(current: HostedReleaseDto | null, commitSha: string): boolean {
  return current?.state === 'live' && current.commitSha === commitSha;
}

async function buildImage(deploy: DirectDeployDTO, build: BuildAndPushImage): Promise<string> {
  try {
    const { projectRepositoryId, commitSha } = deploy;
    return (await build({ projectRepositoryId, commitSha })).ref;
  } catch (error) {
    if (error instanceof DirectBuildImageNoRoomError) throw new WaitingForRoom(error.detail);
    if (!(error instanceof DirectBuildImageFailedError)) throw error;
    throw new DeployStepFailed('image_build_failed', `${error.stage}: ${error.detail}`);
  }
}

/** The release in the way, read by its id: ours at the same commit, or another's. */
async function refusedByRelease(
  error: ReleaseInProgressError,
  commitSha: string,
): Promise<DeployStepFailed | CarriedElsewhere> {
  const inFlight = await withSystemContext((tx) =>
    hostedReleaseRepository.findById(error.releaseId, tx),
  );
  return inFlight?.commitSha === commitSha
    ? new CarriedElsewhere()
    : new DeployStepFailed('release_in_progress', `release ${error.releaseId}`);
}

async function release(
  deploy: DirectDeployDTO,
  artifactRef: string,
  deps: DirectBuildReleaseDeps,
): Promise<void> {
  let released: HostedReleaseDto;
  try {
    released = await productionReleaseService.deployProductionRelease(
      {
        projectRepositoryId: deploy.projectRepositoryId,
        commitSha: deploy.commitSha,
        artifactRef,
        requestedById: deploy.requestedByUserId,
        cause: 'direct_build',
      },
      deps,
    );
  } catch (error) {
    if (error instanceof ReleaseInProgressError) {
      throw await refusedByRelease(error, deploy.commitSha);
    }
    throw error;
  }
  if (released.state !== 'live') {
    throw new DeployStepFailed('release_failed', released.failureReason);
  }
}

async function carry(deploy: DirectDeployDTO, deps: DirectBuildReleaseDeps): Promise<void> {
  // First, so nothing is built for an app that may not exist.
  const app = await hostedApplicationService.ensureApplication(deploy.projectRepositoryId);
  if (!alreadyServing(app.currentRelease, deploy.commitSha)) {
    const build = deps.buildAndPushImage ?? defaultBuildAndPushImage();
    await release(deploy, await buildImage(deploy, build), deps);
  }
  // Read again rather than kept from the start: the workspace may have taken or
  // changed its name since. A workspace with none leaves it empty, which fails nothing.
  await hostedApplicationService.assignProductionAddress(app.id);
}

/** Move the row, or answer what another run already moved it to. */
async function settle(
  input: DirectBuildReleaseInput,
  move: () => Promise<DirectDeployDTO>,
): Promise<DirectReleaseOutcome> {
  try {
    return outcomeOf(await move());
  } catch (error) {
    if (!(error instanceof DirectDeployTransitionError)) throw error;
    return outcomeOf(await readDeploy(input));
  }
}

/** The failure a thrown value is recorded as. Anything unexpected is `unknown`, its
 *  own words only in the log: they can name a repository or carry a provider's text. */
function failureFor(error: unknown, deploy: DirectDeployDTO) {
  if (error instanceof DeployStepFailed) return { reason: error.reason, detail: error.detail };
  console.error('[directBuildReleaseService] the deploy stopped on an unexpected error', {
    deployId: deploy.id,
    commitSha: deploy.commitSha,
    error,
  });
  return { reason: 'unknown' as const, detail: error instanceof Error ? error.name : null };
}

async function releaseDeploy(
  input: DirectBuildReleaseInput,
  deps: DirectBuildReleaseDeps = {},
): Promise<DirectReleaseOutcome> {
  const { workspaceId, deployId } = input;
  const deploy = await readDeploy(input);
  if (deploy.state !== 'going_online') return outcomeOf(deploy);
  try {
    await carry(deploy, deps);
  } catch (error) {
    if (error instanceof CarriedElsewhere) return outcomeOf(await readDeploy(input));
    if (error instanceof WaitingForRoom) {
      console.warn('[directBuildReleaseService] the image build waits for the fleet', {
        deployId,
        detail: error.message,
      });
      const now = outcomeOf(await readDeploy(input));
      return now.outcome === 'in_progress' ? { outcome: 'no_room', deploy: now.deploy } : now;
    }
    const failure = failureFor(error, deploy);
    return settle(input, () => directBuildDeployService.failDeploy(workspaceId, deployId, failure));
  }
  return settle(input, () => directBuildDeployService.completeDeploy(workspaceId, deployId));
}

/** What a job run came to, in values that survive being stored as its result. */
export interface CarriedDeploy {
  readonly outcome: DirectReleaseOutcome['outcome'];
  /** Why it failed; null unless it did. */
  readonly reason: DirectDeployFailureCode | null;
  readonly state: DirectDeployState;
}

/** The job's entry: the settled outcome, and the state the deploy is left in. */
async function carryDeployOnline(
  input: DirectBuildReleaseInput,
  deps: DirectBuildReleaseDeps = {},
): Promise<CarriedDeploy> {
  const { outcome, deploy } = await releaseDeploy(input, deps);
  return { outcome, reason: deploy.failureReason, state: deploy.state };
}

export const directBuildReleaseService = { releaseDeploy, carryDeployOnline };
