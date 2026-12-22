import 'server-only';

import type { PlatformAlarm, Prisma } from '@/generated/prisma/client';
import type {
  PlatformAlarmNotificationDTO,
  PlatformAlarmNotificationsDTO,
  PlatformAlarmsPageDTO,
  PlatformAlarmsViewDTO,
  PlatformPastAlarmsDTO,
} from '@/lib/dto/platformAlarms';
import { presentAlarms, toPlatformAlarmNotificationDTO } from '@/lib/mappers/platformAlarmMappers';
import { requirePlatformStaff } from '@/lib/platform/auth';
import { AlarmCursorInvalidError } from '@/lib/platformAlarms/errors';
import {
  FOCUS_PAST_WINDOW_MAX,
  INITIAL_PAST_WINDOW,
  PAST_WINDOW,
} from '@/lib/platformAlarms/paging';
import { platformStaffRepository } from '@/lib/repositories/platformStaffRepository';
import { platformAlarmNotificationRepository } from '@/lib/repositories/platformAlarmNotificationRepository';
import { platformAlarmRepository } from '@/lib/repositories/platformAlarmRepository';
import { capacityAlertStateService } from '@/lib/services/capacityAlertStateService';
import { withSystemContext } from '@/lib/workspaces/context';

/**
 * What platform staff READ about alarms — MOTIR-13115.
 *
 * ⚠️ EVERY METHOD GATES FIRST, ON FRESH STANDING. `requirePlatformStaff` reads
 * the caller's role off the `user` row on every request (never from the session),
 * so a person removed from platform staff loses these reads on their NEXT
 * request, and a person who was never staff is refused before any row is read.
 * The tables are `app.system_admin` only, so the gate is what stands between a
 * session and them. Not audited, like the capacity screen's read: Motir's own
 * operational state, no tenant row.
 */

/** The most recent ended alarms the read returns. */
export const PAST_ALARM_LIMIT = 100;
/** The most notifications one read returns. */
export const NOTIFICATION_LIMIT = 50;

/** A past alarm's place in the newest-end-first order, as a cursor string. */
function encodeCursor(row: { endedAt: Date | null; id: string }): string {
  return `${(row.endedAt ?? new Date(0)).toISOString()}|${row.id}`;
}

function decodeCursor(cursor: string): { endedAt: Date; id: string } {
  const at = cursor.indexOf('|');
  const endedAt = new Date(cursor.slice(0, at));
  const id = cursor.slice(at + 1);
  if (at < 0 || Number.isNaN(endedAt.getTime()) || id === '') throw new AlarmCursorInvalidError();
  return { endedAt, id };
}

/** One window of ended alarms and where the next older one starts (a take+1 probe). */
async function readPastWindow(
  after: { endedAt: Date; id: string } | null,
  limit: number,
  tx: Prisma.TransactionClient,
): Promise<{ rows: PlatformAlarm[]; nextCursor: string | null }> {
  const probe = await platformAlarmRepository.listEndedAfter(after, limit + 1, tx);
  const rows = probe.slice(0, limit);
  const last = rows[rows.length - 1];
  return { rows, nextCursor: probe.length > limit && last ? encodeCursor(last) : null };
}

/** A notification read for one staff member, whoever asked. */
async function readNotificationsFor(userId: string): Promise<PlatformAlarmNotificationsDTO> {
  const { rows, unreadCount } = await withSystemContext(async (tx) => ({
    rows: await platformAlarmNotificationRepository.listForRecipient(
      userId,
      NOTIFICATION_LIMIT,
      tx,
    ),
    unreadCount: await platformAlarmNotificationRepository.countUnread(userId, tx),
  }));
  return {
    unreadCount,
    notifications: rows
      .map(toPlatformAlarmNotificationDTO)
      .filter((dto): dto is PlatformAlarmNotificationDTO => dto !== null),
  };
}

/**
 * Whether `userId` holds a platform role RIGHT NOW. The bell asks it for the
 * user the app is acting as, so it names the user rather than reading a session:
 * inside a staff "View as" session the app acts as the customer, who is not staff.
 */
async function isStaffNow(userId: string): Promise<boolean> {
  const standing = await platformStaffRepository.findStandingByUserId(userId);
  return Boolean(standing?.platformRole);
}

