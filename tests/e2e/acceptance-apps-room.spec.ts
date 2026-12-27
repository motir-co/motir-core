// Acceptance E2E — the Apps settings room (Story MOTIR-13080 · Subtask MOTIR-13364).
//
// THE RECORDED WALK (one chaptered test) is the room as a member of a regular project meets it:
// the Apps entry under Production in the project settings rail and in the ⌘K palette; the list
// with one row per running app; Open app landing on that app's page; Show more extending the
// list and going away on the last page; the loading frame while the list read is held open; the
// read error with Try again recovering in the same document; the No apps yet state and its
// Start from an idea action; and the two rooms beside it, unchanged, as an administrator reads
// them.
//
// Further tests, unchaptered so they publish nothing: a project holding no repository Motir
// hosts, a build-directly project, a person who cannot browse the project, the room's copy in
// English and Chinese, and that reading the room changes nothing.
//
// THE RECEIPT IS CI's: this repository's acceptance lane publishes a green run's walk as the
// story's acceptance video. The spec never resizes the page.
//
// WHAT IS REAL. Everything below the browser. The room renders its first page on the server, so
// the slow and the failed read are staged at the database, never in the browser: a lock on the
// build records holds the read open, and cancelling the waiting statement fails it
// (`whileBuildRecordsLocked`, on the owner connection the reset helper opens). Only the running
// app's own document is a stand-in (`AppDocument`), because no app is reachable from a lane.
//
// DETERMINISM (the coding convention § E2E): every wait is a response or a role read; the
// next-page fetch and the Try again refresh are armed before the click and awaited before rows
// are counted. `chapter()` and `beat()` are pacing only. No `waitForTimeout`.
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './_helpers/acceptance-video';
import { resetDatabase, db } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import { switchProject } from './_helpers/project-access-flows';
import {
  assertNoRawKeys,
  htmlLang,
  msg,
  saveAccountLanguageInSettings,
} from './_helpers/i18n-walk';
import { AppDocument, APP_DOCUMENT_HEADING } from './_helpers/build-page-seed';
import {
  countAppsRoomRows,
  landIn,
  RUNNING_APP_COUNT,
  seedAppsRoom,
  whileBuildRecordsLocked,
  type AppsRoomSeed,
} from './_helpers/apps-room-seed';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { PRODUCTION_ROOM_HREF, REPOSITORIES_ROOM_HREF } from '@/lib/hosting/productionRoom';
import { ONBOARDING_ENTRY_PATH } from '@/lib/navigation/landing';
import { APPS_ROOM_PAGE_SIZE } from '@/lib/services/appsRoomService';
import { PROJECT_SETTINGS_NAV, PROJECT_SETTINGS_ROOT } from '@/lib/settings/projectSettingsNav';

const ROOM = PROJECT_SETTINGS_NAV.find((e) => e.id === 'apps')!.href;
const PROJECT_TYPE_ROOM = PROJECT_SETTINGS_NAV.find((e) => e.id === 'project-type')!.href;
type Lang = 'en' | 'zh';

// The recorded walk is paced for the video; it runs a few minutes.
test.describe.configure({ timeout: 360_000 });

let seed: AppsRoomSeed;

test.afterAll(async () => {
  await db.$disconnect();
});

async function start(options: Parameters<typeof seedAppsRoom>[1] = {}): Promise<void> {
  await resetDatabase();
  seed = await seedAppsRoom(`${Date.now()}`, options);
}

// ── The room ────────────────────────────────────────────────────────────────

const copy = (locale: Lang, key: string, args: Record<string, string> = {}) =>
  msg(locale, `settings.apps.${key}`, args);
const navCopy = (locale: Lang, key: string) => msg(locale, `settings.nav.${key}`);

const main = (page: Page) => page.getByRole('main');
const settingsRail = (page: Page, locale: Lang = 'en') =>
  page.getByRole('navigation', { name: navCopy(locale, 'eyebrow') });
const railEntry = (page: Page, locale: Lang = 'en') =>
  settingsRail(page, locale).getByRole('link', { name: navCopy(locale, 'apps'), exact: true });
const list = (page: Page, locale: Lang = 'en') =>
  main(page).getByRole('list', { name: copy(locale, 'list.label') });
