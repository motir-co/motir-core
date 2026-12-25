// E2E: the conversion of a build-directly project, for what its recorded walk must not carry
// (Story MOTIR-13099 · Subtask MOTIR-13426): a person who may only browse, a regular project's
// settings, a phone-width viewport and Chinese. The recorded walk is
// `acceptance-build-directly-conversion.spec.ts`.
//
// Strings are read from `messages/<locale>.json` at run time.
import { expect, test } from '@playwright/test';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import { assertNoRawKeys, saveAccountLanguageInSettings } from './_helpers/i18n-walk';
import {
  addViewer,
  seedBuildDirectly,
  type BuildDirectlySeed,
} from './_helpers/build-directly-seed';
import {
  PROJECT_TYPE_HREF,
  conversionControl,
  conversionNotice,
  expectConversionDone,
  expectConversionError,
  expectNoRoomConverts,
  interceptConversion,
  openConversionNotice,
  openProjectTypeRoom,
  storedKind,
} from './_helpers/build-directly-conversion';
import { PROJECT_SETTINGS_ROOT } from '@/lib/settings/projectSettingsNav';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';

test.describe.configure({ timeout: 240_000 });

const PROTOTYPE = /prototype|原型/i;

let seed: BuildDirectlySeed;
let slug: string;

test.beforeEach(async () => {
  await resetDatabase();
  slug = `${Date.now()}`;
  seed = await seedBuildDirectly(slug);
});

test.afterAll(async () => {
  await db.$disconnect();
});

/** Start the administrator inside `projectId`. */
const startIn = (projectId: string) =>
  adminDb.workspaceMembership.updateMany({
    where: { workspaceId: seed.workspaceId },
    data: { activeProjectId: projectId },
  });

test('a person who may only browse sees the card and nothing that converts', async ({ page }) => {
  const viewerEmail = await addViewer(seed, seed.withoutRepoId, slug);
  await signIn(page, viewerEmail, seed.password);
  await openProjectTypeRoom(page, en);
  await expect(conversionControl(page, en)).toHaveCount(0);
  await expect(page.getByText(PROTOTYPE)).toHaveCount(0);
  expect(await expectNoRoomConverts(page, en)).toContain(PROJECT_TYPE_HREF);
  expect(await storedKind(seed.withoutRepoId)).toBe('build_directly');
});

test('no room of a regular project converts it, in either direction', async ({ page }) => {
  await signIn(page, seed.adminEmail, seed.password);
  await page.goto(PROJECT_SETTINGS_ROOT);
  const rooms = await expectNoRoomConverts(page, en);
  expect(rooms.length).toBeGreaterThan(5);
  expect(rooms).not.toContain(PROJECT_TYPE_HREF);
  await page.goto(PROJECT_TYPE_HREF);
  await expect(
    page.getByRole('heading', { name: en.settings.projectType.notFound.title }),
  ).toBeVisible();
  expect(await storedKind(seed.regularId)).toBe('regular');
});

test('at phone width the card and the notice can be read and used', async ({ page }) => {
  await startIn(seed.withoutRepoId);
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, seed.adminEmail, seed.password);
  await openProjectTypeRoom(page, en);
  await conversionControl(page, en).scrollIntoViewIfNeeded();
  await expect(conversionControl(page, en)).toBeInViewport({ ratio: 1 });

  const text = en.settings.projectType.conversionNotice;
  const notice = await openConversionNotice(page, en);
  for (const point of await notice.getByRole('listitem').all()) {
    await point.scrollIntoViewIfNeeded();
    await expect(point).toBeInViewport({ ratio: 1 });
    // Wrapped, never cut off at the side.
    expect(await point.evaluate((li) => li.scrollWidth <= li.clientWidth)).toBe(true);
  }
  await expect(notice.getByRole('button', { name: text.confirm })).toBeInViewport({ ratio: 1 });
  await expect(notice.getByRole('button', { name: text.cancel })).toBeInViewport({ ratio: 1 });
  await notice.getByRole('button', { name: text.cancel }).click();
  await expect(notice).toHaveCount(0);

  await openConversionNotice(page, en);
  await notice.getByRole('button', { name: text.confirm }).click();
  await expectConversionDone(page, en);
  await expect(notice.getByRole('button', { name: text.goToSettings })).toBeInViewport({
    ratio: 1,
  });
  expect(await storedKind(seed.withoutRepoId)).toBe('regular');
});

test('in Chinese every state of the change reads as the catalogue says', async ({ page }) => {
  await startIn(seed.withoutRepoId);
  await signIn(page, seed.adminEmail, seed.password);
  await saveAccountLanguageInSettings(page, 'zh');
  const text = zh.settings.projectType.conversionNotice;
  const notice = conversionNotice(page, zh);
  const readsClean = async (where: string) => {
    await assertNoRawKeys(page, where);
    await expect(page.getByText(PROTOTYPE)).toHaveCount(0);
  };

  await openProjectTypeRoom(page, zh);
  await expect(conversionControl(page, zh)).toBeVisible();
  await readsClean('the Conversion card');

  const refused = await interceptConversion(page, seed.withoutRepoId, 'refuse');
  await openConversionNotice(page, zh);
  await readsClean('the Conversion notice');
  await notice.getByRole('button', { name: text.confirm }).click();
  await expectConversionError(page, zh);
  await readsClean('the notice after a failure');
  await refused.release();

  const held = await interceptConversion(page, seed.withoutRepoId, 'hold');
  await notice.getByRole('button', { name: text.retry }).click();
  await expect(notice.getByRole('button', { name: text.pending })).toBeVisible();
  await readsClean('the notice while it saves');
  await held.release();
  await expectConversionDone(page, zh);
  await readsClean('the notice when it is done');
  expect(await storedKind(seed.withoutRepoId)).toBe('regular');
});
