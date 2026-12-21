import type { CapacityRaisedAlertDTO } from '@/lib/dto/capacityAlerts';
import type { AlarmNotificationKind, AlarmSource } from '@/lib/platformAlarms/vocabulary';

// The platform alarms' DTOs (MOTIR-13115). Nothing here names a tenant, a
// workspace or an organisation: an alarm belongs to the platform.

export interface PlatformAlarmDTO {
  id: string;
  source: AlarmSource;
  name: string;
  /** What it reports. */
  summary: string;
  startedAt: Date;
  /** Null while the alarm is on. */
  endedAt: Date | null;
  /** When admins were last reminded it is still on; null before the first reminder. */
  lastRemindedAt: Date | null;
}

/** The alarms read: what is on, what ended, and the raised capacity alerts. */
export interface PlatformAlarmsViewDTO {
  current: PlatformAlarmDTO[];
  /** The most recent ended alarms, newest end first. */
  past: PlatformAlarmDTO[];
  /** The provider-capacity alerts raised right now. */
  capacityRaised: CapacityRaisedAlertDTO[];
}

/** One staff member's notification about an alarm — one entry per alarm. */
export interface PlatformAlarmNotificationDTO {
  id: string;
  kind: AlarmNotificationKind;
  notifiedAt: Date;
  readAt: Date | null;
  alarm: PlatformAlarmDTO;
}

export interface PlatformAlarmNotificationsDTO {
  unreadCount: number;
  notifications: PlatformAlarmNotificationDTO[];
}
