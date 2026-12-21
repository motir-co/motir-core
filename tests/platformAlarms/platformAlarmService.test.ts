import { beforeEach, describe, expect, it } from 'vitest';
import { ALARM_REMINDER_INTERVAL_MS } from '@/lib/platformAlarms/vocabulary';
import { platformAlarmService } from '@/lib/services/platformAlarmService';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// The platform alarm record's reminders and its capacity source (MOTIR-13115)
// against a real Postgres. Time is passed in, never slept.

const START = new Date('2026-12-16T20:00:00.000Z');
const after = (ms: number) => new Date(START.getTime() + ms);
const HOUR = 60 * 60 * 1000;

const base = {
  source: 'cloudwatch' as const,
  alarmKey: 'cloudwatch:motir-codegraph-queue-depth',
  name: 'motir-codegraph-queue-depth',
  summary: 'Queue is deep',
};

let staffIds: string[] = [];
let outsiderId = '';

async function makeStaff(email: string) {
  const user = await createTestUser({ email });
  await adminDb.user.update({ where: { id: user.id }, data: { platformRole: 'support' } });
  return user.id;
}

const notifications = () => adminDb.platformAlarmNotification.findMany();

beforeEach(async () => {
  await truncateAuthTables();
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "platform_alarm" CASCADE');
  staffIds = [await makeStaff('a@example.com'), await makeStaff('b@example.com')];
  outsiderId = (await createTestUser({ email: 'outsider@example.com' })).id;
});

describe('remind', () => {
  it('reminds nobody before the interval has passed', async () => {
    await platformAlarmService.record({ ...base, state: 'on', at: START }, START);

    const result = await platformAlarmService.remind(after(ALARM_REMINDER_INTERVAL_MS - 1));

    expect(result).toEqual({ reminded: 0, recipients: 0 });
    expect((await notifications()).every((n) => n.kind === 'started')).toBe(true);
  });

  it('reminds every staff member at 4 hours with still one entry each, unread again', async () => {
    await platformAlarmService.record({ ...base, state: 'on', at: START }, START);
    await adminDb.platformAlarmNotification.updateMany({ data: { readAt: START } });

    const result = await platformAlarmService.remind(after(4 * HOUR));

    expect(result).toEqual({ reminded: 1, recipients: 2 });
    const rows = await notifications();
    expect(rows).toHaveLength(2);
    expect(rows.every((n) => n.kind === 'still_on' && n.readAt === null)).toBe(true);
    expect(rows[0]!.notifiedAt).toEqual(after(4 * HOUR));
    const [alarm] = await adminDb.platformAlarm.findMany();
    expect(alarm!.lastRemindedAt).toEqual(after(4 * HOUR));
  });

  it('reminds once per interval, measured from the last reminder', async () => {
    await platformAlarmService.record({ ...base, state: 'on', at: START }, START);

    expect((await platformAlarmService.remind(after(4 * HOUR))).reminded).toBe(1);
    expect((await platformAlarmService.remind(after(4 * HOUR + 60_000))).reminded).toBe(0);
    expect((await platformAlarmService.remind(after(7 * HOUR))).reminded).toBe(0);
    expect((await platformAlarmService.remind(after(8 * HOUR))).reminded).toBe(1);
    expect(await notifications()).toHaveLength(2);
  });

  it('two passes at the same moment remind once', async () => {
    await platformAlarmService.record({ ...base, state: 'on', at: START }, START);
    const now = after(5 * HOUR);

    const results = await Promise.all([
      platformAlarmService.remind(now),
      platformAlarmService.remind(now),
    ]);

    expect(results.map((r) => r.reminded).sort()).toEqual([0, 1]);
  });

  it('sends no reminder once the alarm has ended', async () => {
    await platformAlarmService.record({ ...base, state: 'on', at: START }, START);
    await platformAlarmService.record({ ...base, state: 'off', at: after(HOUR) }, after(HOUR));

    const result = await platformAlarmService.remind(after(9 * HOUR));

    expect(result).toEqual({ reminded: 0, recipients: 0 });
    expect((await notifications()).every((n) => n.kind === 'ended')).toBe(true);
  });

  it('reaches a staff member added while the alarm was on, and not a non-staff user', async () => {
    await platformAlarmService.record({ ...base, state: 'on', at: START }, START);
    const late = await makeStaff('late@example.com');

    await platformAlarmService.remind(after(4 * HOUR));

    const recipients = (await notifications()).map((n) => n.recipientUserId).sort();
    expect(recipients).toEqual([...staffIds, late].sort());
    expect(recipients).not.toContain(outsiderId);
  });

  it('does not remind someone removed from staff', async () => {
    await platformAlarmService.record({ ...base, state: 'on', at: START }, START);
    await adminDb.user.update({ where: { id: staffIds[0]! }, data: { platformRole: null } });

    await platformAlarmService.remind(after(4 * HOUR));

    const stillOn = (await notifications()).filter((n) => n.kind === 'still_on');
    expect(stillOn.map((n) => n.recipientUserId)).toEqual([staffIds[1]]);
  });

  it('records alarms with nobody on staff without failing', async () => {
    await adminDb.user.updateMany({ data: { platformRole: null } });
    expect(
      (await platformAlarmService.record({ ...base, state: 'on', at: START }, START)).outcome,
    ).toBe('started');
    expect(await platformAlarmService.remind(after(4 * HOUR))).toEqual({
      reminded: 1,
      recipients: 0,
    });
  });
});

describe('the one-open-episode invariant', () => {
  it('is held by the database under the service', async () => {
    await platformAlarmService.record({ ...base, state: 'on', at: START }, START);
    await expect(
      adminDb.platformAlarm.create({
        data: { ...base, startedAt: after(HOUR) },
      }),
    ).rejects.toThrow();
  });
});
