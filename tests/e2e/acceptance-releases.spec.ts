// Acceptance E2E: a live project's releases (Story MOTIR-7138 · MOTIR-13857; design
// `design/releases/releases.mock.html`). The receipt a person watches to accept the story.
//
//   THE RECORDED WALK is the story's verification recipe, its twelve steps in its order. A
//   Developing project has no Releases page. An administrator sets it Live, creates, edits
//   and is refused a used version; the project then cannot go back to Developing; a member
//   reads the same releases with no control; the administrator deletes them, sets the
//   project back, and opens a second project whose released release cannot be changed.
//
//   TWO MORE TESTS, without chapters and without a story, so they publish nothing: the
//   page when its list cannot be read, and a member's writes sent past the missing controls.
//
// ── WHAT IS STAGED ──────────────────────────────────────────────────────────
// Nothing in this story marks a release released, so the second project's are stored by the
// set-up. The failed read fails the one request the page makes for its list, in the
// browser. Every other request reaches the real server.
//
// ── THE WAITS ───────────────────────────────────────────────────────────────
// Every write waits on its own answer, and every absence is read after a presence that
// proves the page got there. `beat()` and the chapter hold are pacing, taken after the
// assertion that proved the step.
//
// Runs under playwright.acceptance.config.ts, whose lane publishes the receipt on a green
// run.
import type { Locator, Page } from '@playwright/test';
import { test, expect, FIRST_PAINT_MS } from './_helpers/acceptance-video';
import { actionWrite } from './_helpers/authoritative-signal';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { assertNoRawKeys, msg } from './_helpers/i18n-walk';
import {
  PERMISSION_GATED_PROJECT_KEY as FIRST_KEY,
  seedPermissionGatedUi,
  type PermissionGatedSeed,
} from './_helpers/permission-gated-ui-seed';
import { switchProject } from './_helpers/project-access-flows';
import { signIn } from './_helpers/shell-session';
import type { ProjectPhase } from '@/lib/dto/projects';
import type { ProjectReleaseDto } from '@/lib/dto/releases';
import { projectsService } from '@/lib/services/projectsService';
import { PROJECT_SETTINGS_NAV } from '@/lib/settings/projectSettingsNav';
import { RELEASES_HREF } from '@/lib/settings/releasesHref';

test.describe.configure({ timeout: 420_000 });

const t = (key: string, args?: Record<string, string>) => msg('en', `releases.${key}`, args);
const phaseCopy = (key: string) => msg('en', `settings.phase.${key}`);
const PHASE_HREF = PROJECT_SETTINGS_NAV.find((entry) => entry.id === 'phase')!.href;
const SECOND = { key: 'SHIP', name: 'Shipped Project' };

let seed: PermissionGatedSeed;

test.beforeEach(async () => {
  await resetDatabase();
  seed = await seedPermissionGatedUi(`releases${Date.now().toString(36)}`);
  // The second project, Live, with one release planned and one that has gone out.
  const { workspaceId } = seed;
  const admin = await adminDb.user.findUniqueOrThrow({ where: { email: seed.adminEmail } });
  const second = await projectsService.createProject({
    workspaceId,
    actorUserId: admin.id,
    name: SECOND.name,
    identifier: SECOND.key,
  });
  await adminDb.project.update({ where: { id: second.id }, data: { phase: 'live' } });
  const shared = { projectId: second.id, workspaceId };
  await adminDb.release.createMany({
    data: [
      {
        ...shared,
        version: '3.0',
        releaseDate: new Date('2026-11-02'),
        description: 'The first public version',
        stage: 'released',
      },
      {
        ...shared,
        version: '3.1',
        releaseDate: new Date('2027-09-06'),
        description: 'Weekly email summary',
      },
    ],
  });
});

test.afterAll(async () => {
  await db.$disconnect();
});

// ── The project's navigation ────────────────────────────────────────────────

const main = (page: Page) => page.getByRole('main');
const rail = (page: Page) => page.getByRole('navigation', { name: 'Primary' });
const railRow = (page: Page) =>
  rail(page).getByRole('link', { name: msg('en', 'shell.nav.releases'), exact: true });