const rows = (page: Page) => main(page).getByTestId('apps-row');
const showMore = (page: Page, locale: Lang = 'en') =>
  main(page).getByRole('button', { name: copy(locale, 'showMore') });
const header = (page: Page, locale: Lang = 'en') =>
  main(page).getByRole('heading', { level: 1, name: copy(locale, 'title'), exact: true });

/** The names the rows show, top to bottom. */
async function shownNames(page: Page, locale: Lang = 'en'): Promise<string[]> {
  const open = copy(locale, 'row.open');
  const texts = await rows(page).allInnerTexts();
  return texts.map((text) => text.replace(open, '').trim());
}

const firstPage = () => seed.busy.running.slice(0, APPS_ROOM_PAGE_SIZE).map((app) => app.name);
const everyApp = () => seed.busy.running.map((app) => app.name);

/** Open the room and wait for the list the server rendered. */
async function openRoom(page: Page, locale: Lang = 'en'): Promise<void> {
  await page.goto(ROOM);
  await expect(header(page, locale)).toBeVisible();
  await expect(list(page, locale)).toBeVisible();
}

/** No part of the room that only a successful read draws is on screen. */
async function expectNoListParts(page: Page): Promise<void> {
  await expect(rows(page)).toHaveCount(0);
  await expect(main(page).getByTestId('apps-list')).toHaveCount(0);
  await expect(main(page).getByTestId('apps-show-more')).toHaveCount(0);
}

/**
 * Open the room while its list read is held open at the database. Asserts the loading state,
 * then lets `whileHeld` act before the lock is released.
 */
async function openRoomHeld(
  page: Page,
  locale: Lang,
  whileHeld: (lock: { cancelWaiting: () => Promise<number> }) => Promise<void> = async () => {},
): Promise<void> {
  await whileBuildRecordsLocked(async (lock) => {
    // `commit`: the response is still streaming, so `load` would wait for the read itself.
    await page.goto(ROOM, { waitUntil: 'commit' });
    await expect(header(page, locale)).toBeVisible();
    const loading = main(page).getByTestId('apps-loading');
    await expect(loading).toHaveAttribute('aria-busy', 'true');
    await expect(loading.getByRole('status')).toHaveText(copy(locale, 'loading.status'));
    await expect(loading.getByTestId('settings-pane-frame')).toBeVisible();
    await expectNoListParts(page);
    await expect(main(page).getByTestId('apps-empty')).toHaveCount(0);
    await expect(main(page).getByTestId('apps-read-error')).toHaveCount(0);
    await whileHeld(lock);
  });
}

/** Open the room with its list read failed at the database, and read the error state. */
async function openRoomFailed(page: Page, locale: Lang): Promise<Locator> {
  const failure = main(page)
    .getByRole('alert')
    .filter({ hasText: copy(locale, 'error.title') });
  await openRoomHeld(page, locale, async ({ cancelWaiting }) => {
    // The read may not be waiting yet when the frame paints, so cancel until the room says so.
    await expect(async () => {
      await cancelWaiting();
      await expect(failure).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 60_000 });
  });
  await expect(failure).toContainText(copy(locale, 'error.body'));
  await expect(failure.getByRole('button', { name: copy(locale, 'error.retry') })).toBeVisible();
  await expect(main(page).getByTestId('apps-read-error')).toBeVisible();
  await expectNoListParts(page);
  await expect(main(page).getByTestId('apps-empty')).toHaveCount(0);
  await expect(main(page).getByText(copy(locale, 'empty.title'))).toHaveCount(0);
  await expect(header(page, locale)).toBeVisible();
  return failure;
}

/** Choose Try again, await the refresh, and read the rows in the same document. */
async function tryAgain(page: Page, locale: Lang, failure: Locator): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __appsRoomDocument?: string }).__appsRoomDocument = 'kept';
  });
  const refreshed = page.waitForResponse(
    (res) =>
      res.request().method() === 'GET' &&
      new URL(res.url()).pathname === ROOM &&
      res.request().headers()['rsc'] !== undefined,
  );
  await failure.getByRole('button', { name: copy(locale, 'error.retry') }).click();
  expect((await refreshed).status(), 'the room’s refresh').toBe(200);
  await expect(rows(page)).toHaveCount(APPS_ROOM_PAGE_SIZE);
  await expect(main(page).getByTestId('apps-read-error')).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { __appsRoomDocument?: string }).__appsRoomDocument,
    ),
    'the document was not reloaded',
  ).toBe('kept');
}

