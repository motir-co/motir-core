import { defineJob } from '../defineJob';

// THE PLATFORM ALARM REMINDER (MOTIR-13115) — the repeat half of production alarm
// notifications. CloudWatch sends a message when an alarm changes state and never
// again, so an alarm that stays on goes quiet after one message. This pass tells
// every platform staff member again, every 4 hours, for as long as the alarm is on
// (`platformAlarmService.remind`). An ended alarm is never reminded.
//
// System-scoped: alarms belong to the platform, not a workspace, so the ledger row
// is untenanted like every `system.*` job.
//
// `catchUp: 'latest'`: a pass reads the CURRENT record — which alarms are on and
// when each was last reminded — so a missed pass is not work to replay; the next
// one reminds whatever is due. `retryPolicy: 'idempotent'`: the claim and the
// notifications are one transaction, so a retried pass reminds nobody twice.

/**
 * Every 5 minutes — the one sub-hourly cadence (`SUB_HOURLY_CADENCE`,
 * `lib/jobs/schedules.ts`), so it needs no `SUB_HOURLY_CADENCE_EXCEPTIONS` entry.
 * A reminder is therefore at most 5 minutes later than its 4 hours.
 */
export const PLATFORM_ALARM_REMINDER_CRON = '*/5 * * * *';

export const platformAlarmReminder = defineJob(
  {
    id: 'system.platform-alarm-reminder',
    cron: PLATFORM_ALARM_REMINDER_CRON,
    catchUp: 'latest',
    retryPolicy: 'idempotent',
  },
  async (ctx, services) => {
    return ctx.step.run('remind-open-alarms', () => services.platformAlarm.remind());
  },
);
