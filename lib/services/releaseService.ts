import type { Prisma, Release } from '@/generated/prisma/client';
import type {
  CreateReleaseInput,
  FilterReleasesDto,
  ProjectReleaseDto,
  UpdateReleaseInput,
} from '@/lib/dto/releases';
import { toProjectReleaseDto } from '@/lib/mappers/releaseMappers';
import { PRISMA_UNIQUE_VIOLATION } from '@/lib/prisma/uniqueViolation';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import {
  ProjectNotLiveError,
  ReleaseAlreadyReleasedError,
  ReleaseDateInvalidError,
  ReleaseHasCardsError,
  ReleaseNotFoundError,
  ReleaseVersionRequiredError,
  ReleaseVersionTakenError,
  ReleaseVersionTooLongError,
} from '@/lib/releases/errors';
import { RELEASE_VERSION_MAX_LENGTH } from '@/lib/releases/limits';
import { dateOf, isReleaseOpen } from '@/lib/releases/releaseDay';
import { releaseNotOpen } from '@/lib/releases/releaseNotOpen';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { releaseRepository } from '@/lib/repositories/releaseRepository';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { moveCardsOfRelease, RELEASE_SAVE_BUDGET } from '@/lib/services/releaseCardWrites';
import {
  withWorkspaceContext,
  type TransactionBudget,
  type WorkspaceContext,
} from '@/lib/workspaces/context';
import type { ServiceContext } from '@/lib/workItems/serviceContext';

/**
 * A live project's RELEASES (Story MOTIR-7138 · MOTIR-13852): the one place they are read
 * and changed. A release is a version on a calendar day with an optional description.
 * Nothing here marks one released.
 *
 * ── The order of the refusals ────────────────────────────────────────────────
 * Who can't browse the project hears that it is missing, whatever its phase. Then the
 * phase answers everyone else alike, an administrator included. Only then is a write's
 * permission asked, then the release, and last the values sent.
 *
 * ── The lock ─────────────────────────────────────────────────────────────────
 * ⚠️ EVERY WRITE TAKES THE PROJECT'S ROW FIRST, as `setProjectPhase` does, and reads the
 * phase and the release only once it has it. That is what keeps a project from becoming
 * developing while a release is being stored, and what makes an edit see the release as
 * it is. A later writer that marks a release released must take the same lock.
 */

export interface Keyed {
  key: string;
  ctx: WorkspaceContext;
}

/** Resolve the key for someone who can browse it; every other answer is a missing project. */
export async function browsableProjectId({ key, ctx }: Keyed, tx: Prisma.TransactionClient) {
  const project = await projectRepository.findByIdentifier(
    ctx.workspaceId,
    key.trim().toUpperCase(),
    tx,
  );
  if (!project) throw new ProjectNotFoundError(key);
  try {
    await projectAccessService.assertPermission(project.id, ctx, 'project:browse', tx);
  } catch (err) {
    // The gate names the internal id: answer with the key that was asked for.
    if (err instanceof ProjectNotFoundError) throw new ProjectNotFoundError(key);
    throw err;
  }
  return project.id;
}

export async function assertLive(projectId: string, key: string, tx: Prisma.TransactionClient) {
  const row = await projectRepository.findPhase(projectId, tx);
  if (!row) throw new ProjectNotFoundError(key);
  if (row.phase !== 'live') throw new ProjectNotLiveError(projectId);
}

/** Run one write under the project's row lock, for an administrator of a live project. */
async function write<T>(
  at: Keyed,
  run: (projectId: string, tx: Prisma.TransactionClient) => Promise<T>,
  { tx: given, budget }: { tx?: Prisma.TransactionClient; budget?: TransactionBudget } = {},
): Promise<T> {
  const body = async (tx: Prisma.TransactionClient) => {
    const projectId = await browsableProjectId(at, tx);
    await projectRepository.lockById(projectId, tx);
    await assertLive(projectId, at.key, tx);
    await projectAccessService.assertCanManage(projectId, at.ctx, tx);
    return run(projectId, tx);
  };
  return given ? body(given) : withWorkspaceContext(at.ctx, body, budget);
}

/** The release an edit or a delete may still change. */
async function assertChangeable(
  releaseId: string,
  projectId: string,
  workspaceId: string,
  tx: Prisma.TransactionClient,
): Promise<Release> {
  const release = await releaseRepository.findById(releaseId, projectId, workspaceId, tx);
  if (!release) throw new ReleaseNotFoundError(releaseId);
  if (release.stage === 'released') throw new ReleaseAlreadyReleasedError(releaseId);
  return release;
}

/** Where a deleted release's cards go: an open release of its project, or null for none. */
async function cardsGoTo(
  { id, projectId, workspaceId }: Release,
  moveCardsTo: string | null | undefined,
  tx: Prisma.TransactionClient,
): Promise<Release | null> {
  if (moveCardsTo === undefined) {
    const counts = await workItemRepository.countInReleaseByStatus(id, workspaceId, tx);
    const cardCount = counts.reduce((sum, { cards }) => sum + cards, 0);
    if (cardCount > 0) throw new ReleaseHasCardsError(cardCount);
  }
  if (!moveCardsTo) return null;
  const releases = await releaseRepository.listByProject(projectId, workspaceId, tx);
  const others = releases.filter((other) => other.id !== id);
  const target = others.find((other) => other.id === moveCardsTo);
  if (!target) throw new ReleaseNotFoundError(moveCardsTo);
  if (!isReleaseOpen(target)) throw releaseNotOpen(others);
  return target;
}

