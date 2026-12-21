import 'server-only';

import type {
  PlatformAlarmNotificationDTO,
  PlatformAlarmNotificationsDTO,
  PlatformAlarmsViewDTO,
} from '@/lib/dto/platformAlarms';
import { presentAlarms, toPlatformAlarmNotificationDTO } from '@/lib/mappers/platformAlarmMappers';
import { requirePlatformStaff } from '@/lib/platform/auth';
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
    const { rows, unreadCount } = await withSystemContext(async (tx) => ({
      rows: await platformAlarmNotificationRepository.listForRecipient(
        principal.userId,
        NOTIFICATION_LIMIT,
        tx,
      ),
      unreadCount: await platformAlarmNotificationRepository.countUnread(principal.userId, tx),
    }));
    return {
      unreadCount,
      notifications: rows
        .map(toPlatformAlarmNotificationDTO)
        .filter((dto): dto is PlatformAlarmNotificationDTO => dto !== null),
    };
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
};
