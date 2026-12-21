import type { PlatformAlarm } from '@/generated/prisma/client';
import type { CapacityRaisedAlertDTO } from '@/lib/dto/capacityAlerts';
import type {
  CapacityRaisedAlertWireDTO,
  PlatformAlarmDTO,
  PlatformAlarmNotificationDTO,
  PlatformAlarmNotificationWireDTO,
  PlatformAlarmWireDTO,
} from '@/lib/dto/platformAlarms';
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

/** An alarm DTO → the shape a client component or the bell takes (ISO strings). */
export function toPlatformAlarmWireDTO(alarm: PlatformAlarmDTO): PlatformAlarmWireDTO {
  return {
    id: alarm.id,
    source: alarm.source,
    name: alarm.name,
    summary: alarm.summary,
    startedAt: alarm.startedAt.toISOString(),
    endedAt: alarm.endedAt?.toISOString() ?? null,
    lastRemindedAt: alarm.lastRemindedAt?.toISOString() ?? null,
  };
}

export function toCapacityRaisedAlertWireDTO(
  alert: CapacityRaisedAlertDTO,
): CapacityRaisedAlertWireDTO {
  return { ...alert, raisedAt: alert.raisedAt.toISOString() };
}

export function toPlatformAlarmNotificationWireDTO(
  notification: PlatformAlarmNotificationDTO,
): PlatformAlarmNotificationWireDTO {
  return {
    id: notification.id,
    kind: notification.kind,
    notifiedAt: notification.notifiedAt.toISOString(),
    readAt: notification.readAt?.toISOString() ?? null,
    alarm: toPlatformAlarmWireDTO(notification.alarm),
  };
}
