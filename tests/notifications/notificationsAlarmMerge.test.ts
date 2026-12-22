import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { notificationsService } from '@/lib/services/notificationsService';
import { platformAlarmService } from '@/lib/services/platformAlarmService';
import { workspacesService } from '@/lib/services/workspacesService';
import { createTestUser, makeWorkItemFixture } from '../fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// The bell merges a platform staff member's ALARM notifications into the feed
// (MOTIR-13116); a person who is not staff sees none of them. Real Postgres.

beforeEach(async () => {
  await truncateAuthTables();
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "platform_alarm" CASCADE');
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function member(platformRole: 'support' | null) {
  const fx = await makeWorkItemFixture();
  const user = await createTestUser({ name: 'Bell reader' });
  await workspacesService.addMember({ userId: user.id, workspaceId: fx.workspaceId });
  if (platformRole) {
    await adminDb.user.update({ where: { id: user.id }, data: { platformRole } });
  }
  return { user, ctx: { userId: user.id, workspaceId: fx.workspaceId } };
}

const on = (key: string, at: string) => ({
  source: 'cloudwatch' as const,
  alarmKey: `cloudwatch:${key}`,
  name: key,
  summary: `${key} on`,
  state: 'on' as const,
  at: new Date(at),
});

describe('alarm notifications in the bell', () => {
  it('adds them to the first Direct window and to every unread count, for staff', async () => {
    const { ctx } = await member('support');
    await platformAlarmService.record(on('motir-web-cpu', '2026-12-16T10:00:00.000Z'));
    await platformAlarmService.record(on('motir-relay-steal', '2026-12-16T11:00:00.000Z'));

    const page = await notificationsService.listNotifications({}, ctx);
    expect(page.alarms).toHaveLength(2);
    expect(page.unreadCount).toBe(2);
    expect(page.unreadByCategory.direct).toBe(2);
    expect(page.unreadByCategory.watching).toBe(0);
    expect((await notificationsService.getUnreadCount(ctx)).unreadCount).toBe(2);
  });

  it('keeps the rows off the Watching tab and later windows, but still counts them', async () => {
    const { ctx } = await member('support');
    await platformAlarmService.record(on('motir-web-cpu', '2026-12-16T10:00:00.000Z'));

    const watching = await notificationsService.listNotifications({ category: 'watching' }, ctx);
    expect(watching.alarms).toBeUndefined();
    expect(watching.unreadCount).toBe(1);
    const later = await notificationsService
      .listNotifications({ cursor: 'x' }, ctx)
      .catch(() => null);
    if (later) expect(later.alarms).toBeUndefined();
  });

  it('shows a person who is not staff nothing of them', async () => {
    const staff = await member('support');
    const plain = await member(null);
    await platformAlarmService.record(on('motir-web-cpu', '2026-12-16T10:00:00.000Z'));

    const page = await notificationsService.listNotifications({}, plain.ctx);
    expect(page.alarms).toBeUndefined();
    expect(page.unreadCount).toBe(0);
    expect((await notificationsService.getUnreadCount(plain.ctx)).unreadCount).toBe(0);
    expect((await notificationsService.listNotifications({}, staff.ctx)).alarms).toHaveLength(1);
  });

  it('clears them with "mark all as read", and a mark-all result carries no stale count', async () => {
    const { ctx } = await member('support');
    await platformAlarmService.record(on('motir-web-cpu', '2026-12-16T10:00:00.000Z'));

    const result = await notificationsService.markAllRead(ctx);
    expect(result.unreadCount).toBe(0);
    expect((await notificationsService.getUnreadCount(ctx)).unreadCount).toBe(0);
    const after = await notificationsService.listNotifications({}, ctx);
    expect(after.alarms?.every((a) => a.readAt !== null)).toBe(true);
  });
});
