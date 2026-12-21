import { describe, expect, it, vi } from 'vitest';
import {
  PLATFORM_ALARM_REMINDER_CRON,
  platformAlarmReminder,
} from '@/lib/jobs/definitions/platformAlarmReminder';
import { jobDefinitions } from '@/lib/jobs/registry';
import { SUB_HOURLY_CADENCE } from '@/lib/jobs/schedules';
import { jobServices } from '@/lib/jobs/services';
import { JobTestEngine } from '../helpers/jobs';

// THE PLATFORM ALARM REMINDER'S REGISTRATION (MOTIR-13115): a registered
// `system.*` job on the shared sub-hourly cadence whose one step is the
// reminder pass.

describe('the registration', () => {
  it('is a registered system job on the conforming 5-minute cadence, catching up to the latest', () => {
    expect(platformAlarmReminder.id).toBe('system.platform-alarm-reminder');
    expect(platformAlarmReminder.cron).toBe(PLATFORM_ALARM_REMINDER_CRON);
    expect(PLATFORM_ALARM_REMINDER_CRON).toBe(SUB_HOURLY_CADENCE);
    expect(platformAlarmReminder.catchUp).toBe('latest');
    expect(platformAlarmReminder.retryPolicy).toBe('idempotent');
    expect(jobDefinitions).toContain(platformAlarmReminder);
    expect(typeof jobServices.platformAlarm.remind).toBe('function');
  });
});

describe('the handler', () => {
  it('runs the reminder pass in one step and returns its result', async () => {
    const remind = vi
      .spyOn(jobServices.platformAlarm, 'remind')
      .mockResolvedValue({ reminded: 2, recipients: 3 });

    const outcome = await new JobTestEngine({ function: platformAlarmReminder }).execute();

    expect(remind).toHaveBeenCalledTimes(1);
    expect(outcome.result).toEqual({ reminded: 2, recipients: 3 });
    remind.mockRestore();
  });
});
