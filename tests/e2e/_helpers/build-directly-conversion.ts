import { expect, type Locator, type Page, type Request, type Route } from '@playwright/test';
import { PROJECT_SETTINGS_NAV, PROJECT_SETTINGS_ROOT } from '@/lib/settings/projectSettingsNav';
import type en from '@/messages/en.json';
import { adminDb } from './db-reset';

// The conversion of a build-directly project, as both of its specs drive and read it
// (Story MOTIR-13099 · MOTIR-13426): the recorded walk and the main-lane spec.

export const PROJECT_TYPE_HREF = PROJECT_SETTINGS_NAV.find((e) => e.id === 'project-type')!.href;

type Copy = typeof en;

/** The Conversion card's control, in the room that is on screen. */
export const conversionControl = (page: Page, copy: Copy): Locator =>
  page
    .getByRole('main')
    .getByRole('button', { name: copy.settings.projectType.conversionCard.control });

export const conversionNotice = (page: Page, copy: Copy): Locator =>
  page.getByRole('dialog', { name: copy.settings.projectType.conversionNotice.title });

/** Open the Project type room, whose card offers the change. */
export async function openProjectTypeRoom(page: Page, copy: Copy): Promise<void> {
  await page.goto(PROJECT_TYPE_HREF);
  const { title, conversionCard } = copy.settings.projectType;
  await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
  const card = page.getByRole('region', { name: conversionCard.heading });
  await expect(card.getByText(conversionCard.line)).toBeVisible();
}

/** Press the card's control and read the notice's title, lede and five points, in order. */
export async function openConversionNotice(page: Page, copy: Copy): Promise<Locator> {
  await conversionControl(page, copy).click();
  const notice = conversionNotice(page, copy);
  const text = copy.settings.projectType.conversionNotice;
  await expect(notice.getByText(text.lede)).toBeVisible();
  await expect(notice.getByRole('listitem')).toHaveText([
    text.consequence1,
    text.consequence2,
    text.consequence3,
    text.consequence4,
    text.consequence5,
  ]);
  await expect(notice.getByRole('button', { name: text.cancel })).toBeEnabled();
  await expect(notice.getByRole('button', { name: text.confirm })).toBeEnabled();
  return notice;
}

/** A press on the page outside the notice. */
export const pressScrim = (page: Page) => page.mouse.click(8, 8);

/**
 * Stand between the browser and the conversion's own request, so its pending and failed
 * states can be driven with no hook in the product:
 *
 *  - `hold`: the request waits, unanswered, until `release`;
 *  - `refuse`: it never reaches the server, and the browser is answered 500;
 *  - `lose-answer`: it reaches the server, which writes, and the browser is answered 500.
 *
 * Every Server Action is a POST to the page's own address, so the project's id in the body
 * is what tells this one apart (`authoritative-signal.ts`).
 */
export async function interceptConversion(
  page: Page,
  projectId: string,
  mode: 'hold' | 'refuse' | 'lose-answer',
) {
  let requests = 0;
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const isConversion = (request: Request) =>
    request.method() === 'POST' &&
    request.headers()['next-action'] !== undefined &&
    (request.postData() ?? '').includes(projectId);
  const atRoom = (url: URL) => url.pathname === PROJECT_TYPE_HREF;
  const answers: Promise<void>[] = [];
  const respond = async (route: Route) => {
    if (mode === 'hold') {
      await gate;
      return route.continue();
    }
    if (mode === 'lose-answer') expect((await route.fetch()).status()).toBe(200);
    return route.fulfill({ status: 500, contentType: 'text/plain', body: 'lost' });
  };
  const answer = (route: Route) => {
    if (!isConversion(route.request())) return route.fallback();
    requests += 1;
    const answered = respond(route);
    answers.push(answered);
    return answered;
  };
  await page.route(atRoom, answer);
  return {
    /** How many times the browser asked for the conversion while this stood in the way. */
    requests: () => requests,
    /** Let a held request through, and every later one reach the server. */
    release: async () => {
      open();
      // Unrouting takes over whatever is still held, so what was held goes first.
      await Promise.all(answers);
      await page.unroute(atRoom, answer);
    },
  };
}

/** The notice says the change could not be saved, and offers another try and a way out. */
export async function expectConversionError(page: Page, copy: Copy): Promise<void> {
  const notice = conversionNotice(page, copy);
  const text = copy.settings.projectType.conversionNotice;
  await expect(notice.getByRole('alert')).toHaveText(text.error);
  await expect(notice.getByRole('button', { name: text.retry })).toBeEnabled();
  await expect(notice.getByRole('button', { name: text.cancel })).toBeEnabled();
  await expect(notice.getByRole('button', { name: text.confirm })).toHaveCount(0);
}

/** The notice says the project is regular now, and offers its settings. */
export async function expectConversionDone(page: Page, copy: Copy): Promise<void> {
  const notice = conversionNotice(page, copy);
  const text = copy.settings.projectType.conversionNotice;
  await expect(notice.getByText(text.done)).toBeVisible();
  await expect(notice.getByRole('button', { name: text.goToSettings })).toBeEnabled();
  await expect(notice.getByRole('alert')).toHaveCount(0);
}

export const settingsRail = (page: Page, copy: Copy): Locator =>
  page.getByRole('navigation', { name: copy.settings.nav.eyebrow });

/**
 * Open every room the project settings rail offers, one by one: none of them carries the
 * conversion. Returns the rooms it opened.
 */
export async function expectNoRoomConverts(page: Page, copy: Copy): Promise<string[]> {
  const links = settingsRail(page, copy).getByRole('link');
  await expect(links.first()).toBeVisible();
  const hrefs = await links.evaluateAll((all) => all.map((a) => a.getAttribute('href') ?? ''));
  const rooms = [...new Set(hrefs)].filter(
    (href) => href === PROJECT_SETTINGS_ROOT || href.startsWith(`${PROJECT_SETTINGS_ROOT}/`),
  );
  for (const room of rooms) {
    await page.goto(room);
    await expect(settingsRail(page, copy).locator(`a[href="${room}"]`)).toBeVisible();
    await expect(page.getByRole('main').getByRole('heading').first()).toBeVisible();
    await expect(conversionControl(page, copy)).toHaveCount(0);
  }
  return rooms;
}

export const storedKind = async (projectId: string) =>
  (await adminDb.project.findUniqueOrThrow({ where: { id: projectId } })).kind;

/** Everything a conversion may not touch, whole rows, beside the project row it may. */
export async function conversionRecords(projectId: string) {
  const byProject = { where: { projectId }, orderBy: { id: 'asc' as const } };
  const [project, memberships, repositories, builds, applications, plans, items, jobs] =
    await Promise.all([
      adminDb.project.findUniqueOrThrow({ where: { id: projectId } }),
      adminDb.projectMembership.findMany(byProject),
      adminDb.projectRepo.findMany(byProject),
      adminDb.buildRecord.findMany(byProject),
      adminDb.hostedApplication.findMany(byProject),
      adminDb.plan.count({ where: { projectId } }),
      adminDb.workItem.count({ where: { projectId } }),
      adminDb.generationJob.count({ where: { projectId } }),
    ]);
  const { kind, updatedAt: _updatedAt, ...projectColumns } = project;
  return {
    kind,
    kept: { projectColumns, memberships, repositories, builds, applications, plans, items, jobs },
  };
}
