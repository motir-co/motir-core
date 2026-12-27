// Acceptance E2E — who can open a built app (Story MOTIR-9817 · Subtask MOTIR-13617).
//
// THE RECORDED WALK (the one test that declares the story): the app's own surface says
// Members only; choosing Public asks first, and Cancel and Escape change nothing; a
// visitor at the app's address is sent to sign in and, as a member of its workspace, lands
// on the page they asked for, and opens it again with no door; someone outside the
// workspace is told so; the app is made public and opens to a browser holding nothing; it
// is switched back and the same browser meets the door again; and both halves in Chinese.
//
// THE OTHER TEST: the setting while it loads, when a read or a save fails, and for a
// member who can browse the project but not administer it, in both languages.
//
// HOW IT IS STEERED. The app's public host is `_helpers/app-public-host.ts`: the edge's own
// code in front of a stand-in document, asking the lane server's host contract over HTTP.
// It judges no visitor itself. The lane's base domain is `motir.e2e` and its door is the
// lane server's `/app-access`. The setting's loading and failed states are the access
// route's answer, held or refused in the browser context.
//
// NOT WALKED, AND WHOSE IT IS: an admission replayed, expired or for another host, a
// customer domain, a preview, the stored default, a refused direct write and the cookies an
// app receives are the integration gate's (`tests/hosting/appAccess*Integration.test.ts`).
//
// Every expected string is read from the catalogues at run time, and the page is never
// resized.
import type { BrowserContext, Page, Request, Route } from '@playwright/test';
import { test, expect, FIRST_PAINT_MS } from './_helpers/acceptance-video';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signIn, startSignedOut } from './_helpers/shell-session';
import { setReaderLanguage } from './_helpers/reader-language';
import { assertNoRawKeys, htmlLang, msg } from './_helpers/i18n-walk';
import { freeOrgState, resetBillingFixture, setOrgBillingState } from './_helpers/billing';
import { resetAppKeyUsage, resetAppKeysJournal, setAppKeyUsage } from './_helpers/app-keys-seam';
import { startAppPublicHost, type AppPublicHost } from './_helpers/app-public-host';
import { APP_DOCUMENT_HEADING } from './_helpers/build-page-seed';
import { E2E_EDGE_CONTRACT_TOKEN } from './_helpers/edge-contract-token';
import { previewHostingFake, resetPreviewHosting } from './_helpers/preview-hosting';
import { holdScheduledJob } from './_helpers/scheduled-job-hold';
import {
  SURFACE_PASSWORD as PASSWORD,
  SURFACE_SCENARIOS,
  seedProjectAppSurfaceScenario,
  type SeededSurface,
} from '../helpers/projectAppSurfaceFixture';
import { projectAccessData } from '../helpers/projectAccess';
import { setWorkspaceRoleFor } from '../helpers/workspaceRoleFixtures';
import { APP_ACCESS_PATH } from '@/lib/hosting/appGate';
import { BUILD_DIRECTLY_LIMITS } from '@/lib/hosting/buildDirectlyLimits';
import {
  DIRECT_BUILD_BUDGET_SWEEP_CRON,
  directBuildBudgetSweep,
} from '@/lib/jobs/definitions/directBuildBudgetSweep';
import {
  DIRECT_BUILD_EXPIRY_SWEEP_CRON,
  directBuildExpirySweep,
} from '@/lib/jobs/definitions/directBuildExpirySweep';
import { GATE_COOKIE } from '@/lib/preview/gate';
import type { ApplicationAccess } from '@/lib/publicAddresses/applicationAccess';
import { HOST_CONTRACT_MAX_AGE_SECONDS } from '@/lib/publicAddresses/hostContractCache';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectAppSurfaceHref } from '@/lib/settings/projectAppSurfaceHref';

type Locale = 'en' | 'zh';

