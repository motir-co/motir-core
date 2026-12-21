// The vocabulary of platform alarms (MOTIR-13115), shared by the receiving door,
// the services and the staff read. The same sets are held by CHECK constraints in
// `20261221200000_platform_alarms`.

/** What an alarm episode came from. */
export const ALARM_SOURCES = ['cloudwatch', 'capacity'] as const;
export type AlarmSource = (typeof ALARM_SOURCES)[number];

/** What a staff member's notification about an alarm says happened last. */
export const ALARM_NOTIFICATION_KINDS = ['started', 'still_on', 'ended'] as const;
export type AlarmNotificationKind = (typeof ALARM_NOTIFICATION_KINDS)[number];

/** How long an alarm stays on before staff are told again. */
export const ALARM_REMINDER_INTERVAL_MS = 4 * 60 * 60 * 1000;

export function isAlarmSource(value: unknown): value is AlarmSource {
  return typeof value === 'string' && (ALARM_SOURCES as readonly string[]).includes(value);
}

export function isAlarmNotificationKind(value: unknown): value is AlarmNotificationKind {
  return (
    typeof value === 'string' && (ALARM_NOTIFICATION_KINDS as readonly string[]).includes(value)
  );
}

/** The identity of a CloudWatch alarm's episodes. */
export function cloudwatchAlarmKey(alarmName: string): string {
  return `cloudwatch:${alarmName}`;
}

/** The identity of a provider-capacity alert's episodes. */
export function capacityAlarmKey(key: {
  provider: string;
  model: string;
  limitUnit: string;
}): string {
  return `capacity:${key.provider}/${key.model}/${key.limitUnit}`;
}
