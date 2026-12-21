import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// GET /api/platform/alarms/past and /firing (MOTIR-13116): the session gate and
// the answers, against a real Postgres. Only `getSession()` is stubbed.

let currentSession: { user: { id: string; email: string; name: string } } | null = null;
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: vi.fn(async () => currentSession),
}));

async function signInAs(role: 'support' | null) {
  const u = await createTestUser({ email: `alarm-routes-${Math.random()}@example.com` });
  if (role) await adminDb.user.update({ where: { id: u.id }, data: { platformRole: role } });
  currentSession = { user: { id: u.id, email: u.email, name: u.name } };
}

async function routes() {
  vi.resetModules();
  return {
    past: await import('@/app/api/platform/alarms/past/route'),
    firing: await import('@/app/api/platform/alarms/firing/route'),
    service: (await import('@/lib/services/platformAlarmService')).platformAlarmService,
  };
}
const req = (path: string) => new NextRequest(`http://localhost:3000${path}`);

beforeEach(async () => {
  currentSession = null;
  await truncateAuthTables();
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "platform_alarm" CASCADE');
});

describe('GET /api/platform/alarms/firing', () => {
  it('answers the number of alarms on, to staff', async () => {
    await signInAs('support');
    const { firing, service } = await routes();
    await service.record({
      source: 'cloudwatch',
      alarmKey: 'cloudwatch:a',
      name: 'a',
      summary: 's',
      state: 'on',
      at: new Date('2026-12-01T00:00:00Z'),
    });
    const res = await firing.GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ firing: 1 });
  });

  it('is the console’s not-found for a non-staff person and for no session', async () => {
    const { firing } = await routes();
    expect((await firing.GET()).status).toBe(404);
    await signInAs(null);
    const again = await routes();
    expect((await again.firing.GET()).status).toBe(404);
  });
});

describe('GET /api/platform/alarms/past', () => {
  it('requires a cursor, and refuses a malformed one', async () => {
    await signInAs('support');
    const { past } = await routes();
    const missing = await past.GET(req('/api/platform/alarms/past'));
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ code: 'CURSOR_REQUIRED' });
    const bad = await past.GET(req('/api/platform/alarms/past?cursor=garbage'));
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe('ALARM_CURSOR_INVALID');
  });

  it('answers the next window to staff', async () => {
    await signInAs('support');
    const { past } = await routes();
    const res = await past.GET(
      req('/api/platform/alarms/past?cursor=2026-12-01T00:00:00.000Z%7Cx'),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ past: [], pastTotal: 0, nextCursor: null });
  });

  it('is the not-found for a non-staff person, whether or not a cursor is sent', async () => {
    await signInAs(null);
    const { past } = await routes();
    expect((await past.GET(req('/api/platform/alarms/past'))).status).toBe(404);
    expect((await past.GET(req('/api/platform/alarms/past?cursor=a%7Cb'))).status).toBe(404);
  });
});
