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

/** One alarm as it crosses to a client component: ISO strings, no `Date`. */
export interface PlatformAlarmWireDTO {
  id: string;
  source: AlarmSource;
  name: string;
  summary: string;
  startedAt: string;
  endedAt: string | null;
  lastRemindedAt: string | null;
}

/** A raised capacity alert as it crosses to a client component. */
export interface CapacityRaisedAlertWireDTO extends Omit<CapacityRaisedAlertDTO, 'raisedAt'> {
  raisedAt: string;
}

/** One window of past alarms: newest end first, with where the next older one starts. */
export interface PlatformPastAlarmsDTO {
  past: PlatformAlarmDTO[];
  /** Every ended alarm there is, not only the ones in this window. */
  pastTotal: number;
  /** Resume after this to read the next older window; `null` on the last one. */
  nextCursor: string | null;
}

/** What the alarms page reads: what is on, the first window of what ended, and the raised capacity alerts. */
export interface PlatformAlarmsPageDTO extends PlatformPastAlarmsDTO {
  current: PlatformAlarmDTO[];
  capacityRaised: CapacityRaisedAlertDTO[];
}

/** A staff member's alarm notification as it crosses to the bell: ISO strings. */
export interface PlatformAlarmNotificationWireDTO {
  id: string;
  kind: AlarmNotificationKind;
  notifiedAt: string;
  readAt: string | null;
  alarm: PlatformAlarmWireDTO;
}
