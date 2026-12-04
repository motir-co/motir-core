// E2E: the AI planning page's save bar stays on the window's foot (MOTIR-12518,
// design-notes AMENDMENT 2026-12 / MOTIR-12517).
//
// The save bar is `position: sticky` against AppLayout's `<main>`, the only
// scroller on a signed-in surface. That declaration says nothing about whether
// it PINS: any ancestor between `<main>` and the bar that clips (`overflow` not
// `visible`) kills the pinning silently, and the bar keeps `position: sticky` in
// its computed style. happy-dom does not lay out, so the component suite can only
// assert what would break it; this spec measures it, in a real browser, by
// SCROLLING — which is what the design asks for:
//
//   * with the page scrolled to the TOP, beside the FIRST card, the bar is on
//     screen, at the window's foot, while the last cards are still
//     below the fold (so the bar is pinned, not merely resting at the end);
//   * scrolled to the BOTTOM, the bar's bottom edge is at the SAME height, and
//     it sits exactly `--shell-bottom-clearance` above the window's foot — the
//     offset that keeps it clear of the Plan-with-AI orb's band.
//
// It needs no AI connection. The bar renders for a project admin whether or not
// Motir AI is configured, and it is present in every state (clean, dirty,
// invalid, saving) with the same box, so its geometry does not depend on the
// state; the states themselves are asserted in
// `tests/components/ai-planning-settings-editor.test.tsx`. This lane runs with
// Motir AI OFF, where every control is disabled, so the CLEAN bar is measured.

import { expect, test, type Locator, type Page } from '@playwright/test';
import { resetDatabase, db } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import { expectSettledVisible } from './_helpers/settle';
import { aiPlanningPanel } from './_helpers/ai-planning-settings';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectsService } from '@/lib/services/projectsService';
import enMessages from '@/messages/en.json';

const PWD = 'correct-horse-battery-staple-12518';
const OWNER = 'save-bar-owner@example.com';
const footer = enMessages.settings.aiPlanning.footer;

async function seedOwnerWithProject(): Promise<void> {
  const owner = await usersService.createUser({ email: OWNER, password: PWD, name: 'Sam Owner' });
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Save Bar Workspace',
    ownerUserId: owner.id,
  });
  const project = await projectsService.createProject({
    workspaceId: workspace.id,
    actorUserId: owner.id,
    name: 'Save Bar Project',
    identifier: 'SAVE',
  });
  await db.workspaceMembership.update({
    where: { userId_workspaceId: { userId: owner.id, workspaceId: workspace.id } },
    data: { activeProjectId: project.id },
  });
}

/** The bar's bottom edge, measured against the window, and the shell's offset. */
async function barGeometry(bar: Locator): Promise<{ bottom: number; clearance: number }> {
  return bar.evaluate((el) => {
    const px = getComputedStyle(el).getPropertyValue('bottom');
    return { bottom: el.getBoundingClientRect().bottom, clearance: parseFloat(px) };
  });
}

async function scrollMain(page: Page, to: 'top' | 'bottom'): Promise<void> {
  await page.getByRole('main').evaluate((el, where) => {
    el.scrollTop = where === 'top' ? 0 : el.scrollHeight;
  }, to);
}

test.use({ viewport: { width: 1280, height: 720 } });

test('the save bar is outside every card and stays on the window foot at every scroll position', async ({
  page,
}) => {
  await resetDatabase();
  await seedOwnerWithProject();
  await signIn(page, OWNER, PWD);

  await page.goto('/settings/project/ai-planning');
  await expectSettledVisible(aiPlanningPanel(page));

  const main = page.getByRole('main');
  const bar = main.getByTestId('ai-planning-savebar');
  const hint = main.getByTestId('ai-planning-footer-hint');
  await expect(bar).toBeVisible();
  await expect(hint).toHaveText(footer.scopeHint);

  // Outside every card: no `section` (a SettingsCard) contains it.
  expect(await bar.evaluate((el) => el.closest('section') === null)).toBe(true);

  // The page is longer than the window, or nothing below proves pinning.
  const overflows = await main.evaluate((el) => el.scrollHeight > el.clientHeight + 100);
  expect(overflows, 'the AI planning page must overflow a 720px window').toBe(true);

  // TOP: pinned on the window's foot while the last card is below the fold.
  await scrollMain(page, 'top');
  const autoPlan = main.getByRole('switch', { name: 'Expand the plan automatically' });
  await expect(autoPlan).toBeInViewport();
  await expect(bar).toBeInViewport({ ratio: 1 });
  await expect(main.getByText('Planning mistakes', { exact: true })).not.toBeInViewport();
  const viewportHeight = page.viewportSize()!.height;
  const top = await barGeometry(bar);
  expect(top.clearance).toBeGreaterThan(0);
  expect(Math.abs(top.bottom - (viewportHeight - top.clearance))).toBeLessThanOrEqual(1);

  // BOTTOM: the same height, now below the last card.
  await scrollMain(page, 'bottom');
  await expect(main.getByText('Planning mistakes', { exact: true })).toBeInViewport();
  const bottom = await barGeometry(bar);
  expect(Math.abs(bottom.bottom - top.bottom)).toBeLessThanOrEqual(1);
});