const BASE = 'motir.e2e';
const TLS_PORT = Number(process.env['E2E_PREVIEW_TLS_PORT'] ?? 3293);
const SCENARIO = SURFACE_SCENARIOS.withoutExpiry;
const APP_HOST = `${SCENARIO.appName}--acme.${BASE}`;
/** A page inside the app, with a query the door must carry through sign-in. */
const INSIDE = '/walks?day=monday&sort=name';
/** Words no screen here may show: where the code lives, and what a direct build is not. */
const FORBIDDEN = /repositor|prototype|仓库|代码库|原型/i;

const ADMIN = 'app-access-admin@example.com';
const BROWSER = 'app-access-browser@example.com';
const COLLEAGUE = 'app-access-colleague@example.com';
const OUTSIDER = 'app-access-outsider@example.com';

test.describe.configure({ timeout: 480_000 });
// Every address under the lane's tenant domain is the app's public host; nothing else moves.
test.use({
  launchOptions: { args: [`--host-resolver-rules=MAP *.${BASE} 127.0.0.1:${TLS_PORT}`] },
  ignoreHTTPSErrors: true,
});

// ── The copy, and where it is drawn ─────────────────────────────────────────

const access = (locale: Locale, key: string, args?: Record<string, string>) =>
  msg(locale, `settings.appSurface.access.${key}`, args);
const refused = (locale: Locale, key: string) => msg(locale, `appGate.refused.${key}`);
const WORD = { members_only: 'value.membersOnly', public: 'value.public' } as const;

/** Every line of the setting and its question, for the check that Chinese is Chinese. */
const ACCESS_LINES = [
  'heading',
  'badge.loading',
  'setting.loading',
  'setting.membersOnlyHint',
  'setting.publicHint',
  'setting.saving',
  'setting.saved',
  'setting.saveFailed',
  'setting.retry',
  'setting.readOnly',
  'setting.readError',
  'confirm.title',
  'confirm.body',
  'confirm.cancel',
  'confirm.makePublic',
  'confirm.makingPublic',
  'confirm.cancelled',
];

const place = (page: Page, locale: Locale = 'en') =>
  page
    .getByRole('main')
    .getByRole('region', { name: msg(locale, 'settings.appSurface.accessPlace'), exact: true });
const badge = (page: Page, locale: Locale = 'en') =>
  place(page, locale).getByTestId('app-access-badge');
const option = (page: Page, value: ApplicationAccess, locale: Locale = 'en') =>
  place(page, locale).getByRole('radio', { name: access(locale, WORD[value]), exact: true });
/** An option is chosen on its word: the radio itself is drawn by the tile. */
const choose = (page: Page, value: ApplicationAccess, locale: Locale = 'en') =>
  place(page, locale)
    .getByTestId('app-access-setting')
    .getByText(access(locale, WORD[value]), { exact: true })
    .click();
const confirmation = (page: Page, locale: Locale = 'en') =>
  page.getByRole('dialog', { name: access(locale, 'confirm.title'), exact: true });

/** The badge and the chosen option both say `value`, and nothing says the other. */
async function expectShown(page: Page, value: ApplicationAccess, locale: Locale = 'en') {
  await expect(badge(page, locale)).toHaveText(access(locale, WORD[value]), {
    timeout: FIRST_PAINT_MS,
  });
  await expect(option(page, value, locale)).toBeChecked();
  const other = value === 'public' ? 'members_only' : 'public';
  await expect(option(page, other, locale)).not.toBeChecked();
}

/** The screen's words are the catalogue's, and none is one it must not say. */
async function expectItsWords(page: Page, where: string) {
  await assertNoRawKeys(page, where);
  expect(await page.getByRole('main').innerText(), where).not.toMatch(FORBIDDEN);
}

// ── The access route, held and refused in the browser ───────────────────────

const ACCESS_ROUTE = /\/production\/access$/;
type Mode = 'pass' | 'hold' | 'refuse';

/** The surface's access read and write, answered by the product unless told otherwise. */
class AccessRoute {
  read: Mode = 'pass';
  write: Mode = 'pass';
  writesSent = 0;
  private held: Route[] = [];

