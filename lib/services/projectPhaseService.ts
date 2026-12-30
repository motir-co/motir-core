import { withWorkspaceContext, type WorkspaceContext } from '@/lib/workspaces/context';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectHasReleaseTrain } from '@/lib/releaseTrains/releaseTrainPresence';
import {
  ProjectAccessDeniedError,
  ProjectNotFoundError,
  ProjectPhaseLockedError,
} from '@/lib/projects/errors';
import type { ProjectPhase } from '@/lib/dto/projects';
import type { Prisma } from '@/generated/prisma/client';

/**
 * The project's PHASE (Story MOTIR-7137 · MOTIR-13808): is it still developing, or
 * live? A person sets it and nothing else does — it is never inferred from a
 * deployment.
 *
 * ⚠️ TWO VERBS, TWO KEYS. The read takes `project:browse`, because a member who
 * cannot change the phase must still see it; the write takes `project:administer`
 * (`assertCanManage`). On both, an actor who cannot browse gets the refusal a
 * missing project gives, naming the key they asked for and never an internal id.
 */

export type ProjectPhaseDecision =
  | { allowed: true }
  | { allowed: false; reason: 'PROJECT_HAS_RELEASE_TRAIN' };

/** Answers whether a project has a release train, inside the caller's transaction. */
export type ReleaseTrainReader = (
  projectId: string,
  tx: Prisma.TransactionClient,
) => Promise<boolean>;

/**
 * May the phase move from `current` to `next`? Only one change is ever refused: a
 * live project going back to developing while it has a release train.
 */
export function decideProjectPhaseChange(
  current: ProjectPhase,
  next: ProjectPhase,
  hasTrain: boolean,
): ProjectPhaseDecision {
  if (current === 'live' && next === 'developing' && hasTrain) {
    return { allowed: false, reason: 'PROJECT_HAS_RELEASE_TRAIN' };
  }
  return { allowed: true };
}

/** Resolve the key in this workspace, then run `gate`; a hidden project reads as missing. */
async function resolveGatedProjectId(
  key: string,
  ctx: WorkspaceContext,
  gate: (projectId: string) => Promise<void>,
  tx: Prisma.TransactionClient,
): Promise<string> {
  const project = await projectRepository.findByIdentifier(
    ctx.workspaceId,
    key.trim().toUpperCase(),
    tx,
  );
  if (!project) throw new ProjectNotFoundError(key);
  try {
    await gate(project.id);
  } catch (err) {
    if (err instanceof ProjectAccessDeniedError || err instanceof ProjectNotFoundError) {
      throw new ProjectNotFoundError(key);
    }
    throw err;
  }
  return project.id;
}

async function readPhase(
  projectId: string,
  key: string,
  tx: Prisma.TransactionClient,
): Promise<ProjectPhase> {
  const row = await projectRepository.findPhase(projectId, tx);
  if (!row) throw new ProjectNotFoundError(key);
  return row.phase;
}

export const projectPhaseService = {
  /** The stored phase, for anyone who can browse the project. */
  async getProjectPhase({
    key,
    ctx,
  }: {
    key: string;
    ctx: WorkspaceContext;
  }): Promise<ProjectPhase> {
    return withWorkspaceContext(ctx, async (tx) => {
      const projectId = await resolveGatedProjectId(
        key,
        ctx,
        (id) => projectAccessService.assertPermission(id, ctx, 'project:browse', tx),
        tx,
      );
      return readPhase(projectId, key, tx);
    });
  },

  /**
   * Set the phase and return it. The current value is read under the project's row
   * lock, so two administrators writing at once are ruled on one after the other.
   * Writing the value already held is a read.
   *
   * `hasTrain` exists so the refusal can be tested before a release train can;
   * production passes nothing and always asks the seam.
   */
  async setProjectPhase(
    { key, ctx, phase }: { key: string; ctx: WorkspaceContext; phase: ProjectPhase },
    hasTrain: ReleaseTrainReader = projectHasReleaseTrain,
  ): Promise<ProjectPhase> {
    return withWorkspaceContext(ctx, async (tx) => {
      const projectId = await resolveGatedProjectId(
        key,
        ctx,
        (id) => projectAccessService.assertCanManage(id, ctx, tx),
        tx,
      );
      await projectRepository.lockById(projectId, tx);
      const current = await readPhase(projectId, key, tx);
      if (current === phase) return current;

      const decision = decideProjectPhaseChange(current, phase, await hasTrain(projectId, tx));
      if (!decision.allowed) throw new ProjectPhaseLockedError(projectId);

      const updated = await projectRepository.updatePhase(projectId, phase, tx);
      return updated.phase;
    });
  },
};
