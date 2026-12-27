// @vitest-environment happy-dom
// MOTIR-13363 — the Apps settings room as a whole (Story MOTIR-13080), over real Postgres:
// the read, the route, the page and its states, the registry entry, the Show more island
// driven through the real route handler, and the two neighbouring rooms.
//
// Stubbed: only what a request supplies — the session, the active project, the request's
// workspace, and the Next calls only a request can honour. The translator is the REAL
// catalogue in both languages, and a key it lacks throws. The read is never stubbed: the
// slow read is a lock on the build records, and the failed read is that waiting statement
// cancelled at the database.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ProjectDTO } from '@/lib/dto/projects';

class NotFound extends Error {}
class Redirect extends Error {
  constructor(readonly to: string) {
    super(`REDIRECT:${to}`);
  }
}
interface Reader {
  userId: string;
  workspaceId: string;
  projectId: string;
  project: ProjectDTO;
}
const request = vi.hoisted(() => ({
  reader: null as Reader | null,
  signedIn: true,
  locale: 'en' as 'en' | 'zh',
  refreshes: 0,
  pushes: 0,
}));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: async () =>
    request.reader && request.signedIn
      ? { user: { id: request.reader.userId, name: 'Reader' } }
      : null,
}));
vi.mock('@/lib/projects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/projects')>()),
  getActiveProject: async () => request.reader,
}));
vi.mock('@/lib/workspaces', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workspaces')>()),
  getWorkspaceContext: async () =>
    request.reader && request.signedIn
      ? { userId: request.reader.userId, workspaceId: request.reader.workspaceId }
      : null,
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: () => undefined,
    getAll: () => [],
    has: () => false,
    set: () => undefined,
  }),
}));
vi.mock('next/navigation', async () => ({
  ...(await import('../helpers/serverPageHarness')).navigationHooks(),
  useRouter: () => ({
    push: () => void (request.pushes += 1),
    replace: () => void (request.pushes += 1),
    refresh: () => void (request.refreshes += 1),
    back: () => undefined,
    forward: () => undefined,
    prefetch: () => undefined,
  }),
  notFound: () => {
    throw new NotFound('NEXT_NOT_FOUND');
  },
  redirect: (to: string) => {
    throw new Redirect(to);
  },
}));
vi.mock('next-intl/server', async () => {
  const { createFormatter, createTranslator } = await import('next-intl');
  const catalogues = {
    en: (await import('@/messages/en.json')).default,
    zh: (await import('@/messages/zh.json')).default,
  };
  return {
    getLocale: async () => request.locale,
    getFormatter: async () => createFormatter({ locale: request.locale, timeZone: 'UTC' }),
    getTranslations: async (namespace?: string) =>
      createTranslator({
        locale: request.locale,
        messages: catalogues[request.locale],
        namespace,
        onError: (error: unknown) => {
          throw error;
        },
      } as never),
  };
});

import { GET } from '@/app/api/projects/[key]/apps/route';
import AppsNotFound from '@/app/(authed)/settings/project/apps/not-found';
import AppsPage from '@/app/(authed)/settings/project/apps/page';
import { ShowMoreApps } from '@/app/(authed)/settings/project/apps/_components/ShowMoreApps';
import ProductionPage from '@/app/(authed)/settings/project/production/page';
import RepositoriesPage from '@/app/(authed)/settings/project/repositories/page';
import { resolveSettingsRefusal } from '@/app/(authed)/settings/project/_guard';
import { db } from '@/lib/db';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { PRODUCTION_ROOM_HREF, REPOSITORIES_ROOM_HREF } from '@/lib/hosting/productionRoom';
import { ONBOARDING_ENTRY_PATH } from '@/lib/navigation/landing';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import { SEED_SOURCE_ORGANIZATION } from '@/lib/projectRepos/vocabulary';
import { APPS_ROOM_PAGE_SIZE, appsRoomService } from '@/lib/services/appsRoomService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { projectsService } from '@/lib/services/projectsService';
import { workspacesService } from '@/lib/services/workspacesService';
import {
  isSettingsEntryActive,
  PROJECT_SETTINGS_NAV,
  PROJECT_SETTINGS_ROOT,
  PROJECT_SETTINGS_ROUTE_PATHS,
  visibleSettingsNav,
} from '@/lib/settings/projectSettingsNav';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import {
  countRows,
  seedBuild,
  seedBuildProject,
  seedJob,
  seedRepository,
  type BuildOwner,
} from '../buildDirectly/buildProgressFixtures';
import { createTestUser } from '../fixtures';
import { createTestProject } from '../fixtures/projectFixtures';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { setProjectAccess } from '../helpers/projectAccess';
import { renderFirstFlush, renderToHtml } from '../helpers/serverPageHarness';

