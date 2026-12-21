import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformRole } from '@/generated/prisma/client';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// What the alarms PAGE and the bell read (MOTIR-13116), against real Postgres
// and the real staff gate; only `getSession()` is stubbed.

let currentSession: { user: { id: string; email: string; name: string } } | null = null;
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: vi.fn(async () => currentSession),
}));

let seq = 0;
async function user(role: PlatformRole | null) {
  const u = await createTestUser({ email: `alarm-page-${++seq}@example.com` });
  if (role) await adminDb.user.update({ where: { id: u.id }, data: { platformRole: role } });
  return u;
}
function signIn(u: { id: string; email: string; name: string }) {
  currentSession = { user: { id: u.id, email: u.email, name: u.name } };
}
async function fresh() {
  vi.resetModules();
  const { platformAlarmReadService } = await import('@/lib/services/platformAlarmReadService');
  const { platformAlarmService } = await import('@/lib/services/platformAlarmService');
  const { NotPlatformStaffError } = await import('@/lib/platform/errors');
  const { AlarmCursorInvalidError } = await import('@/lib/platformAlarms/errors');
  return {
    read: platformAlarmReadService,
    alarms: platformAlarmService,
    NotPlatformStaffError,
    AlarmCursorInvalidError,
  };
}

const change = (key: string, state: 'on' | 'off', at: Date) => ({
  source: 'cloudwatch' as const,
  alarmKey: `cloudwatch:${key}`,
  name: key,
  summary: `${key} ${state}`,
  state,
  at,
});
const BASE = Date.parse('2026-11-01T00:00:00.000Z');
const HOUR = 3_600_000;

/** `n` alarms that ended one hour apart, `a0` the oldest. */
async function endedAlarms(alarms: { record: (c: never) => Promise<unknown> }, n: number) {
  for (let i = 0; i < n; i++) {
    const key = `a${i}`;
    await alarms.record(change(key, 'on', new Date(BASE + i * 2 * HOUR)) as never);
    await alarms.record(change(key, 'off', new Date(BASE + i * 2 * HOUR + HOUR)) as never);
  }
}

beforeEach(async () => {
  currentSession = null;
  await truncateAuthTables();
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "platform_alarm" CASCADE');
  await adminDb.capacityRaisedAlert.deleteMany();
});
afterAll(async () => {
  await adminDb.capacityRaisedAlert.deleteMany();
});

describe('readPage', () => {
  it('gives the first window of past alarms newest-ended first, with a cursor', async () => {
    const staff = await user('support');
    const { read, alarms } = await fresh();
    await endedAlarms(alarms, 15);
    await alarms.record(change('live', 'on', new Date(BASE + 100 * HOUR)));
    signIn(staff);

    const page = await read.readPage();

    expect(page.current.map((a) => a.name)).toEqual(['live']);
    expect(page.pastTotal).toBe(15);
    expect(page.past).toHaveLength(12);
    expect(page.past[0]!.name).toBe('a14');
    expect(page.nextCursor).not.toBeNull();
  });

  it('has no cursor when everything fits', async () => {
    const staff = await user('support');
    const { read, alarms } = await fresh();
    await endedAlarms(alarms, 3);
    signIn(staff);
    expect((await read.readPage()).nextCursor).toBeNull();
  });

  it('loads enough past rows to include an older focused alarm', async () => {
    const staff = await user('support');
    const { read, alarms } = await fresh();
    await endedAlarms(alarms, 20);
    const oldest = await adminDb.platformAlarm.findFirstOrThrow({ where: { name: 'a0' } });
    signIn(staff);

    const page = await read.readPage({ focusId: oldest.id });

    expect(page.past.map((a) => a.name)).toContain('a0');
    expect(page.past).toHaveLength(20);
  });

  it('ignores a focus that is unknown or still firing', async () => {
    const staff = await user('support');
    const { read, alarms } = await fresh();
    await endedAlarms(alarms, 15);
    await alarms.record(change('live', 'on', new Date(BASE + 100 * HOUR)));
    const live = await adminDb.platformAlarm.findFirstOrThrow({ where: { name: 'live' } });
    signIn(staff);

    expect((await read.readPage({ focusId: live.id })).past).toHaveLength(12);
    expect((await read.readPage({ focusId: 'nope' })).past).toHaveLength(12);
  });

  it('refuses a person who is not staff', async () => {
    const { read, NotPlatformStaffError } = await fresh();
    signIn(await user(null));
    await expect(read.readPage()).rejects.toBeInstanceOf(NotPlatformStaffError);
    await expect(read.countFiring()).rejects.toBeInstanceOf(NotPlatformStaffError);
  });
});