/** Choose Show more, await the next page, and answer the request's cursor. */
async function chooseShowMore(page: Page, locale: Lang = 'en'): Promise<string | null> {
  const nextPage = page.waitForResponse(
    (res) =>
      res.request().method() === 'GET' &&
      new URL(res.url()).pathname === `/api/projects/${seed.busy.key}/apps`,
  );
  await showMore(page, locale).click();
  const response = await nextPage;
  expect(response.status(), 'the next page of apps').toBe(200);
  return new URL(response.url()).searchParams.get('cursor');
}

/** The No apps yet state, alone. */
async function expectEmptyState(page: Page, locale: Lang = 'en'): Promise<Locator> {
  const empty = main(page).getByTestId('apps-empty');
  await expect(empty.getByRole('heading', { name: copy(locale, 'empty.title') })).toBeVisible();
  await expect(empty).toContainText(copy(locale, 'empty.body'));
  await expect(empty.getByRole('link')).toHaveCount(1);
  await expect(empty.getByRole('button')).toHaveCount(0);
  await expect(empty.getByRole('link', { name: copy(locale, 'empty.action') })).toHaveAttribute(
    'href',
    ONBOARDING_ENTRY_PATH,
  );
  await expectNoListParts(page);
  await expect(main(page).getByTestId('apps-read-error')).toHaveCount(0);
  return empty;
}

/** The Apps not-found state over the room header, with nothing of the room under it. */
async function expectRoomNotFound(page: Page, locale: Lang = 'en'): Promise<void> {
  await page.goto(ROOM);
  await expect(header(page, locale)).toBeVisible();
  const state = main(page).getByTestId('apps-not-found');
  await expect(state.getByRole('heading', { name: copy(locale, 'notFound.title') })).toBeVisible();
  await expect(state).toContainText(copy(locale, 'notFound.body'));
  await expect(state.getByRole('link', { name: copy(locale, 'notFound.back') })).toHaveAttribute(
    'href',
    PROJECT_SETTINGS_ROOT,
  );
  await expectNoListParts(page);
  await expect(main(page).getByTestId('apps-empty')).toHaveCount(0);
  await expect(railEntry(page, locale)).toHaveCount(0);
}

/** ⌘K, typed the Apps label: whether the palette offers the Apps destination. */
async function expectPaletteOffersApps(page: Page, offered: boolean): Promise<void> {
  const isMac = await page.evaluate(() => /mac|iphone|ipad|ipod/i.test(navigator.platform));
  await page.keyboard.press(`${isMac ? 'Meta' : 'Control'}+k`);
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toBeVisible();
  const label = navCopy('en', 'apps');
  await page.keyboard.type(label);
  const option = palette.getByRole('option', { name: label, exact: true });
  if (offered) await expect(option).toBeVisible();
  else {
    // The palette has answered the query once its input holds it.
    await expect(palette.getByRole('combobox').locator('input')).toHaveValue(label);
    await expect(option).toHaveCount(0);
  }
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();
}

/** Words the room and its rail entry never show, in either language. */
const FORBIDDEN = [/repositor/i, /仓库/, /prototype/i, /internal tool/i, /\bMVP\b/i, /内部工具/];

async function expectNoForbiddenWords(page: Page, locale: Lang, where: string): Promise<void> {
  const texts = [await main(page).innerText()];
  if ((await railEntry(page, locale).count()) > 0)
    texts.push(await railEntry(page, locale).innerText());
  for (const text of texts) {
    for (const word of FORBIDDEN) expect(text, `${where} (${locale})`).not.toMatch(word);
  }
}

// ── The recorded walk ───────────────────────────────────────────────────────