  static async in(context: BrowserContext): Promise<AccessRoute> {
    const seam = new AccessRoute();
    await context.route(ACCESS_ROUTE, (route) => seam.answer(route));
    return seam;
  }

  async release(): Promise<void> {
    this.read = 'pass';
    this.write = 'pass';
    for (const route of this.held.splice(0)) await route.continue();
  }

  private async answer(route: Route): Promise<void> {
    const writing = route.request().method() === 'PUT';
    if (writing) this.writesSent += 1;
    const mode = writing ? this.write : this.read;
    if (mode === 'hold') this.held.push(route);
    else if (mode === 'refuse') await route.fulfill({ status: 500, json: { error: {} } });
    else await route.continue();
  }
}

/** Do `act`, and return once the write it sends has been stored. */
async function stored(page: Page, act: () => Promise<void>): Promise<void> {
  const answered = page.waitForResponse(
    (res) => ACCESS_ROUTE.test(res.url()) && res.request().method() === 'PUT',
  );
  await act();
  expect((await answered).status()).toBe(200);
}

// ── The app, its public host, and the four people ───────────────────────────

let app: SeededSurface;
let publicHost: AppPublicHost;

async function person(email: string, name: string, role?: 'admin' | 'member') {
  const user = await usersService.createUser({ email, password: PASSWORD, name });
  if (!role) return user;
  const { workspaceId } = app;
  await workspacesService.addMember({ userId: user.id, workspaceId });
  await setWorkspaceRoleFor(user.id, workspaceId, role);
  return user;
}

/** Somebody in the app's project, landing in it when they sign in. */
async function projectPerson(email: string, name: string, role: 'admin' | 'member') {
  const { id: userId } = await person(email, name, role);
  const { workspaceId, projectId } = app;
  await adminDb.projectMembership.create({ data: { userId, projectId, workspaceId } });
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId, workspaceId } },
    data: { activeProjectId: projectId },
  });
}

/** A live release at the lane's fake hosting port, served at the app's public host. */
async function publishApp() {
  const { workspaceId, repositoryId, applicationId } = app;
  await adminDb.projectRepo.update({
    where: { id: repositoryId },
    data: { seedSource: 'initialised', state: 'created', hostingTarget: 'fly' },
  });
  const port = previewHostingFake('fly');
  const environment = { kind: 'production' as const };
  const commitSha = 'a'.repeat(40);
  const { appRef } = await port.ensureApp({ repositoryId, environment });
  await port.deploy({
    appRef,
    environment,
    artifact: { kind: 'image', ref: `registry.fly.io/${appRef}:${commitSha}` },
    runtime: {
      port: 3000,
      healthCheck: { path: '/api/health' },
      startCommand: 'node server.js',
      database: { kind: 'none' },
    },
    env: [],
    idle: { mode: 'always_on' },
  });
  port.setHealth(appRef, 'healthy');
  const release = await adminDb.hostedRelease.create({
    data: { workspaceId, applicationId, commitSha, cause: 'merge', state: 'live' },
  });
  await adminDb.hostedApplication.update({
    where: { id: applicationId },
    data: {
      productionAddress: APP_HOST,
      productionAppName: appRef,
      currentReleaseId: release.id,
    },
  });
  await adminDb.publicAddress.create({
    data: {
      workspaceId,
      hostname: `acme.${BASE}`,
      kind: 'workspace_subdomain',
      status: 'active',
    },
  });
}

const storedAccess = async () =>
  (await adminDb.hostedApplication.findUniqueOrThrow({ where: { id: app.applicationId } })).access;
/** How many admissions the app's host has taken, in all. */
const admissionsUsed = () => adminDb.appGateAdmission.count();

