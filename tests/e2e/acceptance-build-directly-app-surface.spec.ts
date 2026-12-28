// Acceptance E2E — a built app has its own surface in a build-directly project's settings
// (Story MOTIR-13134 · Subtask MOTIR-13456).
//
// THE RECORDED WALK (the one test that declares the story), as a workspace member who can
// browse the project: the settings rail's App row beside Project type; the surface it
// opens, with the app's name, its credit cost and its expiry; the same surface from the
// command palette; the credit meter near its limit and at it; the loading state and the
// read error with a retry that reloads nothing; an app with no expiry and one still being
// set up; the addresses that are not found; a regular project, which has no such room; the
// built app's own page, still the running app alone; and the surface again in Chinese.
//
// THE OTHER TESTS: an app whose organisation holds a plan (credits spent, no cap), and a
// workspace member who can enter none of the projects.
//
// HOW IT IS STEERED. The rows are the integration gate's own scenarios
// (`tests/helpers/projectAppSurfaceFixture.ts`). The one read that leaves the server, the
// gateway's record of the app key's debit, is answered by the lane's app-key seam, which
// this spec sets, holds and refuses per key. The organisation's plan is the lane's billing
// fixture. Every figure is computed from the budget the key holds.
//
// NOT WALKED, AND WHOSE IT IS: the narrow layout (the lane records at one fixed frame; the
// components' own tests hold it); the who-can-open controls of the Access place and the
// expired app's surface (later stories); a deployed app and a live gateway (the epic's
// closing live verification).
//
// Every expected string is read from the catalogues at run time, and the page is never
// resized.
import type { Page } from '@playwright/test';
import { test, expect } from './_helpers/acceptance-video';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import { switchProject } from './_helpers/project-access-flows';
import { setReaderLanguage } from './_helpers/reader-language';
import { assertNoRawKeys, msg } from './_helpers/i18n-walk';
import {
  freeOrgState,
  paidOrgState,
  resetBillingFixture,
  setOrgBillingState,
} from './_helpers/billing';
import {
  clearAppKeyUsageRefusal,
  holdAppKeyUsage,
  readAppKeysJournal,
  refuseAppKeyUsage,
  releaseAppKeyUsage,
  resetAppKeyUsage,
  resetAppKeysJournal,
  setAppKeyUsage,
} from './_helpers/app-keys-seam';
import { AppDocument, APP_DOCUMENT_HEADING } from './_helpers/build-page-seed';
import { holdScheduledJob } from './_helpers/scheduled-job-hold';
import {
  SURFACE_PASSWORD,
  SURFACE_SCENARIOS,
  countSurfaceRows,
  seedProjectAppSurfaceScenario,
  type SeededSurface,
  type SurfaceScenario,
} from '../helpers/projectAppSurfaceFixture';
import { setWorkspaceRoleFor } from '../helpers/workspaceRoleFixtures';
import { creditsFromAppQuota } from '@/lib/appSurface/appCredits';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { BUILD_DIRECTLY_LIMITS } from '@/lib/hosting/buildDirectlyLimits';
import {
  DIRECT_BUILD_BUDGET_SWEEP_CRON,
  directBuildBudgetSweep,
} from '@/lib/jobs/definitions/directBuildBudgetSweep';
import {
  DIRECT_RUN_CREDIT_SWEEP_CRON,
  directRunCreditSweep,
} from '@/lib/jobs/definitions/directRunCreditSweep';
import {
  DIRECT_BUILD_EXPIRY_SWEEP_CRON,
  directBuildExpirySweep,
} from '@/lib/jobs/definitions/directBuildExpirySweep';
import { NO_PROJECT_PATH } from '@/lib/navigation/landing';
import { PROJECT_APP_NEAR_BUDGET_FRACTION } from '@/lib/services/projectAppSurfaceService';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectAppSurfaceHref } from '@/lib/settings/projectAppSurfaceHref';
import { PROJECT_SETTINGS_NAV, PROJECT_SETTINGS_ROOT } from '@/lib/settings/projectSettingsNav';

type Locale = 'en' | 'zh';

