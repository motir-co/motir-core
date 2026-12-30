// Acceptance E2E: a project says whether it is Developing or Live (Story MOTIR-7137 ·
// MOTIR-13813; design `design/settings/project-phase.mock.html`). The receipt a person
// watches to accept the story.
//
//   THE RECORDED WALK. An administrator opens Project settings → Phase on a project nobody
//   has touched, so it reads Developing, and the app offers no Releases destination. A
//   member opens the same room and reads the phase with no control. The administrator sets
//   Live, which survives a reload; the member then reads Live, still with no control. The
//   administrator sets Developing again, and that survives a reload too.
//
// ── NOT WALKED ──────────────────────────────────────────────────────────────
// The refused way back to Developing needs a project with a release train, and none can
// exist until the release-trains story lands. `tests/components/project-phase-card.test.tsx`
// renders it and `tests/settings/project-phase-settings.test.ts` decides it.
//
// ── THE WAITS ───────────────────────────────────────────────────────────────
// Every write waits on its own server action's response, then on the committed row. Every
// absence is asserted after a presence that proves the page got there. `beat()` and the
// chapter hold are pacing, taken after the assertion that proved the step.
//
// Runs under playwright.acceptance.config.ts, whose lane publishes the receipt on a green
// run.
import type { Page } from '@playwright/test';
import { test, expect, FIRST_PAINT_MS } from './_helpers/acceptance-video';
import { actionWrite } from './_helpers/authoritative-signal';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { assertNoRawKeys, msg } from './_helpers/i18n-walk';
import {
  seedPermissionGatedUi,
  type PermissionGatedSeed,
} from './_helpers/permission-gated-ui-seed';
import { signIn } from './_helpers/shell-session';
import type { ProjectPhase } from '@/lib/dto/projects';
import { PROJECT_SETTINGS_NAV } from '@/lib/settings/projectSettingsNav';

test.describe.configure({ timeout: 300_000 });

const t = (key: string) => msg('en', `settings.phase.${key}`);
/** The room's address, off its registry entry: the one place it is written. */
const PHASE_HREF = PROJECT_SETTINGS_NAV.find((entry) => entry.id === 'phase')!.href;

let seed: PermissionGatedSeed;

test.beforeEach(async () => {
  await resetDatabase();
  seed = await seedPermissionGatedUi(`phase${Date.now().toString(36)}`);
});

test.afterAll(async () => {
  await db.$disconnect();
});

const heading = (page: Page) => page.getByRole('heading', { name: t('title'), level: 1 });
const card = (page: Page) => page.getByRole('main').getByTestId('project-phase-card');
const control = (page: Page) => page.getByRole('group', { name: t('control.label') });
const option = (page: Page, phase: ProjectPhase) =>
  control(page).getByRole('button', { name: t(`value.${phase}`), exact: true });

async function openRoom(page: Page) {
  await page.goto(PHASE_HREF);
  await expect(heading(page)).toBeVisible({ timeout: FIRST_PAINT_MS });
  await expect(card(page)).toBeVisible();
  await expect(page.getByText(t('loadFailed'), { exact: true })).toHaveCount(0);
  await assertNoRawKeys(page, PHASE_HREF);
}

/** The administrator's rendering: both options, `phase` chosen, and what it means. */
async function expectChosen(page: Page, phase: ProjectPhase) {
  const other = phase === 'live' ? 'developing' : 'live';
  await expect(option(page, phase)).toHaveAttribute('aria-pressed', 'true');
  await expect(option(page, other)).toHaveAttribute('aria-pressed', 'false');
  await expect(card(page)).toContainText(t(`hint.${phase}`));
}

/** The member's rendering: the phase as a value, and nothing that could change it. */
async function expectReadOnly(page: Page, phase: ProjectPhase) {
  await expect(card(page).getByText(t(`value.${phase}`), { exact: true })).toBeVisible();
  await expect(card(page)).toContainText(t(`readOnlyValue.${phase}`));
  await expect(card(page).getByText(t('readOnly'), { exact: true })).toBeVisible();
  await expect(card(page)).toContainText(t('readOnlyNote'));
  await expect(control(page)).toHaveCount(0);
  await expect(card(page).getByRole('button')).toHaveCount(0);
}

const storedPhase = async () =>
  (await adminDb.project.findUniqueOrThrow({ where: { id: seed.projectId } })).phase;

/** Choose `phase`, then prove it was stored: the response, the row, and a reload. */
async function setPhase(page: Page, phase: ProjectPhase) {
  const written = actionWrite(page, PHASE_HREF, phase);
  await option(page, phase).click();
  expect((await written).status(), `the write of ${phase}`).toBe(200);
  await expect(option(page, phase)).toBeEnabled();
  await expectChosen(page, phase);
  await expect(page.getByText(t('changeFailed'), { exact: true })).toHaveCount(0);
  expect(await storedPhase()).toBe(phase);

  await page.reload();
  await expect(heading(page)).toBeVisible({ timeout: FIRST_PAINT_MS });
  await expectChosen(page, phase);
}

/** Neither the project's navigation nor the command palette offers a Releases page. */
async function expectNoReleases(page: Page) {
  await page.goto('/dashboard');
  const rail = page.getByRole('navigation', { name: 'Primary' });
  await expect(rail.getByRole('link', { name: 'Work Items' })).toBeVisible({
    timeout: FIRST_PAINT_MS,
  });
  await expect(rail.getByRole('link', { name: /releases/i })).toHaveCount(0);

  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette.getByRole('option', { name: 'Go to Work Items' })).toBeVisible();
  await expect(palette.getByRole('option', { name: /releases/i })).toHaveCount(0);
}

test('An administrator says whether the project is Developing or Live, and a member can only read it', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-7137');
  // One page for both people, signed in by turns, so the recording shows what each sees.
  const signInAs = (email: string) => signIn(page, email, seed.password);

  await chapter('A project nobody has touched is Developing', async () => {
    await signInAs(seed.adminEmail);
    await openRoom(page);
    await expectChosen(page, 'developing');
    expect(await storedPhase()).toBe('developing');
    await beat();
  });

  await chapter('A Developing project offers no Releases page', async () => {
    await expectNoReleases(page);
    await beat();
    await signInAs(seed.memberEmail);
    await expectNoReleases(page);
  });

  await chapter('A member reads the phase and cannot change it', async () => {
    await openRoom(page);
    await expectReadOnly(page, 'developing');
    await beat();
  });

  await chapter('The administrator sets Live, and it is still Live after a reload', async () => {
    await signInAs(seed.adminEmail);
    await openRoom(page);
    await setPhase(page, 'live');
    await beat();
  });

  await chapter('The member now reads Live, still with no control', async () => {
    await signInAs(seed.memberEmail);
    await openRoom(page);
    await expectReadOnly(page, 'live');
    await beat();
  });

  await chapter('The administrator sets Developing again, and a reload keeps it', async () => {
    await signInAs(seed.adminEmail);
    await openRoom(page);
    await setPhase(page, 'developing');
    await beat();
  });
});
