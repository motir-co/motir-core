import type { DirectDeployState, Prisma } from '@/generated/prisma/client';
import {
  DirectDeployTransitionError,
  type DirectDeployErrorCode,
} from '@/lib/buildDirectly/errors';
import type {
  DeployFailure,
  DeployRepositoryRow,
  DirectDeployDTO,
  FirstBuildDeployDTO,
  LaterDeploys,
} from '@/lib/dto/directDeploy';
import { toDirectDeployDTO } from '@/lib/mappers/directDeployMappers';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import {
  directDeployRepository,
  type DirectDeployWrite,
} from '@/lib/repositories/directDeployRepository';
import { generationJobRepository } from '@/lib/repositories/generationJobRepository';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// Business logic for the direct deploy (Story MOTIR-13272 · MOTIR-13486): the one home of
// which state may move where.
//
//   (nothing) → going_online   requestDeploy, by someone who may deploy
//   going_online → online      completeDeploy
//   going_online → failed      failDeploy, always with a code
//   failed → going_online      retryDeploy, by someone who may deploy
//
// `online` is final and nothing else moves, so a failed deploy can never read as a success.
// A deploy starts by itself: there is no state for one that waits for a person, and someone
// who may not deploy is refused rather than recorded. Every move is one guarded update
// naming the state it starts from, so of two callers one wins and the other reads what the
// winner wrote. Nothing here calls the hosting path.

type Tx = Prisma.TransactionClient;

/** The workspace and person a call acts as. */
export interface DeployActor {
  userId: string;
  workspaceId: string;
}

/** Run in the caller's workspace-bound transaction, or in one opened here: Prisma refuses to nest. */
function inWorkspace<T>(
  workspaceId: string,
  tx: Tx | undefined,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return tx ? fn(tx) : withWorkspaceServiceContext(workspaceId, fn);
}

/** The guarded move, or the refusal naming the state the row was really in. */
async function move(
  deployId: string,
  from: DirectDeployState,
  write: DirectDeployWrite,
  refusal: DirectDeployErrorCode,
  tx: Tx,
): Promise<DirectDeployDTO> {
  const moved = await directDeployRepository.updateHeld(deployId, from, write, tx);
  const row = await directDeployRepository.findById(deployId, tx);
  if (!row) throw new DirectDeployTransitionError('direct_deploy_not_found');
  if (moved === 0) throw new DirectDeployTransitionError(refusal, row.state);
  return toDirectDeployDTO(row);
}

/** What the project's deploys after the first build's own came to; null when it is the newest. */
async function readLaterDeploys(
  projectId: string,
  firstId: string,
  tx: Tx,
): Promise<LaterDeploys | null> {
  const newest = await directDeployRepository.findLatestByProject(projectId, tx);
  if (newest?.id === firstId) return null;
  const online = await directDeployRepository.countOthersInState(projectId, firstId, 'online', tx);
  return online > 0 ? 'online' : 'not_online';
}