/** The budget the seam's key holds: what the gateway stops the app at. */
const KEY_BUDGET = BUILD_DIRECTLY_LIMITS.free.perAppCreditBudget;
const NEAR_BUDGET = KEY_BUDGET * PROJECT_APP_NEAR_BUDGET_FRACTION;
const SOME_SPEND = KEY_BUDGET / 5;
const NEAR_PERCENT = String(Math.round(PROJECT_APP_NEAR_BUDGET_FRACTION * 100));
const PROJECT_TYPE_HREF = PROJECT_SETTINGS_NAV.find((e) => e.id === 'project-type')!.href;
/** A room a member can stand in inside a regular project, so its rail is drawn with rows. */
const TRANSLATION_HREF = PROJECT_SETTINGS_NAV.find((e) => e.id === 'translation')!.href;
const REGULAR_NAME = 'Acme Shop';
/** Words no screen here may show: where the code lives, and what a direct build is not. */
const FORBIDDEN = /repositor|prototype|仓库|代码库|原型/i;
/** The two places this surface no longer has, and any question about a kind of app. */
const WITHDRAWN = /structure|switch to plan|结构面板|切换到计划|use[\s-]?case|用例|使用场景/i;
/** A gateway key value, as the gateway mints one. */
const KEY_VALUE = /\bsk-[0-9a-f]{32,}/i;

const s = (locale: Locale, key: string, args?: Record<string, string>) =>
  msg(locale, `settings.${key}`, args);
const surfaceCopy = (locale: Locale, key: string, args?: Record<string, string>) =>
  s(locale, `appSurface.${key}`, args);
const number = (locale: Locale, value: number) => new Intl.NumberFormat(locale).format(value);
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The credit line for a spend against the key's budget, as the catalogue words it. */
function creditValue(locale: Locale, usedQuota: number): string {
  return surfaceCopy(locale, 'credit.value', {
    spent: number(locale, creditsFromAppQuota(usedQuota)),
    cap: number(locale, creditsFromAppQuota(KEY_BUDGET)),
    percent: String(Math.round((usedQuota / KEY_BUDGET) * 100)),
  });
}

const main = (page: Page) => page.getByRole('main');
const surface = (page: Page, locale: Locale = 'en') =>
  page.getByRole('region', { name: surfaceCopy(locale, 'regionName'), exact: true });
const settingsRail = (page: Page, locale: Locale = 'en') =>
  page.getByRole('navigation', { name: s(locale, 'nav.eyebrow') });
const appRow = (page: Page, locale: Locale = 'en') =>
  settingsRail(page, locale).getByRole('link', { name: s(locale, 'nav.app'), exact: true });
/** The rail's rows that open a project settings room, in the order they are drawn. */
const roomRows = (page: Page, locale: Locale = 'en') =>
  settingsRail(page, locale).locator(`a[href^="${PROJECT_SETTINGS_ROOT}"]`);
const credit = (page: Page) => main(page).getByTestId('app-surface-credit');
const expiry = (page: Page) => main(page).getByTestId('app-surface-expiry');
const notFound = (page: Page) => main(page).getByTestId('app-surface-not-found');

/** What the gateway has recorded for the app's key. */
function debit(seeded: SeededSurface, usedQuota: number): void {
  setAppKeyUsage(seeded.gatewayKeyRef, { usedQuota, remainingQuota: KEY_BUDGET - usedQuota });
}

interface Workspace {
  apps: Record<string, SeededSurface>;
  workspaceId: string;
  organizationId: string;
  regularId: string;
  memberEmail: string;
}

/**
 * One workspace holding a build-directly project per scenario and one regular project, and a
 * person on the built-in member role who is in every one of them and lands in the regular one.
 */
