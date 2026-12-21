import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformRole } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// THE ALARM READS' ROUTES (MOTIR-13115) through the real session gate: staff get
// the data, uncached; anyone else — no session, a tenant user, a person just
// removed from staff — gets the console's not-found and nothing.

type Json = ReturnType<typeof JSON.parse>;

let currentSession: { user: { id: string; email: string; name: string } } | null = null;
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: vi.fn(async () => currentSession),
}));

let seq = 0;
async function signInAs(role: PlatformRole | null) {
  const user = await createTestUser({ email: `alarm-route-${++seq}@example.com` });
  if (role) await adminDb.user.update({ where: { id: user.id }, data: { platformRole: role } });
  currentSession = { user: { id: user.id, email: user.email, name: user.name } };
  return user;
}

async function alarmsGet() {
  const { GET } = await import('@/app/api/platform/alarms/route');
  const res = await GET();
  return { res, body: (await res.json()) as Record<string, Json> };
}
async function notifGet() {
  const { GET } = await import('@/app/api/platform/alarms/notifications/route');
  const res = await GET();
  return { res, body: (await res.json()) as Record<string, Json> };
}
async function notifPatch(body: string) {
  const { PATCH } = await import('@/app/api/platform/alarms/notifications/route');
  const { NextRequest } = await import('next/server');
  const res = await PATCH(
    new NextRequest('http://localhost:3000/api/platform/alarms/notifications', {
      method: 'PATCH',
      body,
    }),
  );
  return { res, body: (await res.json()) as Record<string, Json> };
}

beforeEach(async () => {
  vi.resetModules();
  currentSession = null;
  await truncateAuthTables();
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "platform_alarm" CASCADE');
});

afterAll(async () => {
  await db.$disconnect();
});

describe('for platform staff', () => {
  it('serves the alarms uncached, then their notifications, and marks them read', async () => {
    await signInAs('support');
    const { platformAlarmService } = await import('@/lib/services/platformAlarmService');
    await platformAlarmService.record({
      source: 'cloudwatch',
      alarmKey: 'cloudwatch:web-cpu',
      name: 'web-cpu',
      summary: 'busy',
      state: 'on',
      at: new Date('2026-12-16T10:00:00.000Z'),
    });

    const alarms = await alarmsGet();
    expect(alarms.res.status).toBe(200);
    expect(alarms.res.headers.get('Cache-Control')).toBe('no-store');
    expect(alarms.body['current']).toHaveLength(1);
    expect(alarms.body['past']).toEqual([]);

    const list = await notifGet();
    expect(list.body['unreadCount']).toBe(1);

    expect((await notifPatch('')).body).toEqual({ marked: 1 });
    expect((await notifGet()).body['unreadCount']).toBe(0);
  });

  it('refuses a malformed or mistyped PATCH body', async () => {
    await signInAs('operator');
    expect((await notifPatch('{nope')).res.status).toBe(400);
    expect((await notifPatch('{"ids":"x"}')).res.status).toBe(400);
    expect((await notifPatch('{"ids":[1]}')).res.status).toBe(400);
    expect((await notifPatch('{"ids":["a"]}')).body).toEqual({ marked: 0 });
  });
});

describe('for everyone else', () => {
  it.each([
    ['no session', null],
    ['a tenant user', 'tenant'],
  ])('answers 404 and no data to %s', async (_label, who) => {
    if (who === 'tenant') await signInAs(null);
    for (const result of [await alarmsGet(), await notifGet(), await notifPatch('{}')]) {
      expect(result.res.status).toBe(404);
      expect(result.body).toEqual({ code: 'NOT_FOUND' });
    }
  });
});