test('a member finds the project’s running apps in settings and opens one', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-13080');
  await start();
  const newest = seed.busy.running[0]!;
  const app = await AppDocument.at(page.context(), seed.busy.newestAddress);
  const visited: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) visited.push(new URL(frame.url()).pathname);
  });

  await chapter('Apps sits under Production in project settings', async () => {
    await signIn(page, seed.memberEmail, seed.password);
    await page.goto(PROJECT_SETTINGS_ROOT);
    const rail = settingsRail(page);
    await expect(railEntry(page)).toBeVisible();
    const labels = await rail.getByRole('link').allInnerTexts();
    const entries = labels.map((label) => label.trim());
    expect(entries[entries.indexOf(navCopy('en', 'production')) + 1]).toBe(navCopy('en', 'apps'));
    await beat();
    await expectPaletteOffersApps(page, true);
  });

  await chapter('The room lists each running app', async () => {
    await railEntry(page).click();
    await page.waitForURL((url) => url.pathname === ROOM);
    await expect(railEntry(page)).toHaveAttribute('aria-current', 'page');
    await expect(header(page)).toBeVisible();
    await expect(main(page).getByText(copy('en', 'lede'))).toBeVisible();

    await expect(list(page).getByRole('listitem')).toHaveCount(APPS_ROOM_PAGE_SIZE);
    await expect(rows(page)).toHaveCount(APPS_ROOM_PAGE_SIZE);
    expect(await shownNames(page)).toEqual(firstPage());
    // A build still generating, a failed one and one stopped for no credit are not apps.
    for (const name of seed.busy.notRunning) {
      await expect(main(page).getByText(name)).toHaveCount(0);
    }

    // One row: the name as text, and one control that names the app.
    const row = rows(page).first();
    await expect(row).toContainText(newest.name);
    await expect(row.getByRole('link')).toHaveCount(1);
    await expect(row.getByRole('button')).toHaveCount(0);
    const open = row.getByRole('link', { name: copy('en', 'row.openAria', { name: newest.name }) });
    await expect(open).toHaveAttribute('href', builtAppPageHref(newest.buildId));
    await expect(open).toHaveText(copy('en', 'row.open'));
    await expect(open).not.toContainText(newest.name);
    await expectNoForbiddenWords(page, 'en', 'the list');
    await assertNoRawKeys(page, 'the Apps room');
    await beat();
  });

  await chapter('Open app lands on that app’s page', async () => {
    const before = visited.length;
    await rows(page)
      .first()
      .getByRole('link', { name: copy('en', 'row.openAria', { name: newest.name }) })
      .click();
    await page.waitForURL((url) => url.pathname === builtAppPageHref(newest.buildId));
    const frame = main(page)
      .getByRole('region', { name: msg('en', 'apps.appPage.frameRegionName') })
      .getByTitle(seed.busy.newestAddress);
    await expect(frame).toHaveAttribute('src', app.url.replace(/\/$/, ''));
    await expect(
      frame.contentFrame().getByRole('heading', { name: APP_DOCUMENT_HEADING }),
    ).toBeVisible();
    // Nothing on the way passed through the repositories room.
    for (const pathname of visited.slice(before)) {
      expect(pathname.startsWith(REPOSITORIES_ROOM_HREF)).toBe(false);
      expect(pathname).not.toMatch(/repositor/i);
    }
    await beat();
  });

  await chapter('Show more extends the list to the last app', async () => {
    await openRoom(page);
    await expect(rows(page)).toHaveCount(APPS_ROOM_PAGE_SIZE);
    await expect(showMore(page)).toHaveCount(1);
    await expect(main(page).getByText(seed.busy.running.at(-1)!.name, { exact: true })).toHaveCount(
      0,
    );
    await beat();

    expect(await chooseShowMore(page), 'the cursor the server rendered').toBeTruthy();
    await expect(rows(page)).toHaveCount(RUNNING_APP_COUNT);
    expect(await shownNames(page)).toEqual(everyApp());
    // The last page: the control is gone, not disabled.
    await expect(showMore(page)).toHaveCount(0);
    await expect(main(page).getByRole('alert')).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === ROOM);
    await beat();
  });

  await chapter('The room shows its frame while the apps load', async () => {
    // No beat while the lock is held: the read waits inside a transaction Prisma ends at 5 s,
    // and a beat alone is 4 s, so a slow runner would get the read error instead of the list.
    await openRoomHeld(page, 'en');
    // The read is let through, and the same response fills the list.
    await expect(rows(page)).toHaveCount(APPS_ROOM_PAGE_SIZE);
    expect(await shownNames(page)).toEqual(firstPage());
    await expect(main(page).getByTestId('apps-loading')).toHaveCount(0);
    await beat();
  });

  await chapter('A failed read says so, and Try again recovers', async () => {
    const failure = await openRoomFailed(page, 'en');
    await assertNoRawKeys(page, 'the Apps read error');
    await beat();
    await tryAgain(page, 'en', failure);
    expect(await shownNames(page)).toEqual(firstPage());
    await beat();
  });

  await chapter('A project with no app says so', async () => {
    await switchProject(page, seed.quiet.name);
    await page.goto(ROOM);
    await expect(header(page)).toBeVisible();
    const empty = await expectEmptyState(page);
    await expect(railEntry(page)).toHaveAttribute('aria-current', 'page');
    await beat();
    await empty.getByRole('link', { name: copy('en', 'empty.action') }).click();
    await page.waitForURL((url) => url.pathname.startsWith(ONBOARDING_ENTRY_PATH));
    await beat();
  });

  await chapter('The rooms beside it are unchanged', async () => {
    // The repositories room asks for more than a member holds, so an administrator reads it.
    await signIn(page, seed.adminEmail, seed.password);
    await page.goto(REPOSITORIES_ROOM_HREF);
    await expect(page).toHaveURL((url) => url.pathname === REPOSITORIES_ROOM_HREF);
    await expect(
      main(page).getByRole('heading', { level: 1, name: msg('en', 'repositoryTakeover.title') }),
    ).toBeVisible();
    await expect(main(page).getByText(seed.quiet.repositoryName).first()).toBeVisible();
    await expect(main(page).getByRole('link', { name: copy('en', 'row.open') })).toHaveCount(0);
    await expect(main(page).locator(`a[href^="/apps/"], a[href^="${ROOM}"]`)).toHaveCount(0);
    await beat();

    await page.goto(PRODUCTION_ROOM_HREF);
    await expect(page).toHaveURL((url) => url.pathname === PRODUCTION_ROOM_HREF);
    await expect(
      main(page).getByRole('heading', {
        level: 1,
        name: msg('en', 'settings.production.title'),
        exact: true,
      }),
    ).toBeVisible();
    await expect(main(page).locator(`a[href^="/apps/"], a[href^="${ROOM}"]`)).toHaveCount(0);
    await beat();
  });
});