async function seedWorkspace(scenarios: SurfaceScenario[], slug: string): Promise<Workspace> {
  const [first, ...rest] = scenarios;
  const apps: Record<string, SeededSurface> = {};
  const lead = await seedProjectAppSurfaceScenario(first!, { slug });
  apps[first!.key] = lead;
  const { workspaceId, builderId } = lead;
  // The free tracker plan holds three projects; the walk needs one per scenario and a regular one.
  await adminDb.organization.updateMany({
    data: { scaledTrackerSubscription: { status: 'active', seats: 5 } },
  });
  for (const scenario of rest) {
    apps[scenario.key] = await seedProjectAppSurfaceScenario(scenario, {
      slug,
      home: { workspaceId, builderId },
    });
  }
  const regular = await projectsService.createProject({
    workspaceId,
    actorUserId: builderId,
    name: REGULAR_NAME,
    identifier: 'ACME',
  });
  const memberEmail = `app-surface-member-${slug}@example.com`;
  const member = await usersService.createUser({
    email: memberEmail,
    password: SURFACE_PASSWORD,
    name: 'Mia Member',
  });
  await workspacesService.addMember({ userId: member.id, workspaceId });
  await setWorkspaceRoleFor(member.id, workspaceId, 'member');
  for (const projectId of [regular.id, ...Object.values(apps).map((a) => a.projectId)]) {
    await adminDb.projectMembership.create({ data: { userId: member.id, projectId, workspaceId } });
  }
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId: member.id, workspaceId } },
    data: { activeProjectId: regular.id },
  });
  for (const app of Object.values(apps)) debit(app, 0);
  return {
    apps,
    workspaceId,
    organizationId: lead.organizationId!,
    regularId: regular.id,
    memberEmail,
  };
}

/** Open the surface at its helper-resolved address and wait for its heading. */
async function openSurface(page: Page, app: SeededSurface): Promise<void> {
  await page.goto(projectAppSurfaceHref(app.buildId));
  await expect(
    surface(page).getByRole('heading', { level: 1, name: app.scenario.appName }),
  ).toBeVisible();
}

/** The credit block for a spend on the free allowance: label, figures, meter, source line. */
async function expectCredit(page: Page, locale: Locale, usedQuota: number, band: string) {
  const block = credit(page);
  const label = surfaceCopy(locale, 'credit.label');
  const value = creditValue(locale, usedQuota);
  await expect(block.getByText(label, { exact: true })).toBeVisible();
  await expect(block.getByText(value, { exact: true })).toBeVisible();
  await expect(block.getByText(surfaceCopy(locale, 'credit.source.free'))).toBeVisible();
  const meter = block.getByRole('progressbar', { name: `${label} ${value}` });
  await expect(meter).toHaveAttribute('aria-valuemin', '0');
  await expect(meter).toHaveAttribute('aria-valuemax', String(creditsFromAppQuota(KEY_BUDGET)));
  await expect(meter).toHaveAttribute('aria-valuenow', String(creditsFromAppQuota(usedQuota)));
  await expect(meter).toHaveAttribute('data-band', band);
}

/** The one place under the header: a labelled region holding who can open the app. */
async function expectAccessPlace(page: Page, locale: Locale = 'en') {
  const places = surface(page, locale).getByRole('region');
  await expect(places).toHaveCount(1);
  const place = page.getByRole('region', {
    name: surfaceCopy(locale, 'accessPlace'),
    exact: true,
  });
  const name = surfaceCopy(locale, 'access.heading');
  await expect(place.getByRole('heading', { level: 2, name, exact: true })).toBeVisible();
  await expect(place.getByRole('radiogroup', { name, exact: true })).toBeVisible();
  await expect(place).not.toHaveAttribute('tabindex', /.*/);
}

/** Every word in the main area is a catalogue's, and none is a word this surface must not say. */
async function expectItsWords(page: Page, locale: Locale, where: string) {
  await assertNoRawKeys(page, where);
  const text = await main(page).innerText();
  expect(text, where).not.toMatch(FORBIDDEN);
  expect(text, where).not.toMatch(WITHDRAWN);
  expect(await page.content(), where).not.toMatch(KEY_VALUE);
  for (const use of ['internal_tool', 'mvp', 'planned_product']) {
    const label = msg(locale, `repositorySet.seed.use.${use}`);
    expect(text, `${where}: ${use}`).not.toMatch(
      new RegExp(`(^|\\W)${escaped(label)}(\\W|$)`, 'i'),
    );
  }
}

async function openPalette(page: Page) {
  const isMac = await page.evaluate(() => /mac|iphone|ipad|ipod/i.test(navigator.platform));
  await page.keyboard.press(`${isMac ? 'Meta' : 'Control'}+k`);
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toBeVisible();
  return palette;
}