const CATALOGUES = { en, zh };
type Locale = keyof typeof CATALOGUES;
const APPS_ROOM_HREF = '/settings/project/apps';
const KEY = 'ALP';

let mine: WorkItemFixture;
let sibling: BuildOwner;

beforeEach(async () => {
  await truncateAuthTables();
  request.signedIn = true;
  request.locale = 'en';
  request.refreshes = 0;
  request.pushes = 0;
  mine = await makeWorkItemFixture({ name: 'Alpha', identifier: KEY });
  const other = await createTestProject({
    workspaceId: mine.workspaceId,
    actorUserId: mine.ownerId,
    identifier: 'SIB',
  });
  sibling = { ...mine, projectId: other.id };
  await open(mine);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** Make `o`'s project the active one of `userId` (the owner unless named). */
async function open(o: BuildOwner, userId: string = o.ownerId) {
  if (userId === o.ownerId) {
    await projectsService.setActiveProject({
      userId,
      workspaceId: o.workspaceId,
      projectId: o.projectId,
    });
  }
  const project = await adminDb.project.findUniqueOrThrow({ where: { id: o.projectId } });
  request.reader = {
    userId,
    workspaceId: o.workspaceId,
    projectId: o.projectId,
    project: {
      id: project.id,
      identifier: project.identifier,
      name: project.name,
      kind: project.kind,
    } as ProjectDTO,
  };
}

const actorOf = (o: BuildOwner) => ({ userId: o.ownerId, workspaceId: o.workspaceId });
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));

/** A running app: a launched record whose generation job succeeded. */
async function runningApp(
  o: BuildOwner,
  input: { createdAt?: Date; id?: string; repositoryId?: string | null } = {},
): Promise<string> {
  const repositoryId =
    input.repositoryId === undefined ? await seedRepository(o) : input.repositoryId;
  const generationJobId = await seedJob(o, {
    status: 'succeeded',
    ...(repositoryId ? { repositoryId } : {}),
  });
  return seedBuild(o, {
    generationJobId,
    repositoryId,
    outcome: 'launched',
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    ...(input.id ? { id: input.id } : {}),
  });
}

/** `count` running apps a minute apart; the ids, newest first (the read's order). */
async function runningApps(o: BuildOwner, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push(await runningApp(o, { createdAt: at(i) }));
  return ids.reverse();
}

/** Records that are not running apps: still generating, failed, stopped, not launched. */
async function notRunning(o: BuildOwner): Promise<void> {
  await seedBuild(o, {
    generationJobId: await seedJob(o, { status: 'running' }),
    outcome: 'launching',
  });
  await seedBuild(o, {
    generationJobId: await seedJob(o, { status: 'failed' }),
    outcome: 'failed',
  });
  await seedBuild(o, {
    generationJobId: await seedJob(o, { status: 'stopped_for_no_credit' }),
    outcome: 'launched',
  });
  await seedBuild(o, {
    generationJobId: await seedJob(o, { status: 'queued' }),
    outcome: 'launched',
  });
}

/** A workspace member who holds no role on `o`'s project, which only its members may open. */
async function memberWithoutBrowse(o: BuildOwner): Promise<string> {
  await setProjectAccess(adminDb, o.projectId, 'members');
  const member = await createTestUser();
  await workspacesService.addMember({ userId: member.id, workspaceId: o.workspaceId });
  return member.id;
}

function inLocale(node: ReactNode, locale: Locale): ReactNode {
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={CATALOGUES[locale]}
      timeZone="UTC"
      now={new Date()}
      onError={(error) => {
        throw error;
      }}
    >
      {node}
    </NextIntlClientProvider>
  );
}

const SCRIPT_END = '</script>';

/** The settled part of a streamed response: what replaced the fallback, scripts removed. */
function settledOf(markup: string): string {
  const settled = markup.indexOf('<div hidden id="S:');
  const [first, ...scripts] = markup.slice(Math.max(0, settled)).split('<script');
  return [first, ...scripts.map((part) => part.slice(part.indexOf(SCRIPT_END) + SCRIPT_END.length))]
    .join('')
    .replaceAll('<!-- -->', '');
}

/** Parse markup into a detached tree, so assertions read elements rather than strings. */
function tree(markup: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = markup;
  return host;
}

/** The room page, rendered whole in one language. */
async function room(locale: Locale = 'en'): Promise<{ markup: string; settled: HTMLElement }> {
  request.locale = locale;
  const markup = await renderToHtml(inLocale(await AppsPage(), locale));
  return { markup, settled: tree(settledOf(markup)) };
}

const hrefs = (root: ParentNode): string[] =>
  [...root.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '');