export const platformAlarmReadService = {
  /**
   * Current and past alarms with the raised provider-capacity alerts.
   * @throws NotPlatformStaffError for a caller who is not staff, before any read.
   */
  async listAlarms(): Promise<PlatformAlarmsViewDTO> {
    await requirePlatformStaff('support');
    const [rows, capacityRaised] = await Promise.all([
      withSystemContext(async (tx) => ({
        open: await platformAlarmRepository.listOpen(tx),
        ended: await platformAlarmRepository.listEnded(PAST_ALARM_LIMIT, tx),
      })),
      capacityAlertStateService.listRaised(),
    ]);
    return {
      current: presentAlarms(rows.open),
      past: presentAlarms(rows.ended),
      capacityRaised,
    };
  },

  /**
   * The caller's own alarm notifications, newest first, with the unread count —
   * the same whichever workspace they have open, because they carry none.
   * @throws NotPlatformStaffError for a caller who is not staff.
   */
  async listMyNotifications(): Promise<PlatformAlarmNotificationsDTO> {
    const principal = await requirePlatformStaff('support');
    return readNotificationsFor(principal.userId);
  },

  /**
   * Mark the caller's alarm notifications read — only `ids` when given, all of
   * them otherwise. Answers how many it marked.
   * @throws NotPlatformStaffError for a caller who is not staff.
   */
  async markMyNotificationsRead(
    ids: readonly string[] | null,
    now: Date = new Date(),
  ): Promise<{ marked: number }> {
    const principal = await requirePlatformStaff('support');
    const marked = await withSystemContext((tx) =>
      platformAlarmNotificationRepository.markRead(principal.userId, ids, now, tx),
    );
    return { marked };
  },

  /**
   * What the alarms PAGE reads: what is on, the first window of what ended, and
   * the raised capacity alerts. `focusId` is the alarm a notification opened: an
   * ended one older than the first window is loaded too, so the page can ring it.
   * @throws NotPlatformStaffError for a caller who is not staff, before any read.
   */
  async readPage(options: { focusId?: string } = {}): Promise<PlatformAlarmsPageDTO> {
    await requirePlatformStaff('support');
    const [rows, capacityRaised] = await Promise.all([
      withSystemContext(async (tx) => {
        let window = INITIAL_PAST_WINDOW;
        const focus = options.focusId
          ? await platformAlarmRepository.findById(options.focusId, tx)
          : null;
        if (focus?.endedAt) {
          const place = await platformAlarmRepository.countEndedAtOrNewerThan(
            { endedAt: focus.endedAt, id: focus.id },
            tx,
          );
          window = Math.min(Math.max(window, place), FOCUS_PAST_WINDOW_MAX);
        }
        const [open, pastTotal, past] = await Promise.all([
          platformAlarmRepository.listOpen(tx),
          platformAlarmRepository.countEnded(tx),
          readPastWindow(null, window, tx),
        ]);
        return { open, pastTotal, past };
      }),
      capacityAlertStateService.listRaised(),
    ]);
    return {
      current: presentAlarms(rows.open),
      past: presentAlarms(rows.past.rows),
      pastTotal: rows.pastTotal,
      nextCursor: rows.past.nextCursor,
      capacityRaised,
    };
  },

  /**
   * The next older window of ended alarms, after `cursor` (the previous window's
   * `nextCursor`).
   * @throws NotPlatformStaffError for a caller who is not staff.
   * @throws AlarmCursorInvalidError for a cursor this read did not issue.
   */
  async listPast(cursor: string): Promise<PlatformPastAlarmsDTO> {
    await requirePlatformStaff('support');
    const after = decodeCursor(cursor);
    const { rows, pastTotal } = await withSystemContext(async (tx) => ({
      rows: await readPastWindow(after, PAST_WINDOW, tx),
      pastTotal: await platformAlarmRepository.countEnded(tx),
    }));
    return { past: presentAlarms(rows.rows), pastTotal, nextCursor: rows.nextCursor };
  },

  /**
   * How many alarms are on right now — the console rail's badge.
   * @throws NotPlatformStaffError for a caller who is not staff.
   */
  async countFiring(): Promise<number> {
    await requirePlatformStaff('support');
    return withSystemContext((tx) => platformAlarmRepository.countOpen(tx));
  },

  /**
   * The alarm notifications the BELL shows `userId`, or `null` when they are not
   * platform staff (the bell then shows nothing of alarms). Read on fresh
   * standing, for the user the app is acting as.
   */
  async bellFor(userId: string): Promise<PlatformAlarmNotificationsDTO | null> {
    return (await isStaffNow(userId)) ? readNotificationsFor(userId) : null;
  },

  /** `userId`'s unread alarm notifications, or `null` when they are not staff. */
  async bellUnreadCountFor(userId: string): Promise<number | null> {
    if (!(await isStaffNow(userId))) return null;
    return withSystemContext((tx) => platformAlarmNotificationRepository.countUnread(userId, tx));
  },

  /** Mark `userId`'s alarm notifications read (`null` ids = all); nothing for a non-staff user. */
  async markBellRead(
    userId: string,
    ids: readonly string[] | null,
    now: Date = new Date(),
  ): Promise<{ marked: number }> {
    if (!(await isStaffNow(userId))) return { marked: 0 };
    const marked = await withSystemContext((tx) =>
      platformAlarmNotificationRepository.markRead(userId, ids, now, tx),
    );
    return { marked };
  },
};