// ── Where the room is not offered ───────────────────────────────────────────

test('a project holding no repository Motir hosts has no Apps room', async ({ page }) => {
  await start({ quiet: 'organisation' });
  await landIn(seed, seed.memberId, seed.quiet.id);
  await signIn(page, seed.memberEmail, seed.password);

  await page.goto(PROJECT_SETTINGS_ROOT);
  await expect(settingsRail(page)).toBeVisible();
  await expect(railEntry(page)).toHaveCount(0);
  await expectPaletteOffersApps(page, false);

  await expectRoomNotFound(page);
  await assertNoRawKeys(page, 'the Apps not-found state');
});

test('a build-directly project has no Apps room', async ({ page }) => {
  await start();
  await landIn(seed, seed.memberId, seed.direct.id);
  await signIn(page, seed.memberEmail, seed.password);

  await page.goto(PROJECT_TYPE_ROOM);
  await expect(settingsRail(page)).toBeVisible();
  await expect(railEntry(page)).toHaveCount(0);
  await expectPaletteOffersApps(page, false);

  await expectRoomNotFound(page);
});

test('a person who cannot browse the project is never shown its apps', async ({ page }) => {
  // They land in the quiet project, which offers no Apps room either.
  await start({ quiet: 'organisation' });
  await signIn(page, seed.outsiderEmail, seed.password);

  await page.goto(PROJECT_SETTINGS_ROOT);
  await expect(railEntry(page)).toHaveCount(0);
  await expectPaletteOffersApps(page, false);

  // The room's address refuses them, and so does the read behind it.
  await page.goto(ROOM);
  await expect(main(page)).toBeVisible();
  await expectNoListParts(page);
  await expect(main(page).getByTestId('apps-empty')).toHaveCount(0);
  await expect(main(page).getByTestId('apps-loading')).toHaveCount(0);
  for (const { name } of seed.busy.running) {
    await expect(page.getByText(name, { exact: true })).toHaveCount(0);
  }
  const refused = await page.request.get(`/api/projects/${seed.busy.key}/apps`);
  expect(refused.status()).toBeGreaterThanOrEqual(400);
  expect(refused.status()).toBeLessThan(500);
  expect(await refused.json()).not.toHaveProperty('apps');
});