const rowsOf = (root: ParentNode): Element[] => [
  ...root.querySelectorAll('[data-testid="apps-row"]'),
];

/** Call the real route handler as the browser would. */
function callRoute(key: string, cursor?: string): Promise<Response> {
  const url = new URL(`http://localhost/api/projects/${encodeURIComponent(key)}/apps`);
  if (cursor !== undefined) url.searchParams.set('cursor', cursor);
  return GET(new Request(url), { params: Promise.resolve({ key }) });
}

/** Run `during` while a lock on the build records holds every read of them open. */
async function whileBuildRecordsLocked<T>(
  during: (lock: {
    /** Wait until a statement is waiting on the lock; answers its backend pid. */
    waiter: () => Promise<number>;
    cancel: (pid: number) => Promise<void>;
  }) => Promise<T>,
): Promise<T> {
  return adminDb.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE build_record IN ACCESS EXCLUSIVE MODE');
      const waiter = async (): Promise<number> => {
        for (let attempt = 0; attempt < 400; attempt++) {
          // Read from the lock table: the waiting backend's statement text is not reliable.
          // Every worker's database gives this table the same oid, so match the database too.
          const waiting = await tx.$queryRawUnsafe<{ pid: number }[]>(
            `SELECT pid FROM pg_locks
              WHERE NOT granted AND relation = 'build_record'::regclass
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                AND pid <> pg_backend_pid()`,
          );
          if (waiting.length > 0) return waiting[0]!.pid;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error('No statement ever waited on the build records');
      };
      const cancel = async (pid: number): Promise<void> => {
        await tx.$queryRawUnsafe(`SELECT pg_cancel_backend(${pid})`);
      };
      return during({ waiter, cancel });
    },
    { timeout: 30_000, maxWait: 10_000 },
  );
}

