import 'server-only';

import { ALARM_REMINDER_INTERVAL_MS, type AlarmSource } from '@/lib/platformAlarms/vocabulary';
import { platformAlarmNotificationRepository } from '@/lib/repositories/platformAlarmNotificationRepository';
import { platformAlarmRepository } from '@/lib/repositories/platformAlarmRepository';
import { platformStaffRepository } from '@/lib/repositories/platformStaffRepository';
import { withSystemContext } from '@/lib/workspaces/context';

/**
 * The platform ALARM RECORD — MOTIR-13115.
 *
 * One place records an alarm turning on or off, whatever told it: a CloudWatch
 * state change received from the alarm topic, or a provider-capacity alert being
 * raised or cleared. It keeps each alarm's history as EPISODES (`started_at` to
 * `ended_at`), tells every platform staff member when one starts and when it
 * ends, and sends the reminders while it lasts.
 *
 * ⚠️ THE EVENT'S TIME DECIDES, NOT ITS ARRIVAL. SNS delivers a message more than
 * once and not in order, so each change carries the time its source changed the
 * alarm (CloudWatch's `StateChangeTime`) and is applied against the key's latest
 * episode:
 *
 *  - on, no open episode, later than the last one ended → start one;
 *  - on, an open episode already → the same message again, nothing;
 *  - off, an open episode that began no later → end it;
 *  - anything older than what the record already says → stale, nothing.
 *
 * A key's changes are applied one at a time (an advisory lock on the key), and
 * the partial unique index on open episodes holds the invariant under it.
 * Notifications are written in the SAME transaction as the change, so a change
 * that is recorded has told everyone and one that rolls back told no-one.
 */

export interface AlarmChange {
  source: AlarmSource;
  alarmKey: string;
  name: string;
  summary: string;
  /** `on` starts an episode, `off` ends the open one. */
  state: 'on' | 'off';
  /** When the source changed the alarm. */
  at: Date;
}

export type AlarmRecordOutcome =
  | { outcome: 'started'; alarmId: string }
  | { outcome: 'ended'; alarmId: string }
  /** The record already says it: a message delivered twice, or an `off` for an alarm already ended. */
  | { outcome: 'duplicate' }
  /** Older than what the record says, so it must not reopen or close anything. */
  | { outcome: 'stale' }
  /** An `off` for an alarm this deployment never saw start. */
  | { outcome: 'unmatched' };

export interface AlarmReminderResult {
  /** Alarms reminded on this pass. */
  reminded: number;
  /** Staff notified per reminded alarm. */
  recipients: number;
}

export const platformAlarmService = {
  /** Apply one change to the alarm record and notify platform staff. */
  async record(change: AlarmChange, now: Date = new Date()): Promise<AlarmRecordOutcome> {
    return withSystemContext(async (tx) => {
      await platformAlarmRepository.lockKey(change.alarmKey, tx);
      const latest = await platformAlarmRepository.findLatestByKey(change.alarmKey, tx);
      const at = change.at;

      if (change.state === 'on') {
        if (latest && latest.endedAt === null) {
          return at >= latest.startedAt ? { outcome: 'duplicate' } : { outcome: 'stale' };
        }
        // The last episode ended at or after this message: it describes a start
        // the record has already been through.
        if (latest && latest.endedAt !== null && at <= latest.endedAt) return { outcome: 'stale' };
        const row = await platformAlarmRepository.insertOpen(
          {
            source: change.source,
            alarmKey: change.alarmKey,
            name: change.name,
            summary: change.summary,
            startedAt: at,
          },
          tx,
        );
        const staff = await platformStaffRepository.listStaffUserIds(tx);
        await platformAlarmNotificationRepository.notify(row.id, staff, 'started', now, tx);
        return { outcome: 'started', alarmId: row.id };
      }

      if (!latest) return { outcome: 'unmatched' };
      if (latest.endedAt !== null) return { outcome: 'duplicate' };
      if (at < latest.startedAt) return { outcome: 'stale' };
      await platformAlarmRepository.close(latest.id, at, tx);
      const staff = await platformStaffRepository.listStaffUserIds(tx);
      await platformAlarmNotificationRepository.notify(latest.id, staff, 'ended', now, tx);
      return { outcome: 'ended', alarmId: latest.id };
    });
  },

  /**
   * Remind platform staff of every alarm that is still on and has not been told
   * about for the reminder interval. An alarm is claimed by stamping
   * `lastRemindedAt` in one statement, in the transaction that writes its
   * notifications, so a pass that fails reminds no-one and the next one retries,
   * and two passes racing remind once. Ended alarms are never claimed.
   */
  async remind(now: Date = new Date()): Promise<AlarmReminderResult> {
    return withSystemContext(async (tx) => {
      const cutoff = new Date(now.getTime() - ALARM_REMINDER_INTERVAL_MS);
      const due = await platformAlarmRepository.claimDueReminders(now, cutoff, tx);
      if (due.length === 0) return { reminded: 0, recipients: 0 };
      const staff = await platformStaffRepository.listStaffUserIds(tx);
      for (const alarm of due) {
        await platformAlarmNotificationRepository.notify(alarm.id, staff, 'still_on', now, tx);
      }
      return { reminded: due.length, recipients: staff.length };
    });
  },
};