/** The rail's rows, top to bottom, once its first is drawn. */
async function railRows(page: Page): Promise<string[]> {
  const roadmap = rail(page).getByRole('link', { name: msg('en', 'shell.nav.roadmap') });
  await expect(roadmap).toBeVisible({ timeout: FIRST_PAINT_MS });
  return (await rail(page).getByRole('link').allInnerTexts()).map((text) => text.trim());
}

async function openPalette(page: Page): Promise<Locator> {
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette.getByRole('option', { name: 'Go to Work Items' })).toBeVisible();
  return palette;
}
const paletteEntry = (palette: Locator) =>
  palette.getByRole('option', { name: msg('en', 'shell.commandPalette.goToReleases') });

// ── The Releases page ───────────────────────────────────────────────────────

const header = (page: Page) =>
  main(page).getByRole('heading', { level: 1, name: t('title'), exact: true });
const rows = (page: Page) => main(page).getByTestId('release-row');
const row = (page: Page, version: string) =>
  rows(page).filter({ has: page.getByRole('heading', { name: version, exact: true }) });
const create = (page: Page) => main(page).getByRole('button', { name: t('create') });
const versions = (page: Page) => rows(page).getByRole('heading').allInnerTexts();

/** The page is there, and reads in words. */
async function onReleases(page: Page) {
  await page.waitForURL((url) => url.pathname === RELEASES_HREF);
  await expect(header(page)).toBeVisible({ timeout: FIRST_PAINT_MS });
  await expect(main(page).getByTestId('releases-frame')).toHaveCount(0);
  await assertNoRawKeys(page, RELEASES_HREF);
}
async function openFromRail(page: Page) {
  await railRow(page).click();
  await onReleases(page);
}

const ADDRESS = `/api/projects/${FIRST_KEY}/releases`;
/** The answer to one write at the releases addresses. Arm it before the click. */
const written = (page: Page, method: 'POST' | 'PATCH' | 'DELETE') =>
  page.waitForResponse(
    (res) => res.request().method() === method && new URL(res.url()).pathname.startsWith(ADDRESS),
  );