describe('the read', () => {
  it('lists the project’s running apps, newest first by creation time then id', async () => {
    const repositoryId = await seedRepository(mine);
    const repository = await adminDb.projectRepo.findUniqueOrThrow({ where: { id: repositoryId } });
    const oldest = await runningApp(mine, { createdAt: at(1), repositoryId });
    // Two records of one creation time, told apart by id alone.
    await runningApp(mine, { id: 'app-a', createdAt: at(2) });
    await runningApp(mine, { id: 'app-b', createdAt: at(2) });

    const before = await countRows();
    const page = await appsRoomService.listRunningApps(mine.projectId, actorOf(mine));
    expect(page.apps.map((app) => app.id)).toEqual(['app-b', 'app-a', oldest]);
    expect(page.nextCursor).toBeNull();
    for (const app of page.apps) expect(app.href).toBe(builtAppPageHref(app.id));
    expect(page.apps[2]).toEqual({
      id: oldest,
      name: repository.name,
      href: builtAppPageHref(oldest),
    });
    expect(await appsRoomService.listRunningApps(mine.projectId, actorOf(mine))).toEqual(page);
    expect(await countRows()).toEqual(before);
  });

  it('leaves out a record that is still generating, failed, stopped or not launched', async () => {
    await notRunning(mine);
    const before = await countRows();
    expect(await appsRoomService.listRunningApps(mine.projectId, actorOf(mine))).toEqual({
      apps: [],
      nextCursor: null,
    });

    const running = await runningApp(mine);
    const { apps } = await appsRoomService.listRunningApps(mine.projectId, actorOf(mine));
    expect(apps.map((app) => app.id)).toEqual([running]);
    expect((await countRows()).builds).toBe(before.builds! + 1);
  });

  it('never returns another project’s app', async () => {
    const own = await runningApp(mine);
    const theirs = await runningApp(sibling);
    const before = await countRows();

    const first = await appsRoomService.listRunningApps(mine.projectId, actorOf(mine));
    expect(first.apps.map((app) => app.id)).toEqual([own]);
    const second = await appsRoomService.listRunningApps(sibling.projectId, actorOf(sibling));
    expect(second.apps.map((app) => app.id)).toEqual([theirs]);
    expect(await countRows()).toEqual(before);
  });

  it('walks a page at a time to the last page, dropping and repeating nothing', async () => {
    const expected = await runningApps(mine, APPS_ROOM_PAGE_SIZE + 3);
    const before = await countRows();

    const first = await appsRoomService.listRunningAppsPage(KEY, null, actorOf(mine));
    expect(first.apps).toHaveLength(APPS_ROOM_PAGE_SIZE);
    expect(first.nextCursor).not.toBeNull();
    expect(await appsRoomService.listRunningApps(mine.projectId, actorOf(mine))).toEqual(first);

    const last = await appsRoomService.listRunningAppsPage(KEY, first.nextCursor, actorOf(mine));
    expect(last.apps).toHaveLength(3);
    expect(last.nextCursor).toBeNull();
    expect([...first.apps, ...last.apps].map((app) => app.id)).toEqual(expected);
    expect(await countRows()).toEqual(before);
  });

  it('claims no next page when the apps fill exactly one', async () => {
    const expected = await runningApps(mine, APPS_ROOM_PAGE_SIZE);
    const page = await appsRoomService.listRunningApps(mine.projectId, actorOf(mine));
    expect(page.apps.map((app) => app.id)).toEqual(expected);
    expect(page.nextCursor).toBeNull();
  });

  it('names an app after its repository, and after its project when it has none', async () => {
    const repositoryId = await seedRepository(mine);
    const repository = await adminDb.projectRepo.findUniqueOrThrow({ where: { id: repositoryId } });
    expect(repository.name).not.toBe(mine.project.name);
    const withRepository = await runningApp(mine, { createdAt: at(2), repositoryId });
    const without = await runningApp(mine, { createdAt: at(1), repositoryId: null });

    const { apps } = await appsRoomService.listRunningApps(mine.projectId, actorOf(mine));
    expect(apps).toEqual([
      { id: withRepository, name: repository.name, href: builtAppPageHref(withRepository) },
      { id: without, name: mine.project.name, href: builtAppPageHref(without) },
    ]);
  });

  it('refuses a caller who cannot browse the project', async () => {
    await runningApp(mine);
    const memberId = await memberWithoutBrowse(mine);
    const actor = { userId: memberId, workspaceId: mine.workspaceId };
    const held = await projectAccessService.getPermissions(mine.projectId, actor);
    expect(held.has('project:browse')).toBe(false);

    const before = await countRows();
    await expect(appsRoomService.listRunningApps(mine.projectId, actor)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
    await expect(appsRoomService.listRunningAppsPage(KEY, null, actor)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
    expect(await countRows()).toEqual(before);
  });
});

describe('the route', () => {
  it('answers 401 with no session and reads no app', async () => {
    await runningApp(mine);
    request.signedIn = false;
    const response = await callRoute(KEY);
    expect(response.status).toBe(401);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.code).toBe('UNAUTHENTICATED');
    expect(body).not.toHaveProperty('apps');
  });

  it('answers each page as private JSON, the last one with no next cursor', async () => {
    const expected = await runningApps(mine, APPS_ROOM_PAGE_SIZE * 2 + 1);
    const before = await countRows();

    const walked: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const response = await callRoute(KEY, cursor);
      expect(response.status).toBe(200);
      const cache = response.headers.get('cache-control') ?? '';
      expect(cache).toContain('private');
      expect(cache).toContain('no-store');
      const body = (await response.json()) as {
        apps: { id: string; name: string; href: string }[];
        nextCursor: string | null;
      };
      expect(Object.keys(body).sort()).toEqual(['apps', 'nextCursor']);
      for (const app of body.apps) {
        expect(Object.keys(app).sort()).toEqual(['href', 'id', 'name']);
        expect(app.href).toBe(builtAppPageHref(app.id));
      }
      walked.push(...body.apps.map((app) => app.id));
      if (page < 2) {
        expect(body.apps).toHaveLength(APPS_ROOM_PAGE_SIZE);
        expect(body.nextCursor).toEqual(expect.any(String));
        cursor = body.nextCursor!;
      } else {
        expect(body.nextCursor).toBeNull();
      }
    }
    expect(walked).toEqual(expected);
    expect(await countRows()).toEqual(before);
  });

  it('answers a 4xx with no list for an unknown key, a non-browser and a bad cursor', async () => {
    await runningApp(mine);
    const refusals: Response[] = [await callRoute('NOPE'), await callRoute(KEY, 'not-a-cursor')];

    const memberId = await memberWithoutBrowse(mine);
    await open(mine, memberId);
    refusals.push(await callRoute(KEY));

    for (const response of refusals) {
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      expect(await response.json()).not.toHaveProperty('apps');
    }
    // The same route still answers a person who can browse.
    await open(mine);
    expect((await callRoute(KEY)).status).toBe(200);
  });

  it('holds no database client of its own', () => {
    const source = readFileSync(
      path.join(process.cwd(), 'app/api/projects/[key]/apps/route.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/@\/lib\/db|@\/generated\/prisma|@prisma\/client/);
    expect(source).not.toMatch(/\$transaction|\$queryRaw|\$executeRaw|withWorkspaceContext/);
    expect(source).not.toMatch(/\b(?:db|tx|prisma)\.\w+\.\w+\(/);
    expect(source).toContain('appsRoomService.listRunningAppsPage');
  });
});

describe('the room', () => {
  it.each(['en', 'zh'] as const)(
    'lists each running app with one Open app link (%s)',
    async (locale) => {
      const second = await runningApp(mine, { createdAt: at(1) });
      const first = await runningApp(mine, { createdAt: at(2) });
      await notRunning(mine);
      await runningApp(sibling);
      const names = new Map(
        (await appsRoomService.listRunningApps(mine.projectId, actorOf(mine))).apps.map((app) => [
          app.id,
          app.name,
        ]),
      );
      const before = await countRows();
      const copy = CATALOGUES[locale].settings.apps;

      const { markup, settled } = await room(locale);
      const all = tree(markup);
      expect(all.querySelector('h1')?.textContent).toBe(copy.title);
      expect(markup).toContain(copy.lede);

      const list = settled.querySelector('[data-testid="apps-list"]')!;
      expect(list.tagName).toBe('UL');
      expect(list.getAttribute('aria-label')).toBe(copy.list.label);
      const rows = rowsOf(list);
      expect(rows.map((row) => row.tagName)).toEqual(['LI', 'LI']);
      expect(list.children).toHaveLength(2);

      [first, second].forEach((id, index) => {
        const row = rows[index]!;
        const name = names.get(id)!;
        const controls = row.querySelectorAll('a, button, input, select, summary, [role="button"]');
        expect(controls).toHaveLength(1);
        const link = controls[0]!;
        expect(link.tagName).toBe('A');
        expect(link.getAttribute('href')).toBe(builtAppPageHref(id));
        expect(link.getAttribute('aria-label')).toBe(copy.row.openAria.replace('{name}', name));
        expect(link.getAttribute('aria-label')).toContain(name);
        expect(link.textContent).toBe(copy.row.open);
        // The name is the row's own text, outside the link.
        expect(row.textContent).toContain(name);
        expect(link.textContent).not.toContain(name);
      });

      expect(settled.querySelector('[data-testid="apps-show-more"]')).toBeNull();
      expect(settled.querySelector('[data-testid="apps-empty"]')).toBeNull();
      expect(settled.querySelector('[data-testid="apps-read-error"]')).toBeNull();
      for (const href of hrefs(all)) {
        expect(href.startsWith(REPOSITORIES_ROOM_HREF)).toBe(false);
        expect(href).not.toMatch(/repositor/i);
      }
      expect(markup).not.toMatch(/prototype/i);
      expect(markup).not.toContain('MVP');
      expect(markup).not.toMatch(/internal tool/i);
      expect(markup).not.toContain('内部工具');
      expect(await countRows()).toEqual(before);
    },
  );

  it.each(['en', 'zh'] as const)('shows No apps yet with its one action (%s)', async (locale) => {
    await seedRepository(mine);
    await notRunning(mine);
    const copy = CATALOGUES[locale].settings.apps;

    const { settled } = await room(locale);
    const empty = settled.querySelector('[data-testid="apps-empty"]')!;
    expect(empty.querySelector('h2')?.textContent).toBe(copy.empty.title);
    expect(empty.textContent).toContain(copy.empty.body);
    const controls = empty.querySelectorAll('a, button');
    expect(controls).toHaveLength(1);
    expect(controls[0]!.getAttribute('href')).toBe(ONBOARDING_ENTRY_PATH);
    expect(controls[0]!.textContent).toBe(copy.empty.action);

    expect(rowsOf(settled)).toHaveLength(0);
    expect(settled.querySelector('[data-testid="apps-list"]')).toBeNull();
    expect(settled.querySelector('[data-testid="apps-show-more"]')).toBeNull();
    expect(settled.querySelector('[data-testid="apps-read-error"]')).toBeNull();
  });

  it('shows the Show more control only when the read names another page', async () => {
    await runningApps(mine, APPS_ROOM_PAGE_SIZE + 1);
    const { settled } = await room();
    expect(rowsOf(settled)).toHaveLength(APPS_ROOM_PAGE_SIZE);
    const more = settled.querySelectorAll('[data-testid="apps-show-more"]');
    expect(more).toHaveLength(1);
    expect(more[0]!.tagName).toBe('BUTTON');
    expect(more[0]!.textContent).toBe(en.settings.apps.showMore);
  });

  it('flushes the header and the loading frame while the read is held open', async () => {
    const [newest] = await runningApps(mine, 2);
    request.locale = 'en';

    const flush = await whileBuildRecordsLocked(async ({ waiter }) => {
      const first = await renderFirstFlush(inLocale(await AppsPage(), 'en'));
      const shell = tree(first.shell);
      expect(shell.querySelector('h1')?.textContent).toBe(en.settings.apps.title);
      const loading = shell.querySelector('[data-testid="apps-loading"]')!;
      expect(loading.getAttribute('aria-busy')).toBe('true');
      expect(loading.querySelector('[role="status"]')?.textContent).toBe(
        en.settings.apps.loading.status,
      );
      expect(loading.querySelector('[data-testid="settings-pane-frame"]')).not.toBeNull();
      expect(rowsOf(shell)).toHaveLength(0);
      expect(shell.querySelector('[data-testid="apps-empty"]')).toBeNull();
      expect(shell.querySelector('[data-testid="apps-read-error"]')).toBeNull();
      // The read was issued and is waiting on the database, not skipped.
      await waiter();
      return first;
    });

    const settled = tree(settledOf(await flush.complete()));
    const rows = rowsOf(settled);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector('a')?.getAttribute('href')).toBe(builtAppPageHref(newest!));
  });

  it.each(['en', 'zh'] as const)(
    'shows the read error, never the empty state, when the read fails (%s)',
    async (locale) => {
      await runningApps(mine, 2);
      request.locale = locale;
      const copy = CATALOGUES[locale].settings.apps;

      const markup = await whileBuildRecordsLocked(async ({ waiter, cancel }) => {
        const rendering = renderToHtml(inLocale(await AppsPage(), locale));
        rendering.catch(() => undefined);
        await cancel(await waiter());
        return rendering;
      });

      const settled = tree(settledOf(markup));
      const failure = settled.querySelector('[data-testid="apps-read-error"]')!;
      expect(failure.textContent).toContain(copy.error.title);
      expect(failure.textContent).toContain(copy.error.body);
      const retry = failure.querySelectorAll('button');
      expect(retry).toHaveLength(1);
      expect(retry[0]!.textContent).toBe(copy.error.retry);
      expect(
        failure.closest('[role="alert"]') ?? failure.querySelector('[role="alert"]'),
      ).not.toBeNull();

      expect(rowsOf(settled)).toHaveLength(0);
      expect(settled.querySelector('[data-testid="apps-empty"]')).toBeNull();
      expect(tree(markup).querySelector('h1')?.textContent).toBe(copy.title);
    },
  );

  it('answers not-found for a project holding no repository Motir hosts', async () => {
    const brought = await projectRepoSetService.addRow(
      mine.projectId,
      { role: 'api', name: 'their-api' },
      mine.ctx,
    );
    await adminDb.projectRepo.update({
      where: { id: brought.id },
      data: { seedSource: SEED_SOURCE_ORGANIZATION },
    });
    await expect(AppsPage()).rejects.toBeInstanceOf(NotFound);

    // A project with no repository row at all reads the same.
    await open(sibling);
    await expect(AppsPage()).rejects.toBeInstanceOf(NotFound);
  });

  it('answers not-found in a build-directly project, before anything streams', async () => {
    const direct = await seedBuildProject(mine, 'BLD');
    await runningApp(direct);
    await open(direct);
    await expect(AppsPage()).rejects.toBeInstanceOf(NotFound);
  });

  it.each(['en', 'zh'] as const)(
    'draws the not-found state with its way back (%s)',
    async (locale) => {
      request.locale = locale;
      const copy = CATALOGUES[locale].settings.apps;
      const markup = await renderToHtml(inLocale(await AppsNotFound(), locale));
      const all = tree(markup);
      expect(all.querySelector('h1')?.textContent).toBe(copy.title);
      const state = all.querySelector('[data-testid="apps-not-found"]')!;
      expect(state.textContent).toContain(copy.notFound.title);
      expect(state.textContent).toContain(copy.notFound.body);
      const links = state.querySelectorAll('a');
      expect(links).toHaveLength(1);
      expect(links[0]!.getAttribute('href')).toBe(PROJECT_SETTINGS_ROOT);
      expect(links[0]!.textContent).toBe(copy.notFound.back);
      expect(rowsOf(all)).toHaveLength(0);
      expect(markup).not.toMatch(/prototype/i);
    },
  );

  it('answers the guard’s refusal to a person who cannot browse, with no row', async () => {
    await runningApp(mine);
    const memberId = await memberWithoutBrowse(mine);
    await open(mine, memberId);

    const markup = await renderToHtml(inLocale(await AppsPage(), 'en'));
    const all = tree(markup);
    expect(markup).toContain(en.settings.noAccess.title);
    expect(markup).toContain(en.settings.noAccess.section.apps);
    expect(rowsOf(all)).toHaveLength(0);
    expect(all.querySelector('[data-testid="apps-list"]')).toBeNull();
    expect(all.querySelector('[data-testid="apps-empty"]')).toBeNull();
    expect(all.querySelector('[data-testid="apps-loading"]')).toBeNull();
  });

  it('redirects a visitor with no session to sign in', async () => {
    request.signedIn = false;
    await expect(AppsPage()).rejects.toMatchObject({ to: '/sign-in' });
  });
});

describe('the registry entry', () => {
  const entry = PROJECT_SETTINGS_NAV.find((e) => e.id === 'apps')!;

  it('pairs /settings/project/apps with one entry whose page exists', () => {
    expect(PROJECT_SETTINGS_ROUTE_PATHS.filter((href) => href === APPS_ROOM_HREF)).toHaveLength(1);
    expect(PROJECT_SETTINGS_NAV.filter((e) => e.href === APPS_ROOM_HREF)).toEqual([entry]);
    expect(PROJECT_SETTINGS_NAV.filter((e) => e.id === 'apps')).toHaveLength(1);
    expect(
      existsSync(path.join(process.cwd(), 'app/(authed)/settings/project/apps/page.tsx')),
    ).toBe(true);
    expect(
      existsSync(path.join(process.cwd(), 'app/(authed)/settings/project/apps/loading.tsx')),
    ).toBe(false);

    expect(entry.group).toBe('general');
    expect(entry.viewPermission).toBe('project:browse');
    const general = PROJECT_SETTINGS_NAV.filter((e) => e.group === 'general').map((e) => e.id);
    expect(general[general.indexOf('production') + 1]).toBe('apps');
    expect(isSettingsEntryActive(entry, APPS_ROOM_HREF)).toBe(true);
    for (const other of PROJECT_SETTINGS_NAV) {
      if (other.id !== 'apps') expect(isSettingsEntryActive(other, APPS_ROOM_HREF)).toBe(false);
    }
    expect(en.settings.nav.apps).toEqual(expect.any(String));
    expect(zh.settings.nav.apps).toEqual(expect.any(String));
  });

  it('is offered by the project’s own facts: a regular project holding a Motir repository', async () => {
    const facts = async (o: BuildOwner) => {
      const [held, rows, project] = await Promise.all([
        projectAccessService.getPermissions(o.projectId, actorOf(o)),
        projectRepoSetService.listByProject(o.projectId, actorOf(o)),
        adminDb.project.findUniqueOrThrow({ where: { id: o.projectId } }),
      ]);
      const { hasMotirRepository } = await import('@/lib/environmentConfig/motirRepositories');
      const offered = visibleSettingsNav(held, PROJECT_SETTINGS_NAV, {
        publicProjectsAvailable: false,
        motirRepositoriesPresent: hasMotirRepository(rows),
        projectKind: project.kind,
      }).map((e) => e.id);
      return { held, kind: project.kind, offered };
    };

    await seedRepository(mine);
    const regular = await facts(mine);
    expect(regular.offered[regular.offered.indexOf('production') + 1]).toBe('apps');
    expect(resolveSettingsRefusal('apps', regular.held, regular.kind)).toBeNull();

    // A regular project holding no repository Motir hosts.
    const bare = await facts(sibling);
    expect(bare.offered).not.toContain('apps');

    // A build-directly project, even one that holds a repository and a running app.
    const direct = await seedBuildProject(mine, 'BLD');
    await runningApp(direct);
    const built = await facts(direct);
    expect(built.offered).not.toContain('apps');
    expect(resolveSettingsRefusal('apps', built.held, built.kind)).toEqual({
      outcome: 'not_found',
    });

    // A regular-project actor without the browse key is refused by permission.
    const memberId = await memberWithoutBrowse(mine);
    const without = await projectAccessService.getPermissions(mine.projectId, {
      userId: memberId,
      workspaceId: mine.workspaceId,
    });
    expect(resolveSettingsRefusal('apps', without, 'regular')).toMatchObject({
      outcome: 'permission_refused',
      descriptionKey: 'noAccess.section.apps',
    });
    expect(
      visibleSettingsNav(without, PROJECT_SETTINGS_NAV, {
        publicProjectsAvailable: false,
        motirRepositoriesPresent: true,
        projectKind: 'regular',
      }).map((e) => e.id),
    ).not.toContain('apps');
  });
});

describe('Show more, through the real route', () => {
  /** Mount the island on the first page a real read produced; `fetch` reaches the real route. */
  async function mount() {
    const calls: { url: URL; method: string }[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      calls.push({ url, method: init?.method ?? 'GET' });
      const key = decodeURIComponent(url.pathname.split('/')[3]!);
      return GET(new Request(url, init), { params: Promise.resolve({ key }) });
    });
    const initialPage = await appsRoomService.listRunningApps(mine.projectId, actorOf(mine));
    const { render } = await import('@testing-library/react');
    render(inLocale(<ShowMoreApps projectKey={KEY} initialPage={initialPage} />, 'en'));
    return { calls, initialPage };
  }
  const shownHrefs = () =>
    screen.getAllByTestId('apps-row').map((row) => row.querySelector('a')!.getAttribute('href'));

  it('appends each next page in the read’s order and goes away on the last', async () => {
    const expected = await runningApps(mine, APPS_ROOM_PAGE_SIZE * 2 + 3);
    const before = await countRows();
    const { calls, initialPage } = await mount();
    expect(shownHrefs()).toEqual(expected.slice(0, APPS_ROOM_PAGE_SIZE).map(builtAppPageHref));

    fireEvent.click(screen.getByTestId('apps-show-more'));
    await waitFor(() => expect(shownHrefs()).toHaveLength(APPS_ROOM_PAGE_SIZE * 2));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url.pathname).toBe(`/api/projects/${KEY}/apps`);
    expect(calls[0]!.url.searchParams.get('cursor')).toBe(initialPage.nextCursor);
    expect(shownHrefs()).toEqual(expected.slice(0, APPS_ROOM_PAGE_SIZE * 2).map(builtAppPageHref));
    // Another page exists, so the control stays.
    expect(screen.getAllByTestId('apps-show-more')).toHaveLength(1);

    fireEvent.click(screen.getByTestId('apps-show-more'));
    await waitFor(() => expect(shownHrefs()).toHaveLength(expected.length));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url.searchParams.get('cursor')).not.toBe(initialPage.nextCursor);
    expect(shownHrefs()).toEqual(expected.map(builtAppPageHref));
    expect(new Set(shownHrefs()).size).toBe(expected.length);
    await waitFor(() => expect(screen.queryByTestId('apps-show-more')).toBeNull());

    expect(screen.queryByRole('alert')).toBeNull();
    expect(request.refreshes).toBe(0);
    expect(request.pushes).toBe(0);
    expect(await countRows()).toEqual(before);
  });

  it('keeps the rows and the control when the next page is refused, then recovers', async () => {
    const expected = await runningApps(mine, APPS_ROOM_PAGE_SIZE + 3);
    const { calls } = await mount();

    // The session ends, so the real route answers 401.
    request.signedIn = false;
    fireEvent.click(screen.getByTestId('apps-show-more'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(en.settings.apps.error.body);
    expect(shownHrefs()).toEqual(expected.slice(0, APPS_ROOM_PAGE_SIZE).map(builtAppPageHref));
    expect(screen.queryByTestId('apps-empty')).toBeNull();
    expect(screen.queryByText(en.settings.apps.empty.title)).toBeNull();
    const control = screen.getByTestId('apps-show-more') as HTMLButtonElement;
    await waitFor(() => expect(control.disabled).toBe(false));
    expect(request.refreshes).toBe(0);
    expect(request.pushes).toBe(0);

    // Signed in again, the same control asks for the same page.
    request.signedIn = true;
    fireEvent.click(control);
    await waitFor(() => expect(shownHrefs()).toEqual(expected.map(builtAppPageHref)));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url.href).toBe(calls[0]!.url.href);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('apps-show-more')).toBeNull();
  });
});

