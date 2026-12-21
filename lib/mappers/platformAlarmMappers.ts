import type { PlatformAlarm } from '@/generated/prisma/client';
import type { PlatformAlarmDTO, PlatformAlarmNotificationDTO } from '@/lib/dto/platformAlarms';
import { isAlarmNotificationKind, isAlarmSource } from '@/lib/platformAlarms/vocabulary';
import type { PlatformAlarmNotificationWithAlarm } from '@/lib/repositories/platformAlarmNotificationRepository';

/** An episode row → its DTO, or `null` for a row whose source this build does not know. */
export function toPlatformAlarmDTO(row: PlatformAlarm): PlatformAlarmDTO | null {
  if (!isAlarmSource(row.source)) return null;
  return {
    id: row.id,
    source: row.source,
    name: row.name,
    summary: row.summary,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    lastRemindedAt: row.lastRemindedAt,
  };
}

/** A notification row → its DTO, or `null` for a row this build does not know. */
export function toPlatformAlarmNotificationDTO(
  row: PlatformAlarmNotificationWithAlarm,
): PlatformAlarmNotificationDTO | null {
  const alarm = toPlatformAlarmDTO(row.alarm);
  if (alarm === null || !isAlarmNotificationKind(row.kind)) return null;
  return { id: row.id, kind: row.kind, notifiedAt: row.notifiedAt, readAt: row.readAt, alarm };
}

export function presentAlarms(rows: readonly PlatformAlarm[]): PlatformAlarmDTO[] {
  return rows.map(toPlatformAlarmDTO).filter((dto): dto is PlatformAlarmDTO => dto !== null);
}
