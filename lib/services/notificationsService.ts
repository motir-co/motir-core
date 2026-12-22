import type { NotificationCategory, Prisma, User } from '@/generated/prisma/client';
import { withWorkspaceContext } from '@/lib/workspaces';
import { notificationRepository } from '@/lib/repositories/notificationRepository';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { userRepository } from '@/lib/repositories/userRepository';
import { toNotificationDto } from '@/lib/mappers/notificationMappers';
import { NotificationNotFoundError } from '@/lib/notifications/errors';
import type {
  MarkAllReadResultDTO,
  MarkReadResultDTO,
  NotificationsPageDTO,
  UnreadByCategoryDTO,
  UnreadCountDTO,
} from '@/lib/dto/notifications';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { toPlatformAlarmNotificationWireDTO } from '@/lib/mappers/platformAlarmMappers';
import { platformAlarmReadService } from '@/lib/services/platformAlarmReadService';

// Notifications service (Story 5.7 · Subtask 5.7.4) — the READ + mark-state
// API the bell/drawer (5.7.5) calls, over the 5.7.2 repository. Owns the
// per-user scoping, paging, transactions, DTO mapping, and typed errors. Routes
// are HTTP-only (CLAUDE.md).
//
// Two scoping gates, both enforced here:
//   * WORKSPACE — every method runs inside `withWorkspaceContext`, which binds
//     the `app.workspace_id` GUC the `notification` RLS policy reads (5.7.2's
//     deliberate design: "workspace = RLS, recipient = app filter"). Under the
//     production non-bypass `motir_app` role the policy narrows reads to the
//     active workspace; the bell is a per-workspace surface (Jira's per-site /
//     Linear's per-workspace inbox).
//   * RECIPIENT — every read/mutate filters/gates on `recipientUserId ===
//     ctx.userId`. A notification belongs to exactly ONE recipient; another
//     user's row (or one in another workspace) reads as 404 — never 403, never
//     leaking that it exists (finding #44). So the only typed error is
//     NotificationNotFoundError.
//
// Inline-edit contract (the inline-edit-no-whole-tree-refresh memory): the
// mark-read / mark-all-read mutations RETURN the fresh `unreadCount` (and the
// updated row) so the caller updates the badge + row from the RESPONSE, never a
// tree re-fetch. The bell/drawer (5.7.5) trusts its own success — no
// `router.refresh()` / `revalidatePath` fan-out (that fan-out is what caused
// the revert bug the memory records).
//
// Scale (finding #57): the feed read is cursor-paged (take 20 + "Show more"),
// the unread count is the 5.7.2 partial-index aggregate, mark-all is one bulk
// UPDATE — never a load-all or a per-row client loop (the JRACLOUD-85017
// anti-pattern).

/** The drawer's page size — the newest window the feed renders (finding #57). */
export const NOTIFICATION_PAGE_SIZE = 20;

export interface ListNotificationsOptions {
  /** Resume strictly AFTER this notification id (the previous page's last row). */
  cursor?: string;
  /** Narrow to one drawer tab (`direct` | `watching`); omitted = both. */
  category?: NotificationCategory;
}

/**
 * Resolve the actor users a page of notifications references, batched into ONE
 * read (no N+1). Returns a Map for the mapper; missing actors (deleted →
 * SetNull, or a null actorId) simply have no entry and render as "no actor".
 */
async function resolveActors(
  actorIds: (string | null)[],
  tx: Prisma.TransactionClient,
): Promise<Map<string, User>> {
  const ids = [...new Set(actorIds.filter((id): id is string => id !== null))];
  const actors = await userRepository.findByIds(ids, tx);
  return new Map(actors.map((u) => [u.id, u]));
}

/**
 * The per-drawer-tab unread breakdown (bug 8.8.1) — one category-scoped unread
 * count per tab, both index-backed (the partial `notification_unread_idx`),
 * read in parallel. The GLOBAL `unreadCount` the bell badge shows is the SUM of
 * these (the `NotificationCategory` enum is exactly `direct | watching`), so the
 * drawer reports the sum to the bell while each tab badge reads its own entry.
 */