describe('the neighbouring rooms', () => {
  it('keep their addresses and registry entries', () => {
    expect(PRODUCTION_ROOM_HREF).toBe('/settings/project/production');
    expect(REPOSITORIES_ROOM_HREF).toBe('/settings/project/repositories');
    expect(PROJECT_SETTINGS_NAV.find((e) => e.id === 'production')?.href).toBe(
      PRODUCTION_ROOM_HREF,
    );
    expect(PROJECT_SETTINGS_NAV.find((e) => e.id === 'repositories')?.href).toBe(
      REPOSITORIES_ROOM_HREF,
    );
  });

  it('render their own headings with no link to the Apps room or to a built app', async () => {
    const id = await runningApp(mine);
    const pages: [string, () => Promise<ReactNode>][] = [
      [
        en.settings.production.title,
        () => ProductionPage({ searchParams: Promise.resolve({}) }) as Promise<ReactNode>,
      ],
      [
        en.repositoryTakeover.title,
        () => RepositoriesPage({ searchParams: Promise.resolve({}) }) as Promise<ReactNode>,
      ],
    ];
    for (const [heading, page] of pages) {
      // Rendered under the harness's own English provider, as their own suites do.
      const markup = await renderToHtml(await page());
      const all = tree(markup);
      expect(all.querySelector('h1')?.textContent).toBe(heading);
      for (const href of hrefs(all)) {
        expect(href.startsWith(APPS_ROOM_HREF)).toBe(false);
        expect(href).not.toBe(builtAppPageHref(id));
        expect(href.startsWith('/apps/')).toBe(false);
      }
    }
  });
});