test.describe.configure({ timeout: 480_000 });

test.beforeEach(async () => {
  await resetDatabase();
  resetBillingFixture();
  resetAppKeyUsage();
  resetAppKeysJournal();
  // None of these sweeps has anything to do here; held off, none writes to the app-keys journal
  // inside the walk's count of it.
  await holdScheduledJob(directBuildExpirySweep.id, DIRECT_BUILD_EXPIRY_SWEEP_CRON);
  await holdScheduledJob(directBuildBudgetSweep.id, DIRECT_BUILD_BUDGET_SWEEP_CRON);
  // The run-credit sweep (MOTIR-13657) journals a debit read for every run it finds open.
  await holdScheduledJob(directRunCreditSweep.id, DIRECT_RUN_CREDIT_SWEEP_CRON);
});

test.afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

test('a built app has its own surface in its project’s settings', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-13134');
  const { withExpiry, withoutExpiry, starting } = SURFACE_SCENARIOS;
  const ws = await seedWorkspace([withExpiry, withoutExpiry, starting], `${Date.now()}`);
  const app = ws.apps[withExpiry.key]!;
  const noExpiry = ws.apps[withoutExpiry.key]!;
  const settingUp = ws.apps[starting.key]!;
  setOrgBillingState(ws.organizationId, freeOrgState(100_000));
  debit(app, SOME_SPEND);
  const href = projectAppSurfaceHref(app.buildId);
  const rowsBefore = await countSurfaceRows();

  await chapter('Settings offers App beside Project type', async () => {
    await signIn(page, ws.memberEmail, SURFACE_PASSWORD);
    await switchProject(page, app.projectName);
    await page.goto(PROJECT_TYPE_HREF);
    await expect(roomRows(page)).toHaveText([s('en', 'nav.projectType'), s('en', 'nav.app')]);
    await expect(appRow(page)).toHaveAttribute('href', href);
    await beat();
  });

  await chapter('App opens the app’s own surface', async () => {
    await appRow(page).click();
    await page.waitForURL((url) => url.pathname === href);
    await expect(
      surface(page).getByRole('heading', { level: 1, name: withExpiry.appName }),
    ).toBeVisible();
    await expect(main(page).getByTestId('app-surface-header')).toBeVisible();
    await expect(appRow(page)).toHaveAttribute('aria-current', 'page');
    await expectCredit(page, 'en', SOME_SPEND, 'normal');
    await expect(
      credit(page).getByText(surfaceCopy('en', 'meter.near'), { exact: true }),
    ).toHaveCount(0);
    await expectItsWords(page, 'en', 'the surface');
    await beat();
  });

  await chapter('The expiry says when, what happens, and how to keep the app', async () => {
    const [before, after] = surfaceCopy('en', 'expiry.label').split('{time}');
    await expect(expiry(page)).toContainText(
      new RegExp(`${escaped(before!)}\\D*6\\D+4\\D*${escaped(after ?? '')}`),
    );
    await expect(expiry(page).getByText(surfaceCopy('en', 'expiry.end'))).toBeVisible();
    await expect(
      expiry(page).getByRole('link', { name: surfaceCopy('en', 'expiry.keep'), exact: true }),
    ).toBeVisible();
    await expect(expiry(page).locator('[role="timer"]')).toHaveCount(0);
    await beat();
  });

  await chapter('One empty Access place stands under the header', async () => {
    await expectAccessPlace(page);
    await beat();
  });

  await chapter('The command palette opens the same surface', async () => {
    await page.goto(PROJECT_TYPE_HREF);
    await expect(appRow(page)).toBeVisible();
    const palette = await openPalette(page);
    await page.keyboard.type(s('en', 'nav.app'));
    await beat();
    await palette.getByRole('option', { name: s('en', 'nav.app'), exact: true }).click();
    await page.waitForURL((url) => url.pathname === href);
    await expect(
      surface(page).getByRole('heading', { level: 1, name: withExpiry.appName }),
    ).toBeVisible();
  });

  await chapter('Near the limit, the meter warns', async () => {
    debit(app, NEAR_BUDGET);
    await openSurface(page, app);
    await expectCredit(page, 'en', NEAR_BUDGET, 'near_limit');
    await expect(
      credit(page).getByText(surfaceCopy('en', 'meter.near'), { exact: true }),
    ).toBeVisible();
    await expect(
      credit(page).getByText(surfaceCopy('en', 'meter.nearLine', { percent: NEAR_PERCENT })),
    ).toBeVisible();
    await beat();
  });

  await chapter('At the limit, it says the budget is used up', async () => {
    debit(app, KEY_BUDGET);
    await openSurface(page, app);
    await expectCredit(page, 'en', KEY_BUDGET, 'reached');
    await expect(
      credit(page).getByText(surfaceCopy('en', 'meter.out'), { exact: true }),
    ).toBeVisible();
    await expect(credit(page).getByText(surfaceCopy('en', 'meter.outLineFree'))).toBeVisible();
    await expectItsWords(page, 'en', 'the surface at its limit');
    await beat();
  });

  await chapter('While the figures load, the surface says so', async () => {
    debit(app, SOME_SPEND);
    holdAppKeyUsage(app.gatewayKeyRef);
    await page.goto(href, { waitUntil: 'commit' });
    await expect(surface(page).getByRole('status')).toHaveText(surfaceCopy('en', 'loading'));
    await expect(main(page).getByTestId('app-surface-loading')).toHaveAttribute(
      'aria-busy',
      'true',
    );
    await expect(main(page).getByTestId('app-surface')).toHaveCount(0);
    await expect(notFound(page)).toHaveCount(0);
    await beat();
    releaseAppKeyUsage(app.gatewayKeyRef);
    await expectCredit(page, 'en', SOME_SPEND, 'normal');
    await expect(main(page).getByTestId('app-surface-loading')).toHaveCount(0);
  });

  await chapter('A failed read says so, and Try again brings the surface back', async () => {
    refuseAppKeyUsage(app.gatewayKeyRef);
    await page.goto(href);
    const alert = surface(page).getByRole('alert');
    await expect(alert).toContainText(surfaceCopy('en', 'readError.title'));
    await expect(alert).toContainText(surfaceCopy('en', 'readError.body'));
    await expect(
      surface(page).getByRole('heading', { level: 1, name: withExpiry.appName }),
    ).toBeVisible();
    await expect(notFound(page)).toHaveCount(0);
    await expect(credit(page)).toHaveCount(0);
    await beat();
    // A mark on the document: it is still there afterwards, so the page was not reloaded.
    await page.evaluate(() => document.documentElement.setAttribute('data-walk-mark', 'kept'));
    clearAppKeyUsageRefusal(app.gatewayKeyRef);
    await surface(page)
      .getByRole('button', { name: surfaceCopy('en', 'readError.retry'), exact: true })
      .click();
    await expectCredit(page, 'en', SOME_SPEND, 'normal');
    await expect(surface(page).getByRole('alert')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-walk-mark', 'kept');
  });

  await chapter(
    'Opening it wrote nothing, and the app’s own page is still the app alone',
    async () => {
      expect(await countSurfaceRows()).toEqual(rowsBefore);
      const asked = readAppKeysJournal();
      expect(asked.length).toBeGreaterThan(0);
      for (const entry of asked) {
        expect(entry.method).toBe('GET');
        expect(entry.path).toBe(`/api/motir/app-keys/${app.gatewayKeyRef}/usage`);
      }
      const running = await AppDocument.at(page.context(), app.productionAddress);
      await page.goto(builtAppPageHref(app.buildId));
      const frame = main(page)
        .getByRole('region', { name: msg('en', 'apps.appPage.frameRegionName') })
        .getByTitle(app.productionAddress);
      await expect(frame).toHaveAttribute('src', running.url.replace(/\/$/, ''));
      await expect(
        frame.contentFrame().getByRole('heading', { name: APP_DOCUMENT_HEADING }),
      ).toBeVisible();
      await expect(credit(page)).toHaveCount(0);
      await expect(expiry(page)).toHaveCount(0);
      await expect(
        page.getByRole('region', { name: surfaceCopy('en', 'accessPlace'), exact: true }),
      ).toHaveCount(0);
      await expect(main(page).locator(`a[href="${href}"]`)).toHaveCount(0);
      expect(await countSurfaceRows()).toEqual(rowsBefore);
      await beat();
    },
  );

  await chapter('An app with no expiry shows none', async () => {
    await switchProject(page, noExpiry.projectName);
    await openSurface(page, noExpiry);
    await expectCredit(page, 'en', 0, 'normal');
    await expect(expiry(page)).toHaveCount(0);
    await expect(
      main(page).getByRole('link', { name: surfaceCopy('en', 'expiry.keep'), exact: true }),
    ).toHaveCount(0);
    await expectAccessPlace(page);
    await beat();
  });

  await chapter('An app still being set up says so, with its credit and Access place', async () => {
    await switchProject(page, settingUp.projectName);
    await openSurface(page, settingUp);
    await expect(main(page).getByTestId('app-surface-starting')).toHaveText(
      surfaceCopy('en', 'starting'),
    );
    await expectCredit(page, 'en', 0, 'normal');
    await expectAccessPlace(page);
    await beat();
  });

  await chapter('Another project’s app, and no app at all, are not found', async () => {
    for (const address of [href, projectAppSurfaceHref('no-such-app')]) {
      await page.goto(address);
      await expect(
        notFound(page).getByText(surfaceCopy('en', 'notFound.title'), { exact: true }),
      ).toBeVisible();
      await expect(notFound(page).getByText(surfaceCopy('en', 'notFound.body'))).toBeVisible();
      await expect(
        notFound(page).getByRole('link', { name: surfaceCopy('en', 'notFound.back') }),
      ).toHaveAttribute('href', PROJECT_TYPE_HREF);
      await expect(main(page).getByTestId('app-surface')).toHaveCount(0);
      await expect(credit(page)).toHaveCount(0);
      await expectItsWords(page, 'en', `not found at ${address}`);
      await beat();
    }
  });

  await chapter('A regular project has no App room', async () => {
    await switchProject(page, REGULAR_NAME);
    await page.goto(href);
    await expect(
      notFound(page).getByText(surfaceCopy('en', 'notFound.title'), { exact: true }),
    ).toBeVisible();
    await expect(main(page).getByTestId('app-surface')).toHaveCount(0);
    await beat();
    // Its settings rail, drawn with the rooms a regular project has, holds no App row.
    await page.goto(TRANSLATION_HREF);
    await expect(
      settingsRail(page).getByRole('link', { name: s('en', 'nav.translation'), exact: true }),
    ).toBeVisible();
    await expect(appRow(page)).toHaveCount(0);
    await beat();
    const palette = await openPalette(page);
    await page.keyboard.type(s('en', 'nav.app'));
    await expect(
      palette.getByRole('option', { name: s('en', 'nav.app'), exact: true }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();
  });

  await chapter('The same surface in Chinese', async () => {
    await switchProject(page, app.projectName);
    await setReaderLanguage(page, ws.memberEmail, 'zh');
    debit(app, NEAR_BUDGET);
    await page.goto(href);
    await expect(
      surface(page, 'zh').getByRole('heading', { level: 1, name: withExpiry.appName }),
    ).toBeVisible();
    await expect(appRow(page, 'zh')).toHaveAttribute('href', href);
    await expectCredit(page, 'zh', NEAR_BUDGET, 'near_limit');
    await expect(
      credit(page).getByText(surfaceCopy('zh', 'meter.near'), { exact: true }),
    ).toBeVisible();
    await expect(expiry(page).getByText(surfaceCopy('zh', 'expiry.end'))).toBeVisible();
    await expect(
      expiry(page).getByRole('link', { name: surfaceCopy('zh', 'expiry.keep'), exact: true }),
    ).toBeVisible();
    await expectAccessPlace(page, 'zh');
    await expectItsWords(page, 'zh', 'the surface in Chinese');
    await beat();

    holdAppKeyUsage(app.gatewayKeyRef);
    await page.goto(href, { waitUntil: 'commit' });
    await expect(surface(page, 'zh').getByRole('status')).toHaveText(surfaceCopy('zh', 'loading'));
    await assertNoRawKeys(page, 'the loading state in Chinese');
    releaseAppKeyUsage(app.gatewayKeyRef);
    await expectCredit(page, 'zh', NEAR_BUDGET, 'near_limit');

    refuseAppKeyUsage(app.gatewayKeyRef);
    await page.goto(href);
    const alert = surface(page, 'zh').getByRole('alert');
    await expect(alert).toContainText(surfaceCopy('zh', 'readError.title'));
    await expect(alert).toContainText(surfaceCopy('zh', 'readError.body'));
    await expect(
      surface(page, 'zh').getByRole('button', {
        name: surfaceCopy('zh', 'readError.retry'),
        exact: true,
      }),
    ).toBeVisible();
    await expectItsWords(page, 'zh', 'the read error in Chinese');
    await beat();
  });
});

test('an app whose organisation holds a plan shows its credits with no cap', async ({ page }) => {
  const { organisationPlan } = SURFACE_SCENARIOS;
  const ws = await seedWorkspace([organisationPlan], `plan-${Date.now()}`);
  const app = ws.apps[organisationPlan.key]!;
  setOrgBillingState(ws.organizationId, paidOrgState({ balance: 100_000 }));
  debit(app, SOME_SPEND);

  await signIn(page, ws.memberEmail, SURFACE_PASSWORD);
  await switchProject(page, app.projectName);
  await openSurface(page, app);

  const spent = number('en', creditsFromAppQuota(SOME_SPEND));
  await expect(credit(page).getByText(surfaceCopy('en', 'credit.label'))).toBeVisible();
  await expect(
    credit(page).getByText(surfaceCopy('en', 'credit.spentOnly', { spent }), { exact: true }),
  ).toBeVisible();
  await expect(
    credit(page).getByText(surfaceCopy('en', 'credit.source.organisation')),
  ).toBeVisible();
  await expect(credit(page).getByRole('progressbar')).toHaveCount(0);
  await expect(credit(page).getByText(surfaceCopy('en', 'credit.source.free'))).toHaveCount(0);
  for (const band of ['meter.near', 'meter.out']) {
    await expect(credit(page).getByText(surfaceCopy('en', band))).toHaveCount(0);
  }
  expect(await credit(page).innerText()).not.toContain('%');
  await expect(expiry(page)).toHaveCount(0);
  await expectAccessPlace(page);
  await expectItsWords(page, 'en', 'the surface on a plan');
});

test('a member who can enter none of the projects is offered no App room', async ({ page }) => {
  const { withExpiry } = SURFACE_SCENARIOS;
  const ws = await seedWorkspace([withExpiry], `outsider-${Date.now()}`);
  const app = ws.apps[withExpiry.key]!;
  setOrgBillingState(ws.organizationId, freeOrgState(100_000));
  // Every project closed to its members, and this person a member of none of them.
  await adminDb.project.updateMany({
    where: { workspaceId: ws.workspaceId },
    data: { accessMode: 'members' },
  });
  const email = `app-surface-outsider-${Date.now()}@example.com`;
  const outsider = await usersService.createUser({
    email,
    password: SURFACE_PASSWORD,
    name: 'Otto Outsider',
  });
  await workspacesService.addMember({ userId: outsider.id, workspaceId: ws.workspaceId });
  await setWorkspaceRoleFor(outsider.id, ws.workspaceId, 'member');

  await signIn(page, email, SURFACE_PASSWORD, { landing: 'no-project' });
  await expect(page.getByRole('link', { name: s('en', 'nav.app'), exact: true })).toHaveCount(0);
  await expect(page.locator(`a[href^="${PROJECT_SETTINGS_ROOT}/app"]`)).toHaveCount(0);

  await page.goto(projectAppSurfaceHref(app.buildId));
  await page.waitForURL((url) => url.pathname === NO_PROJECT_PATH);
  await expect(main(page).getByTestId('app-surface')).toHaveCount(0);
  await expect(main(page).getByTestId('app-surface-header')).toHaveCount(0);
  await expect(credit(page)).toHaveCount(0);
  expect(readAppKeysJournal()).toEqual([]);
});
