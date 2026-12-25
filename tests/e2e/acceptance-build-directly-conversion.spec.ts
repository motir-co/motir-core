// Acceptance E2E — a build-directly project becomes a regular one from its own settings (Story
// MOTIR-13099 · Subtask MOTIR-13426).
//
// THE RECORDED WALK (one chaptered test), as the workspace's administrator: the Project type
// room with its Conversion card; the notice read, reloaded away, and closed by Cancel, Escape
// and the scrim with nothing written; Confirm held in its pending state, then done, and the
// regular settings and navigation that follow; the app and every record of the project read
// unchanged; then the unhappy paths, one project each: a change that never reached the server,
// a change whose answer was lost, and two quick presses.
//
// HOW THE FAILURES ARE MADE. From the browser's side only, by standing in front of the
// conversion's own request (`_helpers/build-directly-conversion.ts`). The product has no hook.
//
// NOT WALKED, AND WHOSE IT IS: the real repository's commits and Actions variables, and the
// running app at its address, which a lane with no GitHub installation and no deployed app
// cannot read (the epic's closing live verification reads them; here the stored rows are
// compared whole); and the server refusing a person without `project:administer`, a call no
// screen makes (`tests/settings/projectConversion.integration.test.ts`).
//
// THE RECEIPT IS CI's: this repository's acceptance lane publishes a green run's walk as the
// story's acceptance video. The spec never resizes the page, and every expected string is read
// from `messages/en.json` at run time.
import { test, expect } from './_helpers/acceptance-video';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import { switchProject } from './_helpers/project-access-flows';
import {
  seedBuildDirectly,
  seedDirectlyBuiltApp,
  type BuildDirectlySeed,
} from './_helpers/build-directly-seed';
import {
  conversionControl,
  conversionNotice,
  conversionRecords,
  expectConversionDone,
  expectConversionError,
  expectNoRoomConverts,
  interceptConversion,
  openConversionNotice,
  openProjectTypeRoom,
  pressScrim,
  settingsRail,
  storedKind,
} from './_helpers/build-directly-conversion';
import { projectsService } from '@/lib/services/projectsService';
import { PROJECT_SETTINGS_ROOT } from '@/lib/settings/projectSettingsNav';
import en from '@/messages/en.json';

const nav = en.shell.nav;
const settingsNav = en.settings.nav;
const text = en.settings.projectType.conversionNotice;
const REGULAR_ROWS = [nav.roadmap, nav.backlog, nav.issues, nav.boards];
const DAY_MS = 24 * 60 * 60 * 1000;

test.describe.configure({ timeout: 480_000 });

let seed: BuildDirectlySeed;

test.beforeEach(async () => {
  await resetDatabase();
  seed = await seedBuildDirectly(`${Date.now()}`);
});

test.afterAll(async () => {
  await db.$disconnect();
});

/** Another build-directly project of the same workspace, for a path that needs its own. */
async function anotherBuildDirectlyProject(name: string, identifier: string) {
  const admin = await adminDb.user.findUniqueOrThrow({ where: { email: seed.adminEmail } });
  const { id } = await projectsService.createProject({
    workspaceId: seed.workspaceId,
    actorUserId: admin.id,
    name,
    identifier,
    kind: 'build_directly',
  });
  return { id, name };
}