/** Next month's `day`: what its button is called in the date picker, and what a row shows. */
function nextMonth(day: number) {
  const now = new Date();
  const date = new Date(Date.UTC(now.getFullYear(), now.getMonth() + 1, day));
  const show = (month: 'long' | 'short') =>
    date.toLocaleDateString('en-US', { month, day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return { button: show('long'), shown: show('short') };
}

const field = (dialog: Locator, key: string) => dialog.getByLabel(t(key), { exact: true });
async function pickDate(page: Page, dialog: Locator, day: number) {
  await field(dialog, 'releaseDate').click();
  const picker = page.getByRole('dialog', { name: t('releaseDate') });
  await picker.getByRole('button', { name: 'Next month' }).click();
  await picker.getByRole('button', { name: nextMonth(day).button, exact: true }).click();
  await expect(picker).toBeHidden();
}
async function openCreate(page: Page) {
  await create(page).click();
  const dialog = page.getByRole('dialog', { name: t('create') });
  await expect(dialog).toBeVisible();
  return { dialog, submit: dialog.getByRole('button', { name: t('form.create') }) };
}

/** Delete one release: the question first, then the answer, then the row is gone. */
async function deleteRelease(page: Page, version: string, pause: () => Promise<void>) {
  await row(page, version)
    .getByRole('button', { name: t('delete.action') })
    .click();
  const question = page.getByRole('alertdialog', { name: t('delete.title', { version }) });
  await expect(question).toContainText(t('delete.body'));
  await pause();
  const deleted = written(page, 'DELETE');
  await question.getByRole('button', { name: t('delete.confirm') }).click();
  expect((await deleted).status(), `the delete of ${version}`).toBe(204);
  await expect(question).toBeHidden();
  await expect(header(page)).toBeVisible();
  await expect(row(page, version)).toHaveCount(0);
}

// ── The Phase room ──────────────────────────────────────────────────────────

const phaseOption = (page: Page, phase: ProjectPhase) =>
  page
    .getByRole('group', { name: phaseCopy('control.label') })
    .getByRole('button', { name: phaseCopy(`value.${phase}`), exact: true });
const storedPhase = async () =>
  (await adminDb.project.findUniqueOrThrow({ where: { id: seed.projectId } })).phase;

async function openPhase(page: Page, now: ProjectPhase) {
  await page.goto(PHASE_HREF);
  await expect(phaseOption(page, now)).toHaveAttribute('aria-pressed', 'true', {
    timeout: FIRST_PAINT_MS,
  });
  await assertNoRawKeys(page, PHASE_HREF);
}
async function choosePhase(page: Page, phase: ProjectPhase) {
  const answer = actionWrite(page, PHASE_HREF, phase);
  await phaseOption(page, phase).click();
  expect((await answer).status(), `the change to ${phase}`).toBe(200);
  await expect(phaseOption(page, phase)).toBeEnabled();
}

/** Leave the settings for the project, in the same document, and read its rail. */
async function backToProject(page: Page): Promise<string[]> {
  await page.evaluate(() => Object.assign(window, { __sameDocument: true }));
  await page
    .getByRole('link', { name: msg('en', 'settings.nav.backToProject', { projectName: PROJECT }) })
    .click();
  await expect(rail(page)).toBeVisible({ timeout: FIRST_PAINT_MS });
  const shown = await railRows(page);
  expect(
    await page.evaluate(() => '__sameDocument' in window),
    'the document was not reloaded',
  ).toBe(true);
  return shown;
}
const PROJECT = 'Permission-gated Project';

// ── The recorded walk ───────────────────────────────────────────────────────

test('A live project keeps its releases, and cannot go back to Developing while it has one', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-7138');
  // One page for both people, signed in by turns, so the recording shows what each sees.
  const signInAs = (email: string) => signIn(page, email, seed.password);
  const TWO_LINES = 'Saved views\nDark mode';
  const NOT_YET = 'Faster search';

  await chapter('A Developing project has no Releases page', async () => {
    await signInAs(seed.adminEmail);
    expect(await railRows(page)).toContain('Work Items');
    await expect(railRow(page)).toHaveCount(0);
    const palette = await openPalette(page);
    await expect(paletteEntry(palette)).toHaveCount(0);
    await beat();
    const answer = await page.goto(RELEASES_HREF);
    expect(answer!.status()).toBe(404);
    await expect(
      page.getByRole('heading', { name: msg('en', 'errors.notFound.title') }),
    ).toBeVisible({
      timeout: FIRST_PAINT_MS,
    });
    await expect(header(page)).toHaveCount(0);
  });

  await chapter('The administrator sets the project Live, and Releases appears', async () => {
    await openPhase(page, 'developing');
    await choosePhase(page, 'live');
    await expect(main(page)).toContainText(phaseCopy('hint.live'));
    expect(await storedPhase()).toBe('live');
    await beat();
    const shown = await backToProject(page);
    expect(shown[shown.indexOf('Roadmap') + 1]).toBe('Releases');
    await beat();
  });

  await chapter('The Releases page starts empty', async () => {
    await openFromRail(page);
    await expect(main(page).getByText(t('empty.title'))).toBeVisible();
    await expect(create(page)).toBeVisible();
    await beat();
    await rail(page).getByRole('link', { name: 'Work Items' }).click();
    // The next page drawn, not the last one gone: a shortcut pressed mid-navigation is lost.
    await expect(main(page).getByRole('link', { name: seed.itemKey }).first()).toBeVisible();
    await paletteEntry(await openPalette(page)).click();
    await onReleases(page);
  });

  await chapter('The administrator creates release 1.0', async () => {
    const { dialog, submit } = await openCreate(page);
    await expect(submit).toBeDisabled();
    await field(dialog, 'version').fill('1.0');
    await expect(submit).toBeDisabled();
    await pickDate(page, dialog, 20);
    await expect(submit).toBeEnabled();
    await field(dialog, 'description').fill(TWO_LINES);
    await beat();
    const saved = written(page, 'POST');
    await submit.click();
    expect((await saved).status()).toBe(201);
    await expect(dialog).toBeHidden();
    await expect(rows(page)).toHaveCount(1);
    await expect(row(page, '1.0')).toContainText(nextMonth(20).shown);
    // `innerText` keeps a line break only where the page really draws one.
    expect(await row(page, '1.0').getByRole('paragraph').innerText()).toBe(TWO_LINES);
    await beat();
  });

  await chapter('An earlier release, 0.9, is listed first', async () => {
    const { dialog, submit } = await openCreate(page);
    await field(dialog, 'version').fill('0.9');
    await pickDate(page, dialog, 10);
    const saved = written(page, 'POST');
    await submit.click();
    expect((await saved).status()).toBe(201);
    await expect(rows(page)).toHaveCount(2);
    expect(await versions(page)).toEqual(['0.9', '1.0']);
    await expect(row(page, '0.9')).toContainText(nextMonth(10).shown);
    await expect(row(page, '0.9')).toContainText(t('noDescription'));
    await beat();
  });

  await chapter('A version already used is refused', async () => {
    const { dialog, submit } = await openCreate(page);
    await field(dialog, 'version').fill('1.0');
    await pickDate(page, dialog, 25);
    const date = await field(dialog, 'releaseDate').innerText();
    await field(dialog, 'description').fill(NOT_YET);
    const answered = written(page, 'POST');
    await submit.click();
    expect((await answered).status()).toBe(409);
    await expect(dialog.getByRole('alert')).toHaveText(
      t('refused.versionTaken', { version: '1.0' }),
    );
    await expect(field(dialog, 'version')).toHaveValue('1.0');
    await expect(field(dialog, 'description')).toHaveValue(NOT_YET);
    expect(await field(dialog, 'releaseDate').innerText()).toBe(date);
    await expect(dialog.getByRole('button', { name: t('form.retry') })).toHaveCount(0);
    await beat();
    await dialog.getByRole('button', { name: t('form.cancel') }).click();
    await expect(dialog).toBeHidden();
    expect(await versions(page)).toEqual(['0.9', '1.0']);
  });

  await chapter('The administrator writes what is in 0.9', async () => {
    await row(page, '0.9')
      .getByRole('button', { name: t('edit') })
      .click();
    const dialog = page.getByRole('dialog', { name: t('form.titleEdit', { version: '0.9' }) });
    await expect(field(dialog, 'version')).toHaveValue('0.9');
    await expect(field(dialog, 'releaseDate')).toContainText(nextMonth(10).shown);
    await expect(field(dialog, 'description')).toHaveValue('');
    await field(dialog, 'description').fill(NOT_YET);
    await beat();
    const saved = written(page, 'PATCH');
    await dialog.getByRole('button', { name: t('form.save') }).click();
    expect((await saved).status()).toBe(200);
    await expect(dialog).toBeHidden();
    await expect(row(page, '0.9')).toContainText(NOT_YET);
    await beat();
  });

  await chapter('A project with releases stays Live', async () => {
    await openPhase(page, 'live');
    await choosePhase(page, 'developing');
    const refusal = main(page).getByRole('alert');
    await expect(refusal).toContainText(phaseCopy('refused.reason'));
    await expect(phaseOption(page, 'live')).toHaveAttribute('aria-pressed', 'true');
    expect(await storedPhase()).toBe('live');
    await beat();
    await refusal.getByRole('link', { name: phaseCopy('refused.link') }).click();
    await onReleases(page);
    await expect(rows(page)).toHaveCount(2);
    expect(await versions(page)).toEqual(['0.9', '1.0']);
    await beat();
  });

  await chapter('A member reads the same releases and has no control', async () => {
    await signInAs(seed.memberEmail);
    await railRows(page);
    await openFromRail(page);
    await expect(rows(page)).toHaveCount(2);
    expect(await versions(page)).toEqual(['0.9', '1.0']);
    await expect(row(page, '0.9')).toContainText(NOT_YET);
    await expect(row(page, '1.0')).toContainText('Dark mode');
    await expect(create(page)).toHaveCount(0);
    await expect(rows(page).getByRole('button')).toHaveCount(0);
    await beat();
  });

  await chapter('The administrator deletes both releases', async () => {
    await signInAs(seed.adminEmail);
    await railRows(page);
    await openFromRail(page);
    await expect(rows(page)).toHaveCount(2);
    await deleteRelease(page, '0.9', beat);
    expect(await versions(page)).toEqual(['1.0']);
    await deleteRelease(page, '1.0', beat);
    await expect(main(page).getByText(t('empty.title'))).toBeVisible();
    await beat();
  });

  await chapter('With no release left, the project goes back to Developing', async () => {
    await openPhase(page, 'live');
    await choosePhase(page, 'developing');
    await expect(main(page)).toContainText(phaseCopy('hint.developing'));
    expect(await storedPhase()).toBe('developing');
    await beat();
    expect(await backToProject(page)).not.toContain('Releases');
    await beat();
  });

  await chapter('A release that has gone out cannot be changed', async () => {
    await switchProject(page, SECOND.name);
    await expect(railRow(page)).toBeVisible({ timeout: FIRST_PAINT_MS });
    await openFromRail(page);
    await expect(rows(page)).toHaveCount(2);
    expect(await versions(page)).toEqual(['3.1', '3.0']);
    const [planned, out] = [row(page, '3.1'), row(page, '3.0')];
    await expect(planned.getByRole('button', { name: t('edit') })).toBeVisible();
    await expect(planned.getByRole('button', { name: t('delete.action') })).toBeVisible();
    await expect(planned.getByText(t('released'), { exact: true })).toHaveCount(0);
    await expect(out.getByText(t('released'), { exact: true })).toBeVisible();
    await expect(out.getByRole('button')).toHaveCount(0);
    await beat();
  });
});

// ── Outside the recorded walk ───────────────────────────────────────────────

/** Sign in on the second project, which is Live, and land on its rail. */
async function onSecondProject(page: Page, email: string) {
  await signIn(page, email, seed.password);
  await switchProject(page, SECOND.name);
  await expect(railRow(page)).toBeVisible({ timeout: FIRST_PAINT_MS });
}
const SECOND_ADDRESS = `/api/projects/${SECOND.key}/releases`;

test('a list that cannot be read says so, and Try again brings it', async ({ page }) => {
  await onSecondProject(page, seed.adminEmail);
  const failing = (url: URL) => url.pathname === SECOND_ADDRESS;
  await page.route(failing, (route) => route.fulfill({ status: 500, json: { error: 'down' } }));
  await openFromRail(page);
  const failure = main(page).getByTestId('releases-load-error');
  await expect(failure).toContainText(t('readError.title'));
  await expect(rows(page)).toHaveCount(0);
  await expect(main(page).getByText(t('empty.title'))).toHaveCount(0);

  await page.unroute(failing);
  await failure.getByRole('button', { name: t('readError.retry') }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(failure).toHaveCount(0);
  expect(await versions(page)).toEqual(['3.1', '3.0']);
});

test('a member’s writes sent past the missing controls are refused', async ({ page }) => {
  await onSecondProject(page, seed.memberEmail);
  await openFromRail(page);
  await expect(rows(page)).toHaveCount(2);
  const read = async () => {
    const answer = await page.request.get(SECOND_ADDRESS);
    expect(answer.status()).toBe(200);
    return ((await answer.json()) as { releases: ProjectReleaseDto[] }).releases;
  };
  const before = await read();
  const planned = `${SECOND_ADDRESS}/${before.find((one) => one.stage === 'planned')!.id}`;
  const data = { version: '9.9', releaseDate: '2027-10-01' };
  const headers = { origin: new URL(page.url()).origin };
  for (const [name, sent] of [
    ['create', page.request.post(SECOND_ADDRESS, { data, headers })],
    ['edit', page.request.patch(planned, { data, headers })],
    ['delete', page.request.delete(planned, { headers })],
  ] as const) {
    expect((await sent).status(), `the member's ${name}`).toBe(403);
  }
  expect(await read()).toEqual(before);
  await page.reload();
  await expect(rows(page)).toHaveCount(2);
  expect(await versions(page)).toEqual(['3.1', '3.0']);
});
