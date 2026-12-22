// Acceptance E2E — a build-directly project is its own kind of project (Story MOTIR-13098 ·
// Subtask MOTIR-13173).
//
// THE RECORDED WALK (one chaptered test): a regular project's rail as the baseline; the same
// person in a build-directly project, where the rail offers only Build and the rows the kind keeps
// (expanded, then collapsed); the ⌘K palette offering only those destinations; Settings → the
// project rail holding only Project type; two typed addresses (Members, Repositories) refused as
// "not found"; the Project type address refused as ITS own not-found in a regular project; the
// repository never presented; and a switch back to the regular project restoring the full rail.
//
// THE RECEIPT IS CI's: this repository's acceptance lane publishes a green run's walk as the
// story's acceptance video. The spec never resizes the page.
//
// Every expected string is read from `messages/en.json` and the settings registry at run time.
// Nothing waits on a timeout: each step settles on a role read.
import { test, expect } from './_helpers/acceptance-video';
import { resetDatabase, db } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import { switchProject, expectNotFound, openSwitcher } from './_helpers/project-access-flows';
import { seedBuildDirectly, type BuildDirectlySeed } from './_helpers/build-directly-seed';
import { PROJECT_SETTINGS_NAV } from '@/lib/settings/projectSettingsNav';
import en from '@/messages/en.json';

const nav = en.shell.nav;
const settingsNav = en.settings.nav;
const typeRoom = en.settings.projectType;
const typeHref = PROJECT_SETTINGS_NAV.find((e) => e.id === 'project-type')!.href;
const membersHref = PROJECT_SETTINGS_NAV.find((e) => e.id === 'members')!.href;
const reposHref = PROJECT_SETTINGS_NAV.find((e) => e.id === 'repositories')!.href;

test.describe.configure({ timeout: 240_000 });

let seed: BuildDirectlySeed;

test.beforeEach(async () => {
  await resetDatabase();
  seed = await seedBuildDirectly(`${Date.now()}`);
});

test.afterAll(async () => {
  await db.$disconnect();
});

test('a build-directly project shows only its own navigation, settings and addresses', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-13098');
  const rail = page.getByRole('navigation', { name: 'Primary' });
  const ProjectManagementRows = [nav.roadmap, nav.backlog, nav.issues, nav.boards];

  await chapter('A regular project keeps its full rail', async () => {
    await signIn(page, seed.adminEmail, seed.password);
    await expect(page.getByRole('button', { name: 'Switch project' })).toContainText(
      seed.regularName,
    );
    await expect(rail.getByRole('link', { name: nav.roadmap })).toBeVisible();
    await expect(rail.getByRole('link', { name: nav.build, exact: true })).toHaveCount(0);
    await beat();
  });

  await chapter('A build-directly project has no project-management rows', async () => {
    await switchProject(page, seed.withRepoName);
    await expect(rail.getByRole('link', { name: nav.build, exact: true })).toBeVisible();
    for (const label of ProjectManagementRows) {
      await expect(rail.getByRole('link', { name: label, exact: true })).toHaveCount(0);
    }
    await beat();
    await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeVisible();
    await expect(rail.getByRole('link', { name: nav.roadmap })).toHaveCount(0);
    await beat();
    await page.getByRole('button', { name: 'Expand sidebar' }).click();
    await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeVisible();
  });

  await chapter('The command palette offers only the kind’s destinations', async () => {
    const isMac = await page.evaluate(() => /mac|iphone|ipad|ipod/i.test(navigator.platform));
    await page.keyboard.press(`${isMac ? 'Meta' : 'Control'}+k`);
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await expect(palette).toBeVisible();
    await page.keyboard.type(nav.roadmap);
    await expect(palette.getByRole('option', { name: new RegExp(nav.roadmap) })).toHaveCount(0);
    await beat();
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();
  });

  await chapter('Settings holds only the build-directly room', async () => {
    await page.goto(typeHref);
    await expect(page.getByRole('heading', { name: typeRoom.title })).toBeVisible();
    const settingsRail = page.getByRole('navigation', { name: settingsNav.eyebrow });
    await expect(settingsRail.getByRole('link', { name: settingsNav.projectType })).toBeVisible();
    for (const label of [settingsNav.members, settingsNav.repositories, settingsNav.workflow]) {
      await expect(settingsRail.getByRole('link', { name: label, exact: true })).toHaveCount(0);
    }
    await beat();
  });

  await chapter('Typed addresses of regular rooms are not found', async () => {
    await expectNotFound(page, membersHref);
    await beat();
    await expectNotFound(page, reposHref);
    await beat();
  });

  await chapter('The repository is never presented', async () => {
    await page.goto(typeHref);
    await expect(page.getByRole('heading', { name: typeRoom.title })).toBeVisible();
    await expect(page.getByText(seed.withRepoRepositoryName)).toHaveCount(0);
    const popover = await openSwitcher(page);
    await expect(popover.getByText(seed.withoutRepoName, { exact: true })).toBeVisible();
    await expect(popover.getByText(seed.withRepoRepositoryName)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await beat();
  });

  await chapter('The regular project refuses the build-directly room', async () => {
    await switchProject(page, seed.regularName);
    await page.goto(typeHref);
    await expect(page.getByRole('heading', { name: typeRoom.notFound.title })).toBeVisible();
    await beat();
  });

  await chapter('Back in the regular project the full rail returns', async () => {
    await page.goto('/workbench');
    await expect(rail.getByRole('link', { name: nav.roadmap })).toBeVisible();
    await expect(rail.getByRole('link', { name: nav.build, exact: true })).toHaveCount(0);
    await beat();
  });
});
