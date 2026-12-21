import type { PlatformAlarm, Prisma } from '@/generated/prisma/client';
import type { AlarmSource } from '@/lib/platformAlarms/vocabulary';

// Data access for platform alarm EPISODES (MOTIR-13115). Every method takes the
// caller's `withSystemContext` transaction: the table is `app.system_admin` only.
// A write that races another is serialised by `lockKey`, and the partial unique
// index `platform_alarm_one_open_per_key` is the backstop under it.

export interface NewAlarmRow {
  source: AlarmSource;
  alarmKey: string;
  name: string;
  summary: string;
  startedAt: Date;
}

/** An alarm that was still on past the reminder interval, claimed for a reminder. */
export interface ClaimedAlarm {
  id: string;
  name: string;
}

export const platformAlarmRepository = {
  /**
   * Hold a transaction-scoped lock on one alarm key, so two deliveries of the
   * same message (or a start and an end) are applied one after the other. Released
   * at commit. The key is hashed to the lock's 64-bit space.
   */
  async lockKey(alarmKey: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${alarmKey}, 0))`;
  },

  /** The key's most recent episode (open or ended), or `null` when it never alarmed. */
  async findLatestByKey(
    alarmKey: string,
    tx: Prisma.TransactionClient,
  ): Promise<PlatformAlarm | null> {
    return tx.platformAlarm.findFirst({
      where: { alarmKey },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    });
  },

  async insertOpen(row: NewAlarmRow, tx: Prisma.TransactionClient): Promise<PlatformAlarm> {
    return tx.platformAlarm.create({ data: row });
  },

  /** End an episode. True when THIS call ended it (it was still open). */
  async close(id: string, endedAt: Date, tx: Prisma.TransactionClient): Promise<boolean> {
    const { count } = await tx.platformAlarm.updateMany({
      where: { id, endedAt: null },
      data: { endedAt },
    });
    return count > 0;
  },

  /**
   * Claim every alarm that is still on and was last told about (its last
   * reminder, or its start when it has had none) at or before `cutoff`, by
   * stamping `lastRemindedAt = now`. ONE statement, so of two passes racing each
   * alarm is claimed by exactly one.
   */
  async claimDueReminders(
    now: Date,
    cutoff: Date,
    tx: Prisma.TransactionClient,
  ): Promise<ClaimedAlarm[]> {
    // `TIMESTAMP(3)` holds UTC wall time: bind each instant as ISO and convert it
    // explicitly so the session's time zone can never shift it.
    const nowIso = now.toISOString();
    const cutoffIso = cutoff.toISOString();
    return tx.$queryRaw<ClaimedAlarm[]>`
      UPDATE "platform_alarm"
         SET "last_reminded_at" = (${nowIso}::timestamptz AT TIME ZONE 'UTC')
       WHERE "ended_at" IS NULL
         AND coalesce("last_reminded_at", "started_at")
               <= (${cutoffIso}::timestamptz AT TIME ZONE 'UTC')
      RETURNING "id", "name"
    `;
  },

  /** Every alarm that is on, longest-running first. */
  async listOpen(tx: Prisma.TransactionClient): Promise<PlatformAlarm[]> {
    return tx.platformAlarm.findMany({
      where: { endedAt: null },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
    });
  },

  /** The most recent ended alarms, newest end first. */
  async listEnded(limit: number, tx: Prisma.TransactionClient): Promise<PlatformAlarm[]> {
    return tx.platformAlarm.findMany({
      where: { endedAt: { not: null } },
      orderBy: [{ endedAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
  },

  /** How many alarms are on right now. */
  async countOpen(tx: Prisma.TransactionClient): Promise<number> {
    return tx.platformAlarm.count({ where: { endedAt: null } });
  },

  /** How many alarms have ended. */
  async countEnded(tx: Prisma.TransactionClient): Promise<number> {
    return tx.platformAlarm.count({ where: { endedAt: { not: null } } });
  },

  /**
   * One window of ended alarms, newest end first, resuming strictly AFTER
   * `after` (an ended alarm's `(endedAt, id)`) — keyset paging, so an alarm that
   * ends while the list is open shifts nothing already loaded.
   */
  async listEndedAfter(
    after: { endedAt: Date; id: string } | null,
    limit: number,
    tx: Prisma.TransactionClient,
  ): Promise<PlatformAlarm[]> {
    return tx.platformAlarm.findMany({
      where: {
        endedAt: { not: null },
        ...(after
          ? {
              OR: [
                { endedAt: { lt: after.endedAt } },
                { endedAt: after.endedAt, id: { lt: after.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ endedAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
  },

  async findById(id: string, tx: Prisma.TransactionClient): Promise<PlatformAlarm | null> {
    return tx.platformAlarm.findUnique({ where: { id } });
  },

  /** How many ended alarms come at or before this one in the newest-end-first order. */
  async countEndedAtOrNewerThan(
    row: { endedAt: Date; id: string },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    return tx.platformAlarm.count({
      where: {
        endedAt: { not: null },
        OR: [{ endedAt: { gt: row.endedAt } }, { endedAt: row.endedAt, id: { gte: row.id } }],
      },
    });
  },
};
