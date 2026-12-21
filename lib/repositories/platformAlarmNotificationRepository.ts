import { randomUUID } from 'node:crypto';
import type { PlatformAlarm, PlatformAlarmNotification, Prisma } from '@/generated/prisma/client';
import type { AlarmNotificationKind } from '@/lib/platformAlarms/vocabulary';

// Data access for staff members' alarm notifications (MOTIR-13115): ONE row per
// (alarm, recipient). Every method takes the caller's `withSystemContext`
// transaction — the table is `app.system_admin` only, and the staff read is gated
// by the service on fresh platform standing.

export type PlatformAlarmNotificationWithAlarm = PlatformAlarmNotification & {
  alarm: PlatformAlarm;
};

export const platformAlarmNotificationRepository = {
  /**
   * Tell every recipient about the alarm: insert their row, or move the row they
   * already have to `kind` and `notifiedAt` and make it unread again. ONE
   * statement, so a reminder is one entry per person however many have been sent.
   */
  async notify(
    alarmId: string,
    recipientUserIds: readonly string[],
    kind: AlarmNotificationKind,
    notifiedAt: Date,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    if (recipientUserIds.length === 0) return;
    const ids = recipientUserIds.map(() => randomUUID());
    const at = notifiedAt.toISOString();
    await tx.$executeRaw`
      INSERT INTO "platform_alarm_notification"
        ("id", "alarm_id", "recipient_user_id", "kind", "notified_at")
      SELECT r."id", ${alarmId}, r."recipient", ${kind},
             (${at}::timestamptz AT TIME ZONE 'UTC')
        FROM unnest(${ids}::text[], ${[...recipientUserIds]}::text[]) AS r("id", "recipient")
      ON CONFLICT ("alarm_id", "recipient_user_id") DO UPDATE
        SET "kind" = EXCLUDED."kind",
            "notified_at" = EXCLUDED."notified_at",
            "read_at" = NULL
    `;
  },

  /** One person's notifications, newest first, each with its alarm. */
  async listForRecipient(
    recipientUserId: string,
    limit: number,
    tx: Prisma.TransactionClient,
  ): Promise<PlatformAlarmNotificationWithAlarm[]> {
    return tx.platformAlarmNotification.findMany({
      where: { recipientUserId },
      include: { alarm: true },
      orderBy: [{ notifiedAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
  },

  async countUnread(recipientUserId: string, tx: Prisma.TransactionClient): Promise<number> {
    return tx.platformAlarmNotification.count({ where: { recipientUserId, readAt: null } });
  },

  /** Mark one person's unread notifications read — only the named ones when
   *  `ids` is given, all of them otherwise. Answers how many it marked. */
  async markRead(
    recipientUserId: string,
    ids: readonly string[] | null,
    readAt: Date,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const { count } = await tx.platformAlarmNotification.updateMany({
      where: { recipientUserId, readAt: null, ...(ids ? { id: { in: [...ids] } } : {}) },
      data: { readAt },
    });
    return count;
  },
};