test.beforeEach(async ({ baseURL }) => {
  await resetDatabase();
  await adminDb.appGateAdmission.deleteMany();
  resetPreviewHosting();
  resetBillingFixture();
  resetAppKeyUsage();
  resetAppKeysJournal();
  await holdScheduledJob(directBuildExpirySweep.id, DIRECT_BUILD_EXPIRY_SWEEP_CRON);
  await holdScheduledJob(directBuildBudgetSweep.id, DIRECT_BUILD_BUDGET_SWEEP_CRON);

  app = await seedProjectAppSurfaceScenario(SCENARIO, { slug: `access-${Date.now()}` });
  // Closed to the workspace, so what lets a colleague into the app is the app's own rule.
  await adminDb.project.update({
    where: { id: app.projectId },
    data: projectAccessData('members'),
  });
  await publishApp();
  setOrgBillingState(app.organizationId!, freeOrgState(100_000));
  setAppKeyUsage(app.gatewayKeyRef, {
    usedQuota: 0,
    remainingQuota: BUILD_DIRECTLY_LIMITS.free.perAppCreditBudget,
  });
  await projectPerson(ADMIN, 'Ana Admin', 'admin');
  await projectPerson(BROWSER, 'Bo Browser', 'member');
  await person(COLLEAGUE, 'Cy Colleague', 'member');
  await person(OUTSIDER, 'Otto Outsider');
  publicHost = await startAppPublicHost({ motirOrigin: baseURL!, tlsPort: TLS_PORT });
});

test.afterEach(async () => {
  await publicHost.stop();
});

test.afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── What a visitor does ─────────────────────────────────────────────────────

/** Open the app's surface as `email`, in `locale`. */
async function openSurfaceAs(page: Page, email: string, locale: Locale = 'en') {
  await page.context().clearCookies();
  await signIn(page, email, PASSWORD);
  if (locale !== 'en') await setReaderLanguage(page, email, locale);
  await page.goto(projectAppSurfaceHref(app.buildId));
  await expect(
    page.getByRole('main').getByRole('heading', { level: 1, name: SCENARIO.appName }),
  ).toBeVisible({ timeout: FIRST_PAINT_MS });
}

const gateCookies = async (page: Page) =>
  (await page.context().cookies()).filter((cookie) => cookie.name === GATE_COOKIE);

/** Ask for `path` at the app's address, and list every document address it went through. */
async function visitApp(page: Page, path: string): Promise<URL[]> {
  const visited: URL[] = [];
  const note = (request: Request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame())
      visited.push(new URL(request.url()));
  };
  page.on('request', note);
  await page.goto(`https://${APP_HOST}${path}`);
  page.off('request', note);
  return visited;
}

const appDocument = (page: Page) => page.getByRole('heading', { name: APP_DOCUMENT_HEADING });

/** A browser holding no gate cookie and no session is sent to sign in, by way of the door. */
async function expectSentToSignIn(page: Page, path: string, locale: Locale = 'en') {
  const servedBefore = publicHost.served.length;
  const visited = await visitApp(page, path);
  expect(visited[0]!.host).toBe(APP_HOST);
  const door = visited[1]!;
  expect(door.pathname).toBe(APP_ACCESS_PATH);
  expect(Object.fromEntries(door.searchParams)).toEqual({ host: APP_HOST, return: path });

  await page.waitForURL((url) => url.pathname === '/sign-in', { timeout: FIRST_PAINT_MS });
  const back = new URL(new URL(page.url()).searchParams.get('next')!, door.origin);
  expect(back.pathname).toBe(APP_ACCESS_PATH);
  expect(Object.fromEntries(back.searchParams)).toEqual({ host: APP_HOST, return: path });
  await expect(
    page.getByRole('main').getByPlaceholder(msg(locale, 'auth.emailAddress'), { exact: true }),
  ).toBeVisible({ timeout: FIRST_PAINT_MS });
  expect(publicHost.served).toHaveLength(servedBefore);
}

/** Sign in on the form the page is standing on, in whatever language it is drawn. */
async function signInHere(page: Page, email: string) {
  const locale = await htmlLang(page);
  const form = page.getByRole('main');
  const next = form.getByRole('button', { name: msg(locale, 'auth.continue'), exact: true });
  await form.getByPlaceholder(msg(locale, 'auth.emailAddress'), { exact: true }).fill(email);
  await next.click();
  await form.getByPlaceholder(msg(locale, 'auth.password'), { exact: true }).fill(PASSWORD);
  await next.click();
}

