import type { Prisma } from '@/generated/prisma/client';
import type { AppsRoomPageDto } from '@/lib/dto/appsRoom';
import { decodeAppsCursor, encodeAppsCursor } from '@/lib/hosting/appsRoomCursor';
import { toAppsRoomRowDto } from '@/lib/mappers/appsRoomMappers';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectsService } from '@/lib/services/projectsService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { withWorkspaceContext } from '@/lib/workspaces/context';

// The Apps settings room's read (Story MOTIR-13080 · MOTIR-13358): one page of a project's
// running built apps, newest first, with a cursor for the next page.
//
// ACCESS: both reads are gated on the project's browse key before anything is listed, so a
// caller who cannot browse reads the same as a project that does not exist.
//
// TRANSACTIONS + RLS: `build_record` is a workspace tenant table, so the read runs inside
// `withWorkspaceContext` bound to the actor and the project. It writes nothing.

/** How many running apps one page of the Apps room holds (the design's many-apps page). */
export const APPS_ROOM_PAGE_SIZE = 10;

type Position = { createdAt: Date; id: string };

/** Read one page plus one row, keep one page, and name the next from the last row kept. */
async function readPage(
  projectId: string,
  projectName: string,
  after: Position | null,
  tx: Prisma.TransactionClient,
): Promise<AppsRoomPageDto> {
  const rows = await buildRecordRepository.listRunningByProject(
    projectId,
    { after, take: APPS_ROOM_PAGE_SIZE + 1 },
    tx,
  );
  const kept = rows.slice(0, APPS_ROOM_PAGE_SIZE);
  const last = kept.at(-1);
  const hasMore = rows.length > APPS_ROOM_PAGE_SIZE;
  return {
    apps: kept.map((row) => toAppsRoomRowDto(row, projectName)),
    nextCursor:
      hasMore && last
        ? encodeAppsCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
        : null,
  };
}

export const appsRoomService = {
  /**
   * The first page of the project's running built apps. A caller who cannot browse the
   * project is refused with `ProjectNotFoundError`.
   */
  async listRunningApps(projectId: string, actor: ServiceContext): Promise<AppsRoomPageDto> {
    await projectAccessService.assertPermission(projectId, actor, 'project:browse');
    return withWorkspaceContext(
      { userId: actor.userId, workspaceId: actor.workspaceId, projectId },
      async (tx) => {
        const project = await projectRepository.findById(projectId, tx);
        if (!project) throw new ProjectNotFoundError(projectId);
        return readPage(projectId, project.name, null, tx);
      },
    );
  },

  /**
   * The page after `cursor` (the first page when it is null) of the running built apps of
   * the project `projectKey` names. An unreadable cursor is refused with
   * `InvalidAppsCursorError` before anything is read; an unknown key and a caller who
   * cannot browse are both refused with `ProjectNotFoundError`. A cursor past the last
   * running app answers an empty page.
   */
  async listRunningAppsPage(
    projectKey: string,
    cursor: string | null,
    actor: ServiceContext,
  ): Promise<AppsRoomPageDto> {
    const position = cursor === null ? null : decodeAppsCursor(cursor);
    const project = await projectsService.getByKey(projectKey, actor);
    return withWorkspaceContext(
      { userId: actor.userId, workspaceId: actor.workspaceId, projectId: project.id },
      (tx) =>
        readPage(
          project.id,
          project.name,
          position && { createdAt: new Date(position.createdAt), id: position.id },
          tx,
        ),
    );
  },
};