/**
 * The ids of the workspace's projects the reader can ENTER (Story MOTIR-6169 ·
 * MOTIR-6549) — computed ONCE per call and handed to every read in it, so the
 * feed, its totals and the badge agree. It is `filterBrowsable`, the same
 * predicate the project switcher uses, so the inbox can never show a project the
 * switcher hides. Archived projects are candidates too: archiving is not a loss
 * of entry, and a notification about one stays for whoever could open it.
 */
async function enterableProjectIds(
  ctx: ServiceContext,
  tx: Prisma.TransactionClient,
): Promise<string[]> {
  const projects = await projectRepository.findAccessRowsByWorkspace(ctx.workspaceId, tx);
  const enterable = await projectAccessService.filterBrowsable(projects, ctx, tx);
  return enterable.map((p) => p.id);
}

async function unreadByCategory(
  recipientUserId: string,
  tx: Prisma.TransactionClient,
  enterable: readonly string[],
): Promise<UnreadByCategoryDTO> {
  const [direct, watching] = await Promise.all([
    notificationRepository.countUnreadByRecipient(
      recipientUserId,
      { category: 'direct', enterableProjectIds: enterable },
      tx,
    ),
    notificationRepository.countUnreadByRecipient(
      recipientUserId,
      { category: 'watching', enterableProjectIds: enterable },
      tx,
    ),
  ]);
  return { direct, watching };
}

/** Global unread total = the sum of the per-tab breakdown (the bell badge). */
function totalUnread(byCategory: UnreadByCategoryDTO): number {
  return byCategory.direct + byCategory.watching;
}

/**
 * Fold a platform staff member's ALARM notifications into a feed window
 * (MOTIR-13116). They live in their own table, with no workspace, so they are read
 * outside the workspace transaction, for the user the app is acting as, on fresh
 * standing: a person who is not staff gets the window untouched and sees no alarm.
 *
 * Their unread count joins `unreadCount` and the Direct tab's count; the rows
 * themselves ride on the first window of the Direct tab only (they are always
 * Direct, and sit above the ordinary rows).
 */
async function withAlarmNotifications(
  page: NotificationsPageDTO,
  options: ListNotificationsOptions,
  ctx: ServiceContext,
): Promise<NotificationsPageDTO> {
  const alarms = await platformAlarmReadService.bellFor(ctx.userId);
  if (alarms === null) return page;
  const withCounts: NotificationsPageDTO = {
    ...page,
    unreadCount: page.unreadCount + alarms.unreadCount,
    unreadByCategory: {
      ...page.unreadByCategory,
      direct: page.unreadByCategory.direct + alarms.unreadCount,
    },
  };
  const showsRows = !options.cursor && options.category !== 'watching';
  return showsRows
    ? { ...withCounts, alarms: alarms.notifications.map(toPlatformAlarmNotificationWireDTO) }
    : withCounts;
}

/** A mutation's counts with the caller's unread alarm notifications added (MOTIR-13116). */
async function withAlarmUnread<
  T extends { unreadCount: number; unreadByCategory: UnreadByCategoryDTO },
>(result: T, ctx: ServiceContext): Promise<T> {
  const alarmUnread = await platformAlarmReadService.bellUnreadCountFor(ctx.userId);
  if (!alarmUnread) return result;
  return {
    ...result,
    unreadCount: result.unreadCount + alarmUnread,
    unreadByCategory: {
      ...result.unreadByCategory,
      direct: result.unreadByCategory.direct + alarmUnread,
    },
  };
}