/** The page someone outside the app's workspace meets, and that it gave them nothing. */
async function expectRefused(page: Page, locale: Locale, usedBefore: number) {
  const door = page.getByRole('main');
  await expect(
    door.getByRole('heading', { level: 1, name: refused(locale, 'title'), exact: true }),
  ).toBeVisible({ timeout: FIRST_PAINT_MS });
  await expect(door.getByText(refused(locale, 'pill'), { exact: true })).toBeVisible();
  await expect(door.getByText(refused(locale, 'body'), { exact: true })).toBeVisible();
  await expect(door.getByText(OUTSIDER)).toBeVisible();
  await expect(door.getByRole('link', { name: refused(locale, 'home') })).toBeVisible();
  await expect(door.getByRole('button', { name: refused(locale, 'switch') })).toBeVisible();
  await expect(appDocument(page)).toHaveCount(0);
  await expectItsWords(page, `the refused page in ${locale}`);
  expect(await gateCookies(page)).toEqual([]);
  expect(await admissionsUsed()).toBe(usedBefore);
}

/** The host contract, asked as the edge asks it, comes to answer `kind` within its bound. */
async function expectContract(page: Page, kind: string) {
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/public/hosts/${APP_HOST}`, {
          headers: { authorization: `Bearer ${E2E_EDGE_CONTRACT_TOKEN}` },
        });
        return ((await res.json()) as { kind?: string }).kind;
      },
      { timeout: (HOST_CONTRACT_MAX_AGE_SECONDS + 10) * 1000 },
    )
    .toBe(kind);
}

test('a built app opens for its workspace until an administrator makes it public', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-9817');
  const route = await AccessRoute.in(page.context());

  await chapter('A new app opens for members only', async () => {
    await openSurfaceAs(page, ADMIN);
    await expectShown(page, 'members_only');
    await expect(
      place(page).getByRole('heading', { level: 2, name: access('en', 'heading'), exact: true }),
    ).toBeVisible();
    for (const hint of ['setting.membersOnlyHint', 'setting.publicHint']) {
      await expect(place(page).getByText(access('en', hint), { exact: true })).toBeVisible();
    }
    await expect(
      place(page).getByText(access('en', 'setting.address', { address: APP_HOST })),
    ).toBeVisible();
    await expectItsWords(page, 'the surface');
    await beat();
  });

  await chapter('Making it public asks first, and Cancel or Escape changes nothing', async () => {
    for (const leave of [
      () =>
        confirmation(page)
          .getByRole('button', { name: access('en', 'confirm.cancel'), exact: true })
          .click(),
      () => page.keyboard.press('Escape'),
    ]) {
      await choose(page, 'public');
      await expect(confirmation(page)).toContainText(
        access('en', 'confirm.body', { address: APP_HOST }),
      );
      await beat();
      await leave();
      await expect(confirmation(page)).toBeHidden();
      await expect(place(page).getByRole('status')).toHaveText(access('en', 'confirm.cancelled'));
      await expectShown(page, 'members_only');
    }
    expect(route.writesSent).toBe(0);
    expect(await storedAccess()).toBe('members_only');
  });

  await chapter('A visitor at the app’s address is sent to sign in on Motir', async () => {
    await page.context().clearCookies();
    await expectSentToSignIn(page, INSIDE);
    await beat();
  });

  await chapter('A member of the app’s workspace lands on the page they asked for', async () => {
    await signInHere(page, COLLEAGUE);
    await page.waitForURL(`https://${APP_HOST}${INSIDE}`, { timeout: FIRST_PAINT_MS });
    await expect(appDocument(page)).toBeVisible();
    expect(publicHost.served).toEqual([INSIDE]);
    // The pass is this host's alone: a host-only cookie's domain has no leading dot.
    expect(await gateCookies(page)).toMatchObject([
      { domain: APP_HOST, path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
    ]);
    await beat();
  });

  await chapter('The same browser opens it again, with no door in between', async () => {
    const used = await admissionsUsed();
    const visited = await visitApp(page, '/');
    expect(visited.map((url) => url.href)).toEqual([`https://${APP_HOST}/`]);
    await expect(appDocument(page)).toBeVisible();
    expect(await admissionsUsed()).toBe(used);
    await beat();
  });

  await chapter('Someone outside the workspace is told they have no access', async () => {
    const used = await admissionsUsed();
    await page.context().clearCookies();
    await expectSentToSignIn(page, INSIDE);
    await signInHere(page, OUTSIDER);
    await expectRefused(page, 'en', used);
    await beat();
  });

  await chapter('An administrator makes the app public', async () => {
    await openSurfaceAs(page, ADMIN);
    await expectShown(page, 'members_only');
    await choose(page, 'public');
    route.write = 'hold';
    await stored(page, async () => {
      await confirmation(page)
        .getByRole('button', { name: access('en', 'confirm.makePublic'), exact: true })
        .click();
      await expect(confirmation(page)).toContainText(access('en', 'confirm.makingPublic'));
      // The setting behind the dialog says it is saving, and the badge what is stored.
      await expect(page.getByText(access('en', 'setting.saving'), { exact: true })).toBeVisible();
      await expect(page.getByTestId('app-access-badge')).toHaveText(
        access('en', WORD.members_only),
      );
      await beat();
      await route.release();
    });
    await expect(confirmation(page)).toBeHidden();
    await expectShown(page, 'public');
    await expect(place(page).getByRole('status')).toHaveText(access('en', 'setting.saved'));
    expect(await storedAccess()).toBe('public');
    await beat();
  });

  await chapter('Now anyone with the link opens it, signed in or not', async () => {
    await expectContract(page, 'application');
    await page.context().clearCookies();
    const visited = await visitApp(page, INSIDE);
    expect(visited.map((url) => url.href)).toEqual([`https://${APP_HOST}${INSIDE}`]);
    await expect(appDocument(page)).toBeVisible();
    expect(await gateCookies(page)).toEqual([]);
    await beat();
  });

  await chapter('Switched back to members only, it asks again', async () => {
    await openSurfaceAs(page, ADMIN);
    await expectShown(page, 'public');
    await stored(page, () => choose(page, 'members_only'));
    await expectShown(page, 'members_only');
    expect(await storedAccess()).toBe('members_only');
    await beat();
    await expectContract(page, 'members_only_application');
    await page.context().clearCookies();
    await expectSentToSignIn(page, INSIDE);
    await expect(appDocument(page)).toHaveCount(0);
    await beat();
  });

  await chapter('The setting and its question in Chinese', async () => {
    await openSurfaceAs(page, ADMIN, 'zh');
    await expectShown(page, 'members_only', 'zh');
    for (const line of ['heading', 'setting.membersOnlyHint', 'setting.publicHint']) {
      await expect(
        place(page, 'zh').getByText(access('zh', line), { exact: true }).first(),
      ).toBeVisible();
    }
    await expectItsWords(page, 'the surface in Chinese');
    await choose(page, 'public', 'zh');
    const dialog = confirmation(page, 'zh');
    await expect(dialog).toContainText(access('zh', 'confirm.body', { address: APP_HOST }));
    for (const button of ['confirm.cancel', 'confirm.makePublic']) {
      await expect(
        dialog.getByRole('button', { name: access('zh', button), exact: true }),
      ).toBeVisible();
    }
    expect(await dialog.innerText()).not.toMatch(FORBIDDEN);
    await assertNoRawKeys(page, 'the confirmation in Chinese');
    await beat();
    await page.keyboard.press('Escape');
    await expect(place(page, 'zh').getByRole('status')).toHaveText(
      access('zh', 'confirm.cancelled'),
    );
  });

  await chapter('A visitor outside the workspace, in Chinese', async () => {
    const used = await admissionsUsed();
    await startSignedOut(page);
    await adminDb.user.update({ where: { email: OUTSIDER }, data: { locale: 'zh' } });
    await expectSentToSignIn(page, INSIDE, 'zh');
    await assertNoRawKeys(page, 'the sign-in page in Chinese');
    await signInHere(page, OUTSIDER);
    await expectRefused(page, 'zh', used);
    await beat();
  });

  // What was just read in Chinese is Chinese: a missing key would have shown its English.
  for (const key of [...Object.values(WORD), ...ACCESS_LINES]) {
    expect(access('zh', key), key).not.toBe(access('en', key));
  }
  for (const key of ['title', 'pill', 'body', 'home', 'switch']) {
    expect(refused('zh', key), key).not.toBe(refused('en', key));
  }
});

