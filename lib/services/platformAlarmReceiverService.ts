import 'server-only';

import {
  AlarmNotificationsNotConfiguredError,
  AlarmTopicNotAllowedError,
} from '@/lib/platformAlarms/errors';
import { parseCloudwatchAlarmChange } from '@/lib/platformAlarms/cloudwatch';
import {
  confirmSnsSubscription,
  snsHostForTopic,
  verifySnsMessage,
  type SnsMessage,
} from '@/lib/ses/sns';
import { platformAlarmService, type AlarmRecordOutcome } from '@/lib/services/platformAlarmService';

/**
 * The alarm notification door's business logic — MOTIR-13115. The route parses
 * the POST into an SNS message (`lib/ses/sns.ts`, the leaf the SES endpoint also
 * uses) and hands it here. The ORDER is the SES service's, for the same reason:
 * the topic is checked against the configured one BEFORE anything is fetched, and
 * every request — the certificate, the confirmation — goes to the host derived
 * from the CONFIGURED topic, never one the message named.
 *
 * What arrives: production's CloudWatch alarms publish a JSON state change to ONE
 * SNS topic (`motir-alarms`), and the topic delivers each one here once
 * subscribed. CloudWatch sends a message when an alarm changes state and never
 * again, which is why the reminders are this app's job, not the topic's.
 */

/** What became of one message — the route returns it, nothing more. */
export type AlarmReceiveOutcome =
  | { outcome: 'subscription_confirmed' }
  | { outcome: 'recorded'; recorded: AlarmRecordOutcome }
  /** An unsubscribe notice, a body that is no alarm change, or a state that is neither on nor off. */
  | { outcome: 'ignored' };

/** The alarm topic this deployment receives and its SNS host, read at call time. */
function alarmTopic(): { arn: string; host: string } {
  const arn = process.env.ALARM_NOTIFICATION_TOPIC_ARN?.trim();
  if (!arn) throw new AlarmNotificationsNotConfiguredError();
  const host = snsHostForTopic(arn);
  // A value that is not an SNS topic ARN configures nothing we can verify against.
  if (host === null) throw new AlarmNotificationsNotConfiguredError();
  return { arn, host };
}

export const platformAlarmReceiverService = {
  /**
   * Check, verify and act on one SNS message.
   *
   * Throws {@link AlarmNotificationsNotConfiguredError} when no alarm topic is
   * configured (every message is refused), {@link AlarmTopicNotAllowedError} for
   * another topic's message, `SnsSignatureError` when the signature does not
   * verify and `SnsSubscriptionConfirmError` when a confirmation fails. Every
   * other branch answers an outcome the route returns 2xx for: an error would only
   * make SNS retry something no retry can fix.
   */
  async handleMessage(message: SnsMessage): Promise<AlarmReceiveOutcome> {
    const topic = alarmTopic();
    if (message.TopicArn !== topic.arn) throw new AlarmTopicNotAllowedError();
    await verifySnsMessage(message, topic.host);

    if (message.Type === 'SubscriptionConfirmation') {
      await confirmSnsSubscription(message, topic.arn, topic.host);
      console.warn(`[alarm-notification] confirmed the subscription to ${message.TopicArn}`);
      return { outcome: 'subscription_confirmed' };
    }
    if (message.Type !== 'Notification') return { outcome: 'ignored' };

    const change = parseCloudwatchAlarmChange(message.Message, message.Timestamp);
    if (change === null) return { outcome: 'ignored' };
    const recorded = await platformAlarmService.record({ source: 'cloudwatch', ...change });
    return { outcome: 'recorded', recorded };
  },
};
