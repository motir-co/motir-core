import { motirSystemContext, SystemPrincipalNotProvisionedError } from '@/lib/ai/serviceAuth';
import type { ServiceContext } from '@/lib/workItems/serviceContext';

/** Who a monitor connection's automatic writes are made as. */
export interface MonitorWriter {
  ctx: ServiceContext;
  /** Which identity `ctx` is, so a refusal can name the right one. */
  as: 'motir' | 'binder';
}

/**
 * THE ONE ANSWER to "whose name goes on what a monitor makes Motir write" — the
 * filed bug (MOTIR-13797), then its write-up, its synced assignee and the "issue is
 * gone" comment (MOTIR-13816). A machine did all of it, so it is Motir's.
 */
export const monitorWriterService = {
  /**
   * The Motir system account in the connection's workspace. A deployment without
   * that account — a self-hosted build, which provisions none — writes as the
   * connection's BINDER, the person who asked for these bugs. `null` when it has
   * neither; nobody else is ever substituted, so the caller writes nothing.
   *
   * ⚠️ `workspaceId` must come from a stored row (the connection's own), as
   * `motirSystemContext` requires.
   */
  async resolveWriter(connection: {
    workspaceId: string;
    boundByUserId: string | null;
  }): Promise<MonitorWriter | null> {
    const { workspaceId, boundByUserId } = connection;
    try {
      return { ctx: await motirSystemContext(workspaceId), as: 'motir' };
    } catch (err) {
      if (!(err instanceof SystemPrincipalNotProvisionedError)) throw err;
    }
    return boundByUserId ? { ctx: { userId: boundByUserId, workspaceId }, as: 'binder' } : null;
  },
};