// ── The copy, in two languages ──────────────────────────────────────────────

test('the room reads in English and in Chinese, with no fallback and no raw key', async ({
  page,
}) => {
  await start();
  await signIn(page, seed.memberEmail, seed.password);

  const KEYS = [
    'title',
    'lede',
    'list.label',
    'row.open',
    'empty.title',
    'empty.body',
    'empty.action',
    'showMore',
    'loading.status',
    'error.title',
    'error.body',
    'error.retry',
    'notFound.title',
    'notFound.body',
    'notFound.back',
  ];
  for (const key of KEYS) expect(copy('zh', key), key).not.toBe(copy('en', key));
  expect(navCopy('zh', 'apps')).not.toBe(navCopy('en', 'apps'));

  for (const locale of ['en', 'zh'] as const) {
    if (locale !== 'en') await saveAccountLanguageInSettings(page, locale);
    const newest = seed.busy.running[0]!;

    // The list, its rail entry and the Show more control.
    await landIn(seed, seed.memberId, seed.busy.id);
    await openRoom(page, locale);
    expect(await htmlLang(page)).toBe(locale);
    await expect(railEntry(page, locale)).toHaveAttribute('aria-current', 'page');
    await expect(main(page).getByText(copy(locale, 'lede'))).toBeVisible();
    await expect(
      rows(page)
        .first()
        .getByRole('link', { name: copy(locale, 'row.openAria', { name: newest.name }) }),
    ).toHaveText(copy(locale, 'row.open'));
    await expect(showMore(page, locale)).toBeVisible();
    await assertNoRawKeys(page, `the Apps list (${locale})`);
    await expectNoForbiddenWords(page, locale, 'the list');

    // Loading, then the read error.
    await openRoomHeld(page, locale);
    await expect(rows(page)).toHaveCount(APPS_ROOM_PAGE_SIZE);
    const failure = await openRoomFailed(page, locale);
    await assertNoRawKeys(page, `the Apps read error (${locale})`);
    await expectNoForbiddenWords(page, locale, 'the read error');
    await tryAgain(page, locale, failure);

    // No apps yet.
    await landIn(seed, seed.memberId, seed.quiet.id);
    await page.goto(ROOM);
    await expect(header(page, locale)).toBeVisible();
    await expectEmptyState(page, locale);
    await assertNoRawKeys(page, `the Apps empty state (${locale})`);
    await expectNoForbiddenWords(page, locale, 'the empty state');

    // Not found.
    await landIn(seed, seed.memberId, seed.direct.id);
    await expectRoomNotFound(page, locale);
    await assertNoRawKeys(page, `the Apps not-found state (${locale})`);
    await expectNoForbiddenWords(page, locale, 'the not-found state');
  }
});

// ── Reading changes nothing ─────────────────────────────────────────────────

test('opening the room and an app writes nothing', async ({ page }) => {
  await start();
  await AppDocument.at(page.context(), seed.busy.newestAddress);
  await signIn(page, seed.memberEmail, seed.password);
  const newest = seed.busy.running[0]!;
  const origin = new URL(page.url()).origin;

  const before = await countAppsRoomRows();
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'GET' || request.method() === 'HEAD') return;
    if (new URL(request.url()).origin !== origin) return;
    writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });

  await openRoom(page);
  await expect(rows(page)).toHaveCount(APPS_ROOM_PAGE_SIZE);
  await chooseShowMore(page);
  await expect(rows(page)).toHaveCount(RUNNING_APP_COUNT);
  // A project with one page or fewer shows no control: the last page is that case.
  await expect(showMore(page)).toHaveCount(0);

  await rows(page)
    .first()
    .getByRole('link', { name: copy('en', 'row.openAria', { name: newest.name }) })
    .click();
  await page.waitForURL((url) => url.pathname === builtAppPageHref(newest.buildId));
  await expect(
    main(page).getByRole('region', { name: msg('en', 'apps.appPage.frameRegionName') }),
  ).toBeVisible();

  expect(writes, 'no write left the browser').toEqual([]);
  expect(await countAppsRoomRows()).toEqual(before);
});