export const notificationsService = {
  /**
   * One cursor-paged window of the caller's feed (take 20), with the total +
   * unread counts and the next-page cursor. Scoped to `ctx.userId`; optionally
   * narrowed to one drawer tab. NEVER a load-all (finding #57): a take+1 probe
   * decides `nextCursor` without a second round-trip, and the two counts come
   * from cheap aggregates (the unread one index-backed).
   */
  async listNotifications(
    options: ListNotificationsOptions,
    ctx: ServiceContext,
  ): Promise<NotificationsPageDTO> {
    const page = await withWorkspaceContext(ctx, async (tx) => {
      // Entry is honoured at READ time (MOTIR-6549): a project the reader can no
      // longer enter drops out of the feed and the counts at once, and comes back
      // if they are let in again — nothing is deleted.
      const enterable = await enterableProjectIds(ctx, tx);
      // take+1 probes for a next page without a second read.
      const window = await notificationRepository.listByRecipient(
        ctx.userId,
        {
          take: NOTIFICATION_PAGE_SIZE + 1,
          cursor: options.cursor,
          category: options.category,
          enterableProjectIds: enterable,
        },
        tx,
      );
      const rows = window.slice(0, NOTIFICATION_PAGE_SIZE);
      const hasMore = window.length > NOTIFICATION_PAGE_SIZE;

      const [actorsById, totalCount, byCategory] = await Promise.all([
        resolveActors(
          rows.map((r) => r.actorId),
          tx,
        ),
        notificationRepository.countByRecipient(
          ctx.userId,
          { category: options.category, enterableProjectIds: enterable },
          tx,
        ),
        unreadByCategory(ctx.userId, tx, enterable),
      ]);

      return {
        notifications: rows.map((row) => toNotificationDto(row, actorsById)),
        totalCount,
        unreadCount: totalUnread(byCategory),
        unreadByCategory: byCategory,
        nextCursor: hasMore ? (rows[rows.length - 1]?.id ?? null) : null,
      };
    });
    return withAlarmNotifications(page, options, ctx);
  },

  /**
   * The bell-badge aggregate — the cheap partial-index unread count for the
   * active workspace + caller. A single fast query (the badge poll calls it on
   * an interval), never a row fetch.
   */
  async getUnreadCount(ctx: ServiceContext): Promise<UnreadCountDTO> {
    const { unreadCount } = await withWorkspaceContext(ctx, async (tx) => {
      const unreadCount = await notificationRepository.countUnreadByRecipient(
        ctx.userId,
        { enterableProjectIds: await enterableProjectIds(ctx, tx) },
        tx,
      );
      return { unreadCount };
    });
    // A platform staff member's unread alarms count once each (MOTIR-13116).
    const alarmUnread = await platformAlarmReadService.bellUnreadCountFor(ctx.userId);
    return { unreadCount: unreadCount + (alarmUnread ?? 0) };
  },

  /**
   * Mark ONE notification the caller owns read. Idempotent — an already-read
   * row is a no-op (its `readAt` is left untouched). Returns the updated row +
   * the fresh `unreadCount` so the caller updates the badge from the RESPONSE
   * (the inline-edit contract). A row that doesn't exist, belongs to another
   * user, or lives in another workspace reads as 404 (finding #44).
   */
  async markRead(notificationId: string, ctx: ServiceContext): Promise<MarkReadResultDTO> {
    const result = await withWorkspaceContext(ctx, async (tx) => {
      const existing = await notificationRepository.findById(notificationId, tx);
      if (
        !existing ||
        existing.recipientUserId !== ctx.userId ||
        existing.workspaceId !== ctx.workspaceId
      ) {
        throw new NotificationNotFoundError(notificationId);
      }

      const row =
        existing.readAt === null
          ? await notificationRepository.markRead(notificationId, new Date(), tx)
          : existing;

      const enterable = await enterableProjectIds(ctx, tx);
      const [actorsById, byCategory] = await Promise.all([
        resolveActors([row.actorId], tx),
        unreadByCategory(ctx.userId, tx, enterable),
      ]);

      return {
        notification: toNotificationDto(row, actorsById),
        unreadCount: totalUnread(byCategory),
        unreadByCategory: byCategory,
      };
    });
    return withAlarmUnread(result, ctx);
  },

  /**
   * Mark ALL of the caller's unread notifications read in ONE bulk statement
   * (the "Mark all as read" action — the 5.7.2 `updateMany`, not a per-row
   * client loop). Returns the new `unreadCount` (zero) for the same
   * update-from-the-response reason.
   */
  async markAllRead(ctx: ServiceContext): Promise<MarkAllReadResultDTO> {
    const result = await withWorkspaceContext(ctx, async (tx) => {
      await notificationRepository.markAllReadByRecipient(ctx.userId, new Date(), tx);
      const byCategory = await unreadByCategory(ctx.userId, tx, await enterableProjectIds(ctx, tx));
      return { unreadCount: totalUnread(byCategory), unreadByCategory: byCategory };
    });
    // "Mark all as read" clears a staff member's alarm notifications too.
    await platformAlarmReadService.markBellRead(ctx.userId, null);
    return result;
  },
};
