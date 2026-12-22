// E2E: a build-directly project's navigation on a phone-width viewport and in Chinese (Story
// MOTIR-13098 · Subtask MOTIR-13173). Main-lane evidence for the gate; the recorded walk is
// `acceptance-build-directly-navigation.spec.ts`.
//
// Strings are read from `messages/<locale>.json` and the settings registry at run time.
import { expect, test } from '@playwright/test';
import { resetDatabase, db, adminDb } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import { assertNoRawKeys, msg, saveAccountLanguageInSettings } from './_helpers/i18n-walk';
import { seedBuildDirectly, type BuildDirectlySeed } from './_helpers/build-directly-seed';
import { PROJECT_SETTINGS_NAV } from '@/lib/settings/projectSettingsNav';

test.describe.configure({ timeout: 240_000 });

const typeHref = PROJECT_SETTINGS_NAV.find((e) => e.id === 'project-type')!.href;

let seed: BuildDirectlySeed;

test.beforeEach(async () => {
  await resetDatabase();
  seed = await seedBuildDirectly(`${Date.now()}`);
  // Start the person inside the build-directly project.
  await adminDb.workspaceMembership.updateMany({
    where: { workspaceId: seed.workspaceId },
    data: { activeProjectId: seed.withoutRepoId },
  });
});

test.afterAll(async () => {
  await db.$disconnect();
});

test('the narrow drawer offers Build and none of the project-management rows', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, seed.adminEmail, seed.password);
  await page.getByRole('button', { name: 'Open navigation' }).click();
  const drawer = page.getByRole('dialog').or(page.getByRole('navigation', { name: 'Primary' }));
  await expect(
    drawer.getByRole('link', { name: msg('en', 'shell.nav.build'), exact: true }),
  ).toBeVisible();
  for (const key of ['roadmap', 'backlog', 'issues', 'boards']) {
    await expect(
      drawer.getByRole('link', { name: msg('en', `shell.nav.${key}`), exact: true }),
    ).toHaveCount(0);
  }
});

test('in Chinese the rail and the settings room read in Chinese, with no raw keys', async ({
  page,
}) => {
  await signIn(page, seed.adminEmail, seed.password);
  await saveAccountLanguageInSettings(page, 'zh');
  await page.goto('/workbench');
  const build = msg('zh', 'shell.nav.build');
  await expect(
    page.getByRole('navigation').getByRole('link', { name: build, exact: true }).first(),
  ).toBeVisible();
  await assertNoRawKeys(page, 'the build-directly rail');

  await page.goto(typeHref);
  await expect(
    page.getByRole('heading', { name: msg('zh', 'settings.projectType.title') }),
  ).toBeVisible();
  await expect(page.getByText(msg('zh', 'settings.nav.projectType')).first()).toBeVisible();
  await assertNoRawKeys(page, 'the Project type room');
  await expect(page.getByText(/Prototype/i)).toHaveCount(0);
});
