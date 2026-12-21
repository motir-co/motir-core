import { expect, test } from '@playwright/test';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signUp } from './_helpers/shell-session';
import { platformAlarmService } from '@/lib/services/platformAlarmService';
import enMessages from '@/messages/en.json';

/**
 * MOTIR-13116 — a platform admin receives an alarm notification in the bell,
 * opens the alarms page from it, and sees the alarm move to Past once it ends.
 * A person who is not staff gets the admin area's not-found and no notification.
 *
 * The alarm is recorded through the same service the SNS webhook calls (the
 * webhook's signature gate is MOTIR-13115's tests); everything after that is the
 * browser. Every wait is rendered text, a URL or a response; there is no timer.
 */

const am = enMessages.platformAdmin.alarms;
const ALARM = 'motir-web-cpu';
const WORDS = 'Web is running at full CPU';

test.describe.configure({ timeout: 120_000 });

test.beforeEach(async () => {
  await resetDatabase();
  // A delete, not a truncate: the alarm tables are not the job tables the lane's
  // worker contends on, and a truncate here would need the deadlock-retry door.
  await adminDb.platformAlarm.deleteMany();
});

test.afterAll(async () => {
  await db.$disconnect();
});

const change = (state: 'on' | 'off', at: Date) => ({
  source: 'cloudwatch' as const,
  alarmKey: `cloudwatch:${ALARM}`,
  name: ALARM,
  summary: 'Threshold crossed',
  state,
  at,
});

test('a platform admin is told in the bell, opens the page from it, and sees the alarm end', async ({
  page,
}) => {
  const email = 'e2e-admin-alarms@example.com';
  await signUp(page, email);
  await db.user.update({ where: { email }, data: { platformRole: 'support' } });

  const startedAt = new Date(Date.now() - 2 * 3_600_000);
  await platformAlarmService.record(change('on', startedAt), startedAt);

  // The bell counts it as unread and shows its row, in plain words.
  await page.reload();
  const bell = page.getByRole('button', { name: /^Notifications, \d+ unread$/ });
  await expect(bell).toBeVisible();
  await bell.click();
  const row = page.locator('[data-alarm-notification="started"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText(`${WORDS} is firing`);

  // A click opens the alarms page on that alarm, ringed, under Firing now.
  await row.getByRole('link').click();
  await page.waitForURL(/\/admin\/alarms\?alarm=/);
  await expect(page.getByRole('heading', { name: am.title, level: 1 })).toBeVisible();
  const firing = page.getByRole('main').getByTestId('alarms-firing');
  await expect(firing).toContainText(WORDS);
  await expect(firing.locator('[aria-current]')).toHaveCount(1);
  // The rail signals it, with words a screen reader reads.
  await expect(page.getByRole('link', { name: /Alarms/ }).first()).toContainText('1 alarm firing');

  // It ends: the alarm leaves Firing now for Past alarms, and the page says so.
  await platformAlarmService.record(change('off', new Date()));
  await page.reload();
  await expect(page.getByRole('main').getByTestId('alarms-all-clear')).toBeVisible();
  await expect(page.getByRole('main').getByTestId('alarms-firing')).toHaveCount(0);
  await expect(page.getByRole('main').getByTestId('alarms-past')).toContainText(WORDS);
});

test('a person who is not staff gets the not-found and no alarm notification', async ({ page }) => {
  const email = 'e2e-admin-alarms-denied@example.com';
  await signUp(page, email);
  const staff = await db.user.create({
    data: { email: 'e2e-alarms-staff@example.com', name: 'Staff', platformRole: 'support' },
  });
  expect(staff.id).toBeTruthy();
  const at = new Date(Date.now() - 3_600_000);
  await platformAlarmService.record(change('on', at), at);

  const res = await page.goto('/admin/alarms');
  expect(res?.status()).toBe(404);
  const api = await page.request.get('/api/platform/alarms/firing');
  expect(api.status()).toBe(404);

  await page.goto('/workbench');
  await page.getByRole('button', { name: /^Notifications/ }).click();
  await expect(page.locator('[data-alarm-notification]')).toHaveCount(0);
});