export const directBuildDeployService = {
  /**
   * Record the one deploy of a commit, going online. A repeat for the same commit answers
   * the deploy that is there and changes nothing, so a repeated success report starts one
   * deploy. A person without `app:deploy` is refused before anything is written, and so is
   * a project that was not built directly. `repository` comes from a trusted read: its
   * workspace is the one the call runs bound to.
   */
  async requestDeploy(
    repository: DeployRepositoryRow,
    commitSha: string,
    requestedByUserId: string,
    tx?: Tx,
  ): Promise<DirectDeployDTO> {
    const { id: projectRepositoryId, workspaceId } = repository;
    return inWorkspace(workspaceId, tx, async (client) => {
      const existing = await directDeployRepository.findByCommit(
        projectRepositoryId,
        commitSha,
        client,
      );
      if (existing) return toDirectDeployDTO(existing);

      await projectAccessService.assertCanDeployApp(
        workspaceId,
        { userId: requestedByUserId, workspaceId },
        client,
      );
      const record = await buildRecordRepository.findByProjectId(repository.projectId, client);
      if (!record) throw new DirectDeployTransitionError('direct_deploy_no_build_record');

      await directDeployRepository.insertIfAbsent(
        {
          workspaceId,
          projectRepositoryId,
          commitSha,
          buildRecordId: record.id,
          requestedByUserId,
        },
        client,
      );
      // Written here or by a caller that won the race: either way this is the commit's row.
      const row = await directDeployRepository.findByCommit(projectRepositoryId, commitSha, client);
      if (!row) throw new DirectDeployTransitionError('direct_deploy_not_found');
      return toDirectDeployDTO(row);
    });
  },

  /**
   * Start a failed deploy again. The permission is asked before the row is read, so a
   * person without it learns nothing about whether a deploy exists.
   */
  async retryDeploy(deployId: string, actor: DeployActor, tx?: Tx): Promise<DirectDeployDTO> {
    return inWorkspace(actor.workspaceId, tx, async (client) => {
      await projectAccessService.assertCanDeployApp(actor.workspaceId, actor, client);
      return move(
        deployId,
        'failed',
        { state: 'going_online' },
        'direct_deploy_not_failed',
        client,
      );
    });
  },

  /** The release path carried the deploy online. System code: no actor. */
  async completeDeploy(workspaceId: string, deployId: string, tx?: Tx): Promise<DirectDeployDTO> {
    return inWorkspace(workspaceId, tx, (client) =>
      move(deployId, 'going_online', { state: 'online' }, 'direct_deploy_not_going_online', client),
    );
  },

  /** The release path could not carry the deploy online. System code: no actor. */
  async failDeploy(
    workspaceId: string,
    deployId: string,
    failure: DeployFailure,
    tx?: Tx,
  ): Promise<DirectDeployDTO> {
    return inWorkspace(workspaceId, tx, (client) =>
      move(
        deployId,
        'going_online',
        { state: 'failed', failureCode: failure.reason, failureDetail: failure.detail ?? null },
        'direct_deploy_not_going_online',
        client,
      ),
    );
  },

  /** One deploy of the bound workspace; null when it holds none by that id. */
  async getDeploy(workspaceId: string, deployId: string, tx?: Tx): Promise<DirectDeployDTO | null> {
    return inWorkspace(workspaceId, tx, async (client) => {
      const row = await directDeployRepository.findById(deployId, client);
      return row ? toDirectDeployDTO(row) : null;
    });
  },

  /** The project's newest deploy; null when it has none, or is another workspace's. */
  async getProjectDeploy(
    projectId: string,
    scope: { workspaceId: string },
  ): Promise<DirectDeployDTO | null> {
    return withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
      const row = await directDeployRepository.findLatestByProject(projectId, tx);
      return row ? toDirectDeployDTO(row) : null;
    });
  },

  /**
   * The deploy of the FIRST BUILD's own commit: the project's build record names the job,
   * the job its commit, and the commit its deploy. Null when the first build led to none.
   * A change has a deploy of its own commit, and this never answers it. It says beside the
   * deploy what the later ones came to, because a first deploy that failed says nothing of
   * an app a change has put online since, and only the newest deploy can be tried again.
   */
  async getFirstBuildDeploy(
    projectId: string,
    scope: { workspaceId: string },
  ): Promise<FirstBuildDeployDTO | null> {
    return withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
      const record = await buildRecordRepository.findByProjectId(projectId, tx);
      const job = record?.generationJobId
        ? await generationJobRepository.findById(record.generationJobId, tx)
        : null;
      if (!job?.commitSha) return null;
      const row = await directDeployRepository.findByCommit(
        job.projectRepositoryId,
        job.commitSha,
        tx,
      );
      if (!row) return null;
      const later = await readLaterDeploys(projectId, row.id, tx);
      return { deploy: toDirectDeployDTO(row), later };
    });
  },
};
