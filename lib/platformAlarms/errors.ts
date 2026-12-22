// Typed errors for the alarm receiving door (MOTIR-13115). The route maps each to
// a status; the receiver service throws them. The SNS signature and subscription
// errors are `lib/ses/errors.ts`' — the door shares the SNS leaf with the SES
// endpoint — and the route answers them with this door's own codes.

/**
 * `ALARM_NOTIFICATION_TOPIC_ARN` is not configured, or is not an SNS topic ARN.
 * The door refuses every message (→ 500): without the topic it cannot tell OUR
 * alarm topic's messages from any other topic's, which AWS signs with the same
 * key. Read at CALL time, so a deployment that never wires alarms is unaffected.
 */
export class AlarmNotificationsNotConfiguredError extends Error {
  readonly code = 'ALARM_NOTIFICATIONS_NOT_CONFIGURED' as const;
  constructor() {
    super('Alarm notifications are not configured. Set ALARM_NOTIFICATION_TOPIC_ARN.');
    this.name = 'AlarmNotificationsNotConfiguredError';
  }
}

/** A genuinely signed SNS message from a topic that is not the alarm topic (→ 403). */
export class AlarmTopicNotAllowedError extends Error {
  readonly code = 'ALARM_NOTIFICATION_TOPIC_NOT_ALLOWED' as const;
  constructor() {
    super('SNS message is from a topic this deployment does not receive alarms from.');
    this.name = 'AlarmTopicNotAllowedError';
  }
}

/** The paging cursor of the past-alarms read is not one this read issued (→ 400). */
export class AlarmCursorInvalidError extends Error {
  readonly code = 'ALARM_CURSOR_INVALID' as const;
  constructor() {
    super('The past-alarms cursor is not valid.');
    this.name = 'AlarmCursorInvalidError';
  }
}