for (const locale of ['en', 'zh'] as const) {
  test(`the setting never guesses: loading, failing, and read-only (${locale})`, async ({
    page,
  }) => {
    const route = await AccessRoute.in(page.context());
    const region = place(page, locale);
    const href = projectAppSurfaceHref(app.buildId);
    const noValue = async () => {
      await expect(badge(page, locale)).toHaveCount(0);
      await expect(region.getByRole('radio')).toHaveCount(0);
    };

    // While the read is open there is no value to show, and nothing to choose.
    route.read = 'hold';
    await openSurfaceAs(page, ADMIN, locale);
    await expect(region.getByTestId('app-access-badge-loading')).toHaveText(
      access(locale, 'badge.loading'),
    );
    await expect(region.getByTestId('app-access-loading')).toContainText(
      access(locale, 'setting.loading'),
    );
    await noValue();
    await expectItsWords(page, 'the setting while it loads');
    const around = page.getByRole('main').getByTestId('app-surface-header');
    const header = await around.innerText();
    await route.release();
    await expectShown(page, 'members_only', locale);
    expect(await around.innerText()).toBe(header);

    // A failed read says so, and Retry reads again in the same document.
    route.read = 'refuse';
    await page.goto(href);
    const readError = region.getByTestId('app-access-read-error');
    await expect(readError).toContainText(access(locale, 'setting.readError'), {
      timeout: FIRST_PAINT_MS,
    });
    await noValue();
    await expectItsWords(page, 'the failed read');
    await page.evaluate(() => document.documentElement.setAttribute('data-walk-mark', 'kept'));
    route.read = 'pass';
    const retry = { name: access(locale, 'setting.retry'), exact: true };
    await readError.getByRole('button', retry).click();
    await expectShown(page, 'members_only', locale);
    await expect(page.locator('html')).toHaveAttribute('data-walk-mark', 'kept');

    // A failed save leaves what is stored on the screen, and Retry finishes the switch.
    route.write = 'refuse';
    await choose(page, 'public', locale);
    await confirmation(page, locale)
      .getByRole('button', { name: access(locale, 'confirm.makePublic'), exact: true })
      .click();
    const saveFailed = region.getByTestId('app-access-save-failed');
    await expect(saveFailed).toContainText(access(locale, 'setting.saveFailed'));
    await expectShown(page, 'members_only', locale);
    expect(await storedAccess()).toBe('members_only');
    await expectItsWords(page, 'the failed save');
    route.write = 'hold';
    await stored(page, async () => {
      await saveFailed.getByRole('button', retry).click();
      await expect(region.getByRole('status')).toHaveText(access(locale, 'setting.saving'));
      await expect(badge(page, locale)).toHaveText(access(locale, WORD.members_only));
      await route.release();
    });
    await expectShown(page, 'public', locale);
    await expect(region.getByRole('status')).toHaveText(access(locale, 'setting.saved'));
    expect(await storedAccess()).toBe('public');

    // Someone who can only browse the project sees the value, and who can change it.
    await openSurfaceAs(page, BROWSER, locale);
    await expectShown(page, 'public', locale);
    await expect(region.getByRole('note')).toHaveText(access(locale, 'setting.readOnly'));
    for (const value of ['members_only', 'public'] as const) {
      await expect(option(page, value, locale)).toBeDisabled();
    }
    await expectItsWords(page, 'the read-only setting');
  });
}