test('a build-directly project is changed into a regular one, once, and nothing else moves', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-13099');
  const app = await seedDirectlyBuiltApp(seed, new Date(Date.now() + 20 * DAY_MS));
  // The free plan holds three projects, and each path that converts needs one of its own.
  await adminDb.organization.updateMany({
    data: { scaledTrackerSubscription: { status: 'active', seats: 5 } },
  });
  const lostAnswer = await anotherBuildDirectlyProject('Recipe Box', 'RCPE');
  const twoPresses = await anotherBuildDirectlyProject('Club Roster', 'CLUB');
  const before = await conversionRecords(app.projectId);
  expect(before.kind).toBe('build_directly');
  expect(before.kept).toMatchObject({ plans: 0, items: 0, jobs: 0 });
  expect(before.kept.repositories).toHaveLength(1);
  expect(before.kept.builds).toMatchObject([{ expiresAt: expect.any(Date) }]);
  expect(before.kept.applications).toMatchObject([{ productionAddress: app.address }]);

  const rail = page.getByRole('navigation', { name: 'Primary' });
  const notice = conversionNotice(page, en);
  const confirm = notice.getByRole('button', { name: text.confirm });

  await chapter('A build-directly project offers the change in its settings', async () => {
    await signIn(page, seed.adminEmail, seed.password);
    await switchProject(page, seed.withoutRepoName);
    await expect(rail.getByRole('link', { name: nav.build, exact: true })).toBeVisible();
    for (const label of REGULAR_ROWS) {
      await expect(rail.getByRole('link', { name: label, exact: true })).toHaveCount(0);
    }
    await beat();
    await openProjectTypeRoom(page, en);
    await expect(conversionControl(page, en)).toBeVisible();
    const rooms = settingsRail(page, en);
    await expect(rooms.getByRole('link', { name: settingsNav.projectType })).toBeVisible();
    await expect(rooms.getByRole('link', { name: settingsNav.members, exact: true })).toHaveCount(
      0,
    );
    await beat();
  });

  await chapter('The notice says what changes, and writes nothing', async () => {
    await openConversionNotice(page, en);
    await beat();
    expect(await conversionRecords(app.projectId)).toEqual(before);
    await page.reload();
    await expect(conversionControl(page, en)).toBeVisible();
    await expect(notice).toHaveCount(0);
    await expect(
      settingsRail(page, en).getByRole('link', { name: settingsNav.projectType }),
    ).toBeVisible();
    expect(await conversionRecords(app.projectId)).toEqual(before);
    await beat();
  });

  await chapter('Cancel, Escape and a press outside all leave it as it was', async () => {
    const ways = [
      () => notice.getByRole('button', { name: text.cancel }).click(),
      () => page.keyboard.press('Escape'),
      () => pressScrim(page),
    ];
    for (const close of ways) {
      await openConversionNotice(page, en);
      await beat();
      await close();
      await expect(notice).toHaveCount(0);
      expect(await conversionRecords(app.projectId)).toEqual(before);
      await openProjectTypeRoom(page, en);
      await expect(conversionControl(page, en)).toBeVisible();
    }
    await beat();
  });

  await chapter('Confirm cannot be dismissed while it saves, then it is done', async () => {
    const held = await interceptConversion(page, app.projectId, 'hold');
    await openConversionNotice(page, en);
    await confirm.click();
    const pending = notice.getByRole('button', { name: text.pending });
    await expect(pending).toHaveAttribute('aria-busy', 'true');
    await expect(notice.getByRole('button', { name: text.cancel })).toBeDisabled();
    await expect(notice.getByRole('button', { name: 'Close' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await pressScrim(page);
    await beat();
    await expect(pending).toBeVisible();
    await held.release();
    await expectConversionDone(page, en);
    expect(held.requests()).toBe(1);
    expect(await storedKind(app.projectId)).toBe('regular');
    await beat();
  });

  await chapter('It has the settings and the navigation of a regular project', async () => {
    await notice.getByRole('button', { name: text.goToSettings }).click();
    await page.waitForURL((url) => url.pathname === PROJECT_SETTINGS_ROOT);
    const rooms = settingsRail(page, en);
    await expect(rooms.getByRole('link', { name: settingsNav.members, exact: true })).toBeVisible();
    await expect(rooms.getByRole('link', { name: settingsNav.projectType })).toHaveCount(0);
    await beat();
    const opened = await expectNoRoomConverts(page, en);
    expect(opened.length).toBeGreaterThan(5);
    await page.goto('/workbench');
    for (const label of REGULAR_ROWS) {
      await expect(rail.getByRole('link', { name: label, exact: true })).toBeVisible();
    }
    await expect(rail.getByRole('link', { name: nav.build, exact: true })).toHaveCount(0);
    await beat();
  });

  await chapter('The app, its expiry and its one repository are as they were', async () => {
    // Whole rows: the address, the state, who may open it, the expiry, the members, and no
    // plan, work item or generation job.
    const after = await conversionRecords(app.projectId);
    expect(after.kind).toBe('regular');
    expect(after.kept).toEqual(before.kept);
    await beat();
  });

  await chapter('A change that did not reach Motir says so, and can be tried again', async () => {
    await switchProject(page, seed.withRepoName);
    await openProjectTypeRoom(page, en);
    const refused = await interceptConversion(page, seed.withRepoId, 'refuse');
    await openConversionNotice(page, en);
    await confirm.click();
    await expectConversionError(page, en);
    expect(await storedKind(seed.withRepoId)).toBe('build_directly');
    // The page under an open dialog is hidden from assistive technology, not from the eye.
    const under = { includeHidden: true };
    await expect(
      page
        .getByRole('navigation', { name: settingsNav.eyebrow, ...under })
        .getByRole('link', { name: settingsNav.projectType, ...under }),
    ).toBeVisible();
    await beat();
    await refused.release();
    await notice.getByRole('button', { name: text.retry }).click();
    await expectConversionDone(page, en);
    expect(await storedKind(seed.withRepoId)).toBe('regular');
    await beat();
    await notice.getByRole('button', { name: text.goToSettings }).click();
    await expect(
      settingsRail(page, en).getByRole('link', { name: settingsNav.members, exact: true }),
    ).toBeVisible();
  });

  await chapter('A change that was saved but not answered ends as done', async () => {
    await page.goto('/workbench');
    await switchProject(page, lostAnswer.name);
    await openProjectTypeRoom(page, en);
    const lost = await interceptConversion(page, lostAnswer.id, 'lose-answer');
    await openConversionNotice(page, en);
    await confirm.click();
    await expectConversionError(page, en);
    // The write landed; only its answer did not.
    const landed = await adminDb.project.findUniqueOrThrow({ where: { id: lostAnswer.id } });
    expect(landed.kind).toBe('regular');
    await beat();
    await lost.release();
    await notice.getByRole('button', { name: text.retry }).click();
    await expectConversionDone(page, en);
    // The second ask found the work done: the row was not written again.
    expect(await adminDb.project.findUniqueOrThrow({ where: { id: lostAnswer.id } })).toEqual(
      landed,
    );
    await beat();
    await notice.getByRole('button', { name: text.goToSettings }).click();
    await expect(
      settingsRail(page, en).getByRole('link', { name: settingsNav.members, exact: true }),
    ).toBeVisible();
  });

  await chapter('Two quick presses make one change', async () => {
    await page.goto('/workbench');
    await switchProject(page, twoPresses.name);
    await openProjectTypeRoom(page, en);
    const held = await interceptConversion(page, twoPresses.id, 'hold');
    await openConversionNotice(page, en);
    await confirm.dblclick();
    await expect(notice.getByRole('button', { name: text.pending })).toBeDisabled();
    await beat();
    await held.release();
    await expectConversionDone(page, en);
    expect(held.requests()).toBe(1);
    expect(await storedKind(twoPresses.id)).toBe('regular');
    await beat();
  });
});