function versionOf(typed: string): string {
  const version = typed.trim();
  if (version === '') throw new ReleaseVersionRequiredError();
  if (version.length > RELEASE_VERSION_MAX_LENGTH) throw new ReleaseVersionTooLongError();
  return version;
}

function releaseDateOf(typed: string): Date {
  const date = dateOf(typed);
  if (!date) throw new ReleaseDateInvalidError();
  return date;
}

/** As typed, unless it says nothing. */
const descriptionOf = (typed: string | null): string | null =>
  typed === null || typed.trim() === '' ? null : typed;

/** Turn the database's answer to a used version into the refusal that names it. */
async function claimingVersion(
  version: string | undefined,
  store: () => Promise<Release>,
): Promise<Release> {
  try {
    return await store();
  } catch (err) {
    // The version is the only value a release shares a unique key with.
    if (version !== undefined && (err as { code?: unknown }).code === PRISMA_UNIQUE_VIOLATION) {
      throw new ReleaseVersionTakenError(version);
    }
    throw err;
  }
}

/** The planned ones first, soonest first, then the released ones, latest first. */
const inListOrder = (rows: Release[]): Release[] => [
  ...rows.filter((row) => row.stage === 'planned'),
  ...rows.filter((row) => row.stage === 'released').reverse(),
];

export const releaseService = {
  /** The project's releases as a person reads them. */
  async listReleases(at: Keyed): Promise<ProjectReleaseDto[]> {
    const rows = await withWorkspaceContext(at.ctx, async (tx) => {
      const projectId = await browsableProjectId(at, tx);
      await assertLive(projectId, at.key, tx);
      return releaseRepository.listByProject(projectId, at.ctx.workspaceId, tx);
    });
    return inListOrder(rows).map(toProjectReleaseDto);
  },

  /**
   * The releases a project's filters offer, and name where a filter is shown as text
   * (MOTIR-13923). A project that is not live has none, which is an answer and no refusal.
   * `offer: false` names them without offering them.
   */
  async listForFilter({
    projectId,
    ctx,
    offer = true,
  }: {
    projectId: string;
    ctx: ServiceContext;
    offer?: boolean;
  }): Promise<FilterReleasesDto> {
    return withWorkspaceContext(ctx, async (tx) => {
      await projectAccessService.assertPermission(projectId, ctx, 'project:browse', tx);
      const project = await projectRepository.findPhase(projectId, tx);
      if (project?.phase !== 'live') return { offered: false, releases: [] };
      const rows = await releaseRepository.listByProject(projectId, ctx.workspaceId, tx);
      return {
        offered: offer,
        releases: inListOrder(rows).map(({ id, version }) => ({ id, version })),
      };
    });
  },

  /** With a caller's `tx`, which must come from `withWorkspaceContext` with the same `ctx`. */
  async createRelease(
    { input, ...at }: Keyed & { input: CreateReleaseInput },
    tx?: Prisma.TransactionClient,
  ): Promise<ProjectReleaseDto> {
    const create = async (projectId: string, tx: Prisma.TransactionClient) => {
      const version = versionOf(input.version);
      const releaseDate = releaseDateOf(input.releaseDate);
      const row = await claimingVersion(version, () =>
        releaseRepository.create(
          {
            workspaceId: at.ctx.workspaceId,
            projectId,
            version,
            releaseDate,
            description: descriptionOf(input.description),
          },
          tx,
        ),
      );
      return toProjectReleaseDto(row);
    };
    return write(at, create, { tx });
  },

  /** A field left out keeps its stored value, and a null description clears it. */
  async updateRelease({
    releaseId,
    input,
    ...at
  }: Keyed & { releaseId: string; input: UpdateReleaseInput }): Promise<ProjectReleaseDto> {
    const { workspaceId } = at.ctx;
    return write(at, async (projectId, tx) => {
      await assertChangeable(releaseId, projectId, workspaceId, tx);
      const version = input.version === undefined ? undefined : versionOf(input.version);
      const releaseDate =
        input.releaseDate === undefined ? undefined : releaseDateOf(input.releaseDate);
      const description =
        input.description === undefined ? undefined : descriptionOf(input.description);
      const row = await claimingVersion(version, () =>
        releaseRepository.update(
          releaseId,
          projectId,
          workspaceId,
          { version, releaseDate, description },
          tx,
        ),
      );
      return toProjectReleaseDto(row);
    });
  },

  /**
   * Its cards go in the same save (MOTIR-13922): to the open release `moveCardsTo` names, or
   * out of any for null. Left out, no choice was made, and a release that has cards is
   * refused with their number: one put in a moment ago is never taken out unasked. The cards
   * take no permission of their own, because deleting the release is what moves them.
   */
  async deleteRelease({
    releaseId,
    moveCardsTo,
    ...at
  }: Keyed & { releaseId: string; moveCardsTo?: string | null }): Promise<void> {
    const { workspaceId } = at.ctx;
    await write(
      at,
      async (projectId, tx) => {
        const release = await assertChangeable(releaseId, projectId, workspaceId, tx);
        const target = await cardsGoTo(release, moveCardsTo, tx);
        await moveCardsOfRelease(release, target, at.ctx, tx);
        await releaseRepository.delete(releaseId, projectId, workspaceId, tx);
      },
      { budget: RELEASE_SAVE_BUDGET },
    );
  },
};
