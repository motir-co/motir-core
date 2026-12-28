import type { Prisma } from '@/generated/prisma/client';
import { DirectDeployTransitionError } from '@/lib/buildDirectly/errors';
import type { DeployFailure, DirectDeployDTO } from '@/lib/dto/directDeploy';
import {
  dispatchEventInTransaction,
  prepareEventInTransaction,
  type PreparedWorkspaceEvent,
} from '@/lib/jobs/sendEvent';
import { isAppTakenDown } from '@/lib/hosting/expiredApp';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { directDeployRepository } from '@/lib/repositories/directDeployRepository';
import { generationJobRepository } from '@/lib/repositories/generationJobRepository';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import {
  directBuildDeployService,
  type DeployActor,
} from '@/lib/services/directBuildDeployService';
import {
  directBuildReleaseService,
  type CarriedDeploy,
  type DirectBuildReleaseInput,
} from '@/lib/services/directBuildReleaseService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { withSavepoint } from '@/lib/workspaces/savepoint';

// WHO ASKS FOR A DEPLOY (Story MOTIR-13272 · MOTIR-13488). A build that succeeded and a
// change that is finished ask by themselves, for the person behind them; a person who may
// deploy asks again after a failure. All of them go through `start`, which records the
// deploy (`directBuildDeployService`) and queues the one run that carries it online
// (`directBuildReleaseService`) in ONE transaction, so neither exists without the other.
//
// ⚠️ THE RUN'S KEY IS THE TRANSITION, not the deploy: its id with the time it last moved.
// The queue remembers keys forever, so a key of the id alone would drop every retry, while
// asking again for the same transition queues nothing.

type Tx = Prisma.TransactionClient;

export const DIRECT_DEPLOY_JOB_ID = 'hosting/direct-deploy.requested' as const;

/** Tries while a release of the same commit is in flight and is not this run's: one a
 *  worker left behind when it died. The last try records the deploy as failed, so a deploy
 *  never waits on it for good. */
export const DIRECT_DEPLOY_MAX_ATTEMPTS = 6;
export const DIRECT_DEPLOY_WAIT_MS = 2 * 60_000;

/** Tries while the fleet has no room to build the app's image, two minutes apart: about two
 *  hours, on a count of their own (MOTIR-13510). A full account frees as CI jobs finish, so
 *  only a fleet that stays full or down for that long fails the deploy. */
export const DIRECT_DEPLOY_ROOM_MAX_ATTEMPTS = 60;

/** Which try this is, as the job counts them. */
export interface DirectDeployTry {
  /** The last one a release that is not this run's may still hold up. */
  lastTry?: boolean;
  /** The last one that may find the fleet full. */
  lastRoomTry?: boolean;
  /** This run has already waited for room. */
  waitedForRoom?: boolean;
}

/** The event's payload. Ids only. */
export interface DirectDeployRequestedData {
  workspaceId: string;
  deployId: string;
  idempotencyKey: string;
}

/** The event, its subscribers resolved with no connection held. */
export type PreparedDeployEvent = PreparedWorkspaceEvent<typeof DIRECT_DEPLOY_JOB_ID>;

const prepare = (): Promise<PreparedDeployEvent> => prepareEventInTransaction(DIRECT_DEPLOY_JOB_ID);

/** Queue the run of a deploy that is going online; nothing for one that has settled. */
async function queueRun(
  workspaceId: string,
  deploy: DirectDeployDTO,
  prepared: PreparedDeployEvent,
  tx: Tx,
): Promise<void> {
  if (deploy.state !== 'going_online') return;
  const idempotencyKey = `${deploy.id}:${deploy.updatedAt.toISOString()}`;
  await dispatchEventInTransaction(tx, prepared, {
    workspaceId,
    deployId: deploy.id,
    idempotencyKey,
  });
}

export interface StartInput {
  workspaceId: string;
  projectRepositoryId: string;
  commitSha: string;
  requestedByUserId: string;
}

/** Ask for one commit's deploy. Null, with nothing written, for a repository of any project
 *  that was not built directly: those release from a merge. */