describe('listPast', () => {
  it('pages through the older alarms without a gap or a repeat', async () => {
    const staff = await user('support');
    const { read, alarms } = await fresh();
    await endedAlarms(alarms, 40);
    signIn(staff);

    const first = await read.readPage();
    const second = await read.listPast(first.nextCursor!);
    expect(second.past).toHaveLength(25);
    expect(second.past[0]!.name).toBe('a27');
    const third = await read.listPast(second.nextCursor!);
    expect(third.past).toHaveLength(3);
    expect(third.nextCursor).toBeNull();
    const names = [...first.past, ...second.past, ...third.past].map((a) => a.name);
    expect(new Set(names).size).toBe(40);
  });

  it('refuses a cursor it did not issue', async () => {
    signIn(await user('support'));
    const { read, AlarmCursorInvalidError } = await fresh();
    await expect(read.listPast('garbage')).rejects.toBeInstanceOf(AlarmCursorInvalidError);
    await expect(read.listPast('not-a-date|x')).rejects.toBeInstanceOf(AlarmCursorInvalidError);
    await expect(read.listPast('2026-11-01T00:00:00.000Z|')).rejects.toBeInstanceOf(
      AlarmCursorInvalidError,
    );
  });
});

describe('countFiring', () => {
  it('counts the alarms that are on', async () => {
    signIn(await user('operator'));
    const { read, alarms } = await fresh();
    expect(await read.countFiring()).toBe(0);
    await alarms.record(change('x', 'on', new Date(BASE)));
    await alarms.record(change('y', 'on', new Date(BASE)));
    await alarms.record(change('y', 'off', new Date(BASE + HOUR)));
    expect(await read.countFiring()).toBe(1);
  });
});

describe('the bell', () => {
  it('shows staff their own alarm notifications and nothing to anyone else', async () => {
    const staff = await user('support');
    const tenant = await user(null);
    const { read, alarms } = await fresh();
    await alarms.record(change('web-cpu', 'on', new Date(BASE)));

    const mine = await read.bellFor(staff.id);
    expect(mine?.unreadCount).toBe(1);
    expect(mine?.notifications).toHaveLength(1);
    expect(await read.bellFor(tenant.id)).toBeNull();
    expect(await read.bellUnreadCountFor(tenant.id)).toBeNull();
    expect(await read.bellUnreadCountFor(staff.id)).toBe(1);
  });

  it('marks named, then all, read, and marks nothing for a non-staff user', async () => {
    const staff = await user('support');
    const tenant = await user(null);
    const { read, alarms } = await fresh();
    await alarms.record(change('web-cpu', 'on', new Date(BASE)));
    await alarms.record(change('relay-cpu', 'on', new Date(BASE + HOUR)));
    const { notifications } = (await read.bellFor(staff.id))!;

    expect(await read.markBellRead(tenant.id, null)).toEqual({ marked: 0 });
    expect(await read.markBellRead(staff.id, [notifications[0]!.id])).toEqual({ marked: 1 });
    expect(await read.bellUnreadCountFor(staff.id)).toBe(1);
    expect(await read.markBellRead(staff.id, null)).toEqual({ marked: 1 });
    expect(await read.bellUnreadCountFor(staff.id)).toBe(0);
  });
});
