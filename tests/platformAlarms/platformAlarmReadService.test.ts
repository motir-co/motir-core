import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformRole } from '@/generated/prisma/client';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// What staff READ about alarms (MOTIR-13115), through the REAL staff gate: the
// only stub on the identity path is `getSession()` (vitest has no cookies), so
// `requirePlatformStaff` reads the real, fresh `platformRole`.

let currentSession: { user: { id: string; email: string; name: string } } | null = null;
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: vi.fn(async () => currentSession),
}));

let seq = 0;
async function user(role: PlatformRole | null) {
  const u = await createTestUser({ email: `alarm-read-${++seq}@example.com` });
  if (role) await adminDb.user.update({ where: { id: u.id }, data: { platformRole: role } });
  return u;
}
function signIn(u: { id: string; email: string; name: string }) {
  currentSession = { user: { id: u.id, email: u.email, name: u.name } };
}

/** A fresh module graph per case: `requirePlatformStaff` is React-`cache()`d. */
async function fresh() {
  vi.resetModules();
  const { platformAlarmReadService } = await import('@/lib/services/platformAlarmReadService');
  const { platformAlarmService } = await import('@/lib/services/platformAlarmService');
  const { NotPlatformStaffError } = await import('@/lib/platform/errors');
  return { read: platformAlarmReadService, alarms: platformAlarmService, NotPlatformStaffError };
}

const at = (iso: string) => new Date(iso);
const change = (key: string, state: 'on' | 'off', iso: string) => ({
  source: 'cloudwatch' as const,
  alarmKey: `cloudwatch:${key}`,
  name: key,
  summary: `${key} ${state}`,
  state,
  at: at(iso),
});

beforeEach(async () => {
  currentSession = null;
  await truncateAuthTables();
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "platform_alarm" CASCADE');
  await adminDb.capacityRaisedAlert.deleteMany();
});

afterAll(async () => {
  await adminDb.capacityRaisedAlert.deleteMany();
});

describe('the alarms read', () => {
  it('returns current and past alarms with the raised capacity alerts, to staff', async () => {
    const staff = await user('support');
    const { read, alarms } = await fresh();
    await alarms.record(change('web-cpu', 'on', '2026-12-16T10:00:00.000Z'));
    await alarms.record(change('web-cpu', 'off', '2026-12-16T11:00:00.000Z'));
    await alarms.record(change('worker-memory', 'on', '2026-12-16T12:00:00.000Z'));
    await adminDb.capacityRaisedAlert.create({
      data: {
        provider: 'qwen',
        model: 'm1',
        limitUnit: 'rpm',
        observedValue: BigInt(90),
        limitValue: BigInt(100),
        alertSharePercent: 80,
      },
    });
    signIn(staff);

    const view = await read.listAlarms();

    expect(view.current.map((a) => a.name)).toEqual(['worker-memory']);
    expect(view.past.map((a) => a.name)).toEqual(['web-cpu']);
    expect(view.past[0]!.endedAt).toEqual(at('2026-12-16T11:00:00.000Z'));
    expect(view.capacityRaised).toHaveLength(1);
    expect(view.capacityRaised[0]).toMatchObject({ provider: 'qwen', limitUnit: 'rpm' });
    expect(JSON.stringify(view)).not.toMatch(/"(userId|workspaceId|organizationId|email)"/);
  });

  it.each([
    ['no session', null],
    ['a tenant user', 'tenant'],
  ])('refuses %s before any read', async (_label, who) => {
    const { read, NotPlatformStaffError } = await fresh();
    if (who === 'tenant') signIn(await user(null));
    await expect(read.listAlarms()).rejects.toBeInstanceOf(NotPlatformStaffError);
    await expect(read.listMyNotifications()).rejects.toBeInstanceOf(NotPlatformStaffError);
    await expect(read.markMyNotificationsRead(null)).rejects.toBeInstanceOf(NotPlatformStaffError);
  });

  it('refuses a person removed from staff on their next request', async () => {
    const staff = await user('operator');
    signIn(staff);
    expect(await (await fresh()).read.listAlarms()).toBeTruthy();

    await adminDb.user.update({ where: { id: staff.id }, data: { platformRole: null } });
    const { read, NotPlatformStaffError } = await fresh();

    await expect(read.listAlarms()).rejects.toBeInstanceOf(NotPlatformStaffError);
    await expect(read.listMyNotifications()).rejects.toBeInstanceOf(NotPlatformStaffError);
  });
});

describe('a staff member’s notifications', () => {
  it('lists only their own, with the alarm and the unread count, newest first', async () => {
    const mine = await user('support');
    const theirs = await user('superadmin');
    const { read, alarms } = await fresh();
    await alarms.record(
      change('web-cpu', 'on', '2026-12-16T10:00:00.000Z'),
      at('2026-12-16T10:00:01.000Z'),
    );
    await alarms.record(
      change('relay-steal', 'on', '2026-12-16T12:00:00.000Z'),
      at('2026-12-16T12:00:01.000Z'),
    );
    signIn(mine);

    const result = await read.listMyNotifications();

    expect(result.unreadCount).toBe(2);
    expect(result.notifications.map((n) => n.alarm.name)).toEqual(['relay-steal', 'web-cpu']);
    expect(result.notifications.every((n) => n.kind === 'started' && n.readAt === null)).toBe(true);
    const others = await adminDb.platformAlarmNotification.count({
      where: { recipientUserId: theirs.id },
    });
    expect(others).toBe(2);
  });

  it('marks named ones, then all, read — only the caller’s own', async () => {
    const mine = await user('support');
    const theirs = await user('support');
    const { read, alarms } = await fresh();
    await alarms.record(change('web-cpu', 'on', '2026-12-16T10:00:00.000Z'));
    await alarms.record(change('relay-steal', 'on', '2026-12-16T12:00:00.000Z'));
    signIn(mine);
    const { notifications } = await read.listMyNotifications();

    expect(await read.markMyNotificationsRead([notifications[0]!.id])).toEqual({ marked: 1 });
    expect((await read.listMyNotifications()).unreadCount).toBe(1);
    expect(await read.markMyNotificationsRead(null)).toEqual({ marked: 1 });
    expect((await read.listMyNotifications()).unreadCount).toBe(0);
    expect(
      await adminDb.platformAlarmNotification.count({
        where: { recipientUserId: theirs.id, readAt: null },
      }),
    ).toBe(2);
  });

  it('cannot mark someone else’s notification', async () => {
    const mine = await user('support');
    const theirs = await user('support');
    const { read, alarms } = await fresh();
    await alarms.record(change('web-cpu', 'on', '2026-12-16T10:00:00.000Z'));
    const theirRow = await adminDb.platformAlarmNotification.findFirstOrThrow({
      where: { recipientUserId: theirs.id },
    });
    signIn(mine);

    expect(await read.markMyNotificationsRead([theirRow.id])).toEqual({ marked: 0 });
  });
});