async function start(
  input: StartInput,
  prepared: PreparedDeployEvent,
  tx: Tx,
): Promise<DirectDeployDTO | null> {
  const repository = await projectRepoRepository.findDeployFactsInTx(input.projectRepositoryId, tx);
  if (repository?.workspaceId !== input.workspaceId) return null;
  if (repository.projectKind !== 'build_directly') return null;
  const deploy = await directBuildDeployService.requestDeploy(
    repository,
    input.commitSha,
    input.requestedByUserId,
    tx,
  );
  await queueRun(input.workspaceId, deploy, prepared, tx);
  return deploy;
}

/** What a log line may say of a refusal or a fault: its code or its name. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : 'unknown';
}

/** The deploy of the project's own first build, for a build that succeeded and was never
 *  given one: the person who started it could no longer deploy when it finished. */
async function startForBuild(
  projectId: string,
  actor: DeployActor,
  prepared: PreparedDeployEvent,
  tx: Tx,
): Promise<DirectDeployDTO> {
  const record = await buildRecordRepository.findByProjectId(projectId, tx);
  const job = record?.generationJobId
    ? await generationJobRepository.findById(record.generationJobId, tx)
    : null;
  const deploy =
    job?.status === 'succeeded' && job.commitSha
      ? await start(
          {
            workspaceId: actor.workspaceId,
            projectRepositoryId: job.projectRepositoryId,
            commitSha: job.commitSha,
            requestedByUserId: actor.userId,
          },
          prepared,
          tx,
        )
      : null;
  if (!deploy) throw new DirectDeployTransitionError('direct_deploy_not_found');
  return deploy;
}

/** Whether the app was asked to go online at another commit after this deploy was. */
async function isSuperseded(workspaceId: string, deployId: string): Promise<boolean> {
  return withWorkspaceServiceContext(workspaceId, async (tx) => {
    const deploy = await directDeployRepository.findById(deployId, tx);
    if (deploy?.state !== 'going_online') return false;
    const newest = await directDeployRepository.findLatestByProjectRepository(
      deploy.projectRepositoryId,
      tx,
    );
    return newest !== null && newest.id !== deploy.id;
  });
}

/** Record the run's deploy as failed, and answer the job. */
async function failRun(
  workspaceId: string,
  deployId: string,
  failure: DeployFailure,
): Promise<CarriedDeploy> {
  const failed = await directBuildDeployService.failDeploy(workspaceId, deployId, failure);
  return { outcome: 'failed', reason: failed.failureReason, state: failed.state };
}

export const directBuildDeployTriggerService = {
  /** Resolve the event before the transaction that will queue it opens. Null, logged, when
   *  it cannot be: the caller's own work must still stand. */
  async prepareForSettle(): Promise<PreparedDeployEvent | null> {
    try {
      return await prepare();
    } catch (error) {
      console.error('[directBuildDeployTriggerService] the deploy event could not be prepared', {
        code: codeOf(error),
      });
      return null;
    }
  },

  /**
   * Ask for the deploy of a build that has just succeeded, INSIDE the transaction that
   * settles it, so a page that reads the build as succeeded reads its deploy too. Never
   * throws: whatever goes wrong is rolled back to a savepoint and logged, and the build
   * stays succeeded.
   */
  async requestDeployForSucceededGeneration(
    input: { workspaceId: string; generationJobId: string },
    prepared: PreparedDeployEvent,
    tx: Tx,
  ): Promise<DirectDeployDTO | null> {
    let projectRepositoryId: string | null = null;
    try {
      return await withSavepoint(tx, 'motir_direct_deploy_ask', async () => {
        const job = await generationJobRepository.findById(input.generationJobId, tx);
        const record = await buildRecordRepository.findByGenerationJobId(input.generationJobId, tx);
        if (!job?.commitSha || !record?.userId) return null;
        projectRepositoryId = job.projectRepositoryId;
        return start(
          {
            workspaceId: input.workspaceId,
            projectRepositoryId,
            commitSha: job.commitSha,
            requestedByUserId: record.userId,
          },
          prepared,
          tx,
        );
      });
    } catch (error) {
      console.error('[directBuildDeployTriggerService] no deploy was started for the build', {
        generationJobId: input.generationJobId,
        projectRepositoryId,
        code: codeOf(error),
      });
      return null;
    }
  },

  /** Ask for a finished change's deploy, for the person who asked for the change. Someone
   *  who may not deploy is refused; null for a project that was not built directly. */
  async requestDeployForFinishedChange(input: StartInput): Promise<DirectDeployDTO | null> {
    const prepared = await prepare();
    return withWorkspaceServiceContext(input.workspaceId, (tx) => start(input, prepared, tx));
  },

  /**
   * Try again. `deployId` is the failed deploy a person is looking at, and must still be
   * the project's newest: an older one would put an older version back. Null asks for the
   * deploy a succeeded build never got. The permission is asked before anything is read. An
   * app that has expired, or is being taken down, is refused: there is nowhere to put it.
   */
  async retryDeploy(
    input: { projectId: string; deployId: string | null },
    actor: DeployActor,
  ): Promise<DirectDeployDTO> {
    const prepared = await prepare();
    return withWorkspaceServiceContext(actor.workspaceId, async (tx) => {
      await projectAccessService.assertCanDeployApp(actor.workspaceId, actor, tx);
      const record = await buildRecordRepository.findByProjectId(input.projectId, tx);
      if (record && isAppTakenDown(record)) {
        throw new DirectDeployTransitionError('direct_deploy_app_expired');
      }
      const newest = await directDeployRepository.findLatestByProject(input.projectId, tx);
      if (!newest && input.deployId === null) {
        return startForBuild(input.projectId, actor, prepared, tx);
      }
      if (!newest || (input.deployId !== null && newest.id !== input.deployId)) {
        throw new DirectDeployTransitionError('direct_deploy_not_found');
      }
      const deploy = await directBuildDeployService.retryDeploy(newest.id, actor, tx);
      await queueRun(actor.workspaceId, deploy, prepared, tx);
      return deploy;
    });
  },

  /** One try of the queued run. The last try of either wait fails the deploy, rather than
   *  leaving it going online with nothing carrying it. A run that waited for room gives way
   *  to a newer deploy of the app: going online after it would put the older version back. */
  async runDirectDeploy(input: DirectBuildReleaseInput & DirectDeployTry): Promise<CarriedDeploy> {
    const { workspaceId, deployId, lastTry, lastRoomTry, waitedForRoom } = input;
    if (waitedForRoom && (await isSuperseded(workspaceId, deployId))) {
      return failRun(workspaceId, deployId, {
        reason: 'release_in_progress',
        detail: 'a newer deploy was asked for while this one waited for room',
      });
    }
    const carried = await directBuildReleaseService.carryDeployOnline({ workspaceId, deployId });
    if (carried.outcome === 'in_progress' && lastTry) {
      return failRun(workspaceId, deployId, {
        reason: 'release_in_progress',
        detail: 'the release in flight never settled',
      });
    }
    if (carried.outcome === 'no_room' && lastRoomTry) {
      return failRun(workspaceId, deployId, {
        reason: 'image_build_failed',
        detail: 'the fleet had no room to build the image',
      });
    }
    return carried;
  },

  /** A queued run ended for good without settling its deploy (the worker's terminal-failure
   *  hook). A deploy that has settled is left as it is, and any other job's run is ignored. */
  async settleDeadRun(run: { jobId: string }, payload: unknown): Promise<void> {
    if (run.jobId !== DIRECT_DEPLOY_JOB_ID) return;
    const { workspaceId, deployId } = payload as DirectDeployRequestedData;
    try {
      await directBuildDeployService.failDeploy(workspaceId, deployId, {
        reason: 'unknown',
        detail: 'the run that was carrying it ended',
      });
    } catch (error) {
      if (!(error instanceof DirectDeployTransitionError)) throw error;
    }
  },
};
