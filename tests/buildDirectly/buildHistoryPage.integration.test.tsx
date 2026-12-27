// MOTIR-13586 — the Build history page over rows the shipped writers left in real Postgres,
// rendered to HTML in both languages, and the next-page action beside it.
//
// Mocked, as `appsPages.integration.test.tsx` does: the session, the active project and
// the Next calls only a request can honour. The translator is the REAL catalogue, and an
// unresolved key throws.
import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDTO } from '@/lib/dto/projects';

class NotFound extends Error {}
interface Reader {
  userId: string;
  workspaceId: string;
  projectId: string;
  project: ProjectDTO;
}
const reader = vi.hoisted(() => ({ current: null as Reader | null }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: async () =>
    reader.current ? { user: { id: reader.current.userId, name: 'Reader' } } : null,
}));
vi.mock('@/lib/projects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/projects')>()),
  getActiveProject: async () => reader.current,
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock('next/navigation', async () => ({
  ...(await import('../helpers/serverPageHarness')).navigationHooks(),
  notFound: () => {
    throw new NotFound('NEXT_NOT_FOUND');
  },
}));
// The server half is translated from the REAL catalogue too, in the language being rendered.
const language = vi.hoisted(() => ({ current: 'en' as 'en' | 'zh' }));
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  const messages = {
    en: (await import('@/messages/en.json')).default,
    zh: (await import('@/messages/zh.json')).default,
  };
  return {
    getTranslations: async (namespace: string) =>
      createTranslator({
        locale: language.current,
        messages: messages[language.current],
        namespace: namespace as never,
      }),
  };
});

import BuildHistoryPage from '@/app/(authed)/apps/history/page';
import { BuildHistorySkeleton } from '@/app/(authed)/apps/history/_components/BuildHistorySkeleton';
import { readBuildHistoryPageAction } from '@/app/(authed)/apps/_actions';
import { db } from '@/lib/db';
import { directChangeService } from '@/lib/services/directChangeService';
import { projectsService } from '@/lib/services/projectsService';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { renderToHtml } from '../helpers/serverPageHarness';
import { seedBuildProject, type BuildOwner } from './buildProgressFixtures';
import { addMember, buildApp, seedChange, type BuiltApp } from './changeStartFixtures';

const CATALOGUES = { en, zh };
type Locale = keyof typeof CATALOGUES;

let regular: BuildOwner;
let mine: BuildOwner;
let app: BuiltApp;

beforeEach(async () => {
  await truncateAuthTables();
  vi.restoreAllMocks();
  regular = await makeWorkItemFixture({ name: 'Acme', identifier: 'REG' });
  mine = await seedBuildProject(regular, 'BLD');
  await open(mine);
  await adminDb.user.update({ where: { id: mine.ownerId }, data: { name: 'Dana Builder' } });
  // The history needs no stored key, and a key needs the encryption env this suite does not set.
  app = await buildApp(mine, { key: false });
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** Make `o`'s project the active one of `userId` (the owner unless named). */
async function open(o: BuildOwner, userId = o.ownerId) {
  await projectsService.setActiveProject({
    userId,
    workspaceId: o.workspaceId,
    projectId: o.projectId,
  });
  const project = await projectsService.getActiveProject(userId, o.workspaceId);
  reader.current = {
    userId,
    workspaceId: o.workspaceId,
    projectId: o.projectId,
    project: project!,
  };
}

const SCRIPT_END = '</script>';

/** The settled page's HTML in one language; a key the catalogue lacks fails the render. */
async function html(page: () => Promise<ReactNode>, locale: Locale = 'en'): Promise<string> {
  language.current = locale;
  const markup = await renderToHtml(
    <NextIntlClientProvider
      locale={locale}
      messages={CATALOGUES[locale]}
      timeZone="UTC"
      now={new Date()}
      onError={(error) => {
        throw error;
      }}
    >
      {await page()}
    </NextIntlClientProvider>,
  );
  const settled = markup.indexOf('<div hidden id="S:');
  const [first, ...scripts] = markup.slice(Math.max(0, settled)).split('<script');
  return [first, ...scripts.map((part) => part.slice(part.indexOf(SCRIPT_END) + SCRIPT_END.length))]
    .join('')
    .replaceAll('<!-- -->', '')
    .replaceAll('&#x27;', "'");
}
const historyPage = async (locale?: Locale) => html(() => BuildHistoryPage(), locale);
/** Each row's words, in the order drawn. */
const rows = (markup: string) =>
  [...markup.matchAll(/<li data-entry="(build|change)"[^>]*>([\s\S]*?)<\/li>/g)].map(
    ([, kind, body]) =>
      `${kind}: ${body!
        .replace(/<time[^>]*>[^<]*<\/time>/g, '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()}`,
  );

/** Changes of the app in the order asked, each a moment after the one before. */
async function seedHistory() {
  const scope = { workspaceId: app.workspaceId };
  const request = {
    workspaceId: app.workspaceId,
    projectId: app.projectId,
    projectRepositoryId: app.repositoryId,
    requestedByUserId: app.ownerId,
  };
  const failed = await seedChange(app, 'failed', 'Rename a screen.');
  await directChangeService.recordChangeCredits(failed.changeRecordId, 23, scope);
  const refused = await directChangeService.recordRefusedChange({
    ...request,
    changeText: 'Take payments.',
    refusalCode: 'no_credit',
  });
  const stopped = await seedChange(app, 'stopped_for_no_credit', 'Add a report.');
  await directChangeService.recordChangeCredits(stopped.changeRecordId, 18, scope);
  const running = await seedChange(app, 'running', 'Add a fee.');
  // Asked in this order, a second apart, so the read's order is not left to one clock tick.
  const ids = [failed.changeRecordId, refused.id, stopped.changeRecordId, running.changeRecordId];
  for (const [index, id] of ids.entries()) {
    await adminDb.directChange.update({
      where: { id },
      data: { createdAt: new Date(Date.UTC(2026, 11, 20, 9, 0, index)) },
    });
  }
}

describe('the Build history page over stored rows', () => {
  it('answers not-found for a regular project', async () => {
    await open(regular);
    await expect(BuildHistoryPage()).rejects.toBeInstanceOf(NotFound);
  });

  it('draws the page chrome and the first build alone before any change was asked for', async () => {
    const markup = await historyPage();
    const copy = en.apps.history;
    expect(/<h1[^>]*>([^<]*)<\/h1>/.exec(markup)?.[1]).toBe(copy.title);
    expect(markup).toContain(copy.breadcrumb);
    expect(markup).toContain(copy.description);
    expect(markup).toMatch(new RegExp(`<a[^>]*href="/apps"[^>]*>${copy.backToBuild}</a>`));
    expect(rows(markup)).toEqual([`build: Dana Builder ${copy.outcome.buildLive}`]);
    expect(markup).toContain(copy.emptyChanges);
    expect(markup).not.toContain(copy.empty);
    expect(markup).not.toContain(copy.showMore);
  });

  it.each(['en', 'zh'] as const)(
    'lists every change newest first with who, what, the outcome and the cost (%s)',
    async (locale) => {
      await seedHistory();
      const markup = await historyPage(locale);
      const copy = CATALOGUES[locale].apps.history;
      const credits = (count: number) => copy.credits.replace('{count}', String(count));
      expect(rows(markup)).toEqual([
        // Running: no outcome is claimed and no cost is known yet.
        'change: Add a fee. Dana Builder',
        `change: Add a report. Dana Builder ${credits(18)} ${copy.outcome.stopped}`,
        // A refused request spent nothing, and says so.
        `change: Take payments. Dana Builder ${credits(0)} ${copy.outcome.refused}`,
        `change: Rename a screen. Dana Builder ${credits(23)} ${copy.outcome.failed}`,
        `build: Dana Builder ${copy.outcome.buildLive}`,
      ]);
      expect(/<h1[^>]*>([^<]*)<\/h1>/.exec(markup)?.[1]).toBe(copy.title);
      expect(markup).toContain(copy.endOfList);
      expect(markup).toContain(copy.listLabel);
      expect(markup).toMatch(
        /<time dateTime="2026-12-20T09:00:03.000Z"|<time dateTime="2026-12-20T09:00:03.000Z"/i,
      );
      // A history is a place to look things up: nothing in it asks for a change.
      expect(markup).not.toMatch(/<textarea|structure|plan card/i);
    },
  );

  it.each(['en', 'zh'] as const)(
    'shows the loading state under aria-busy while the read is out (%s)',
    async (locale) => {
      const markup = await html(() => BuildHistorySkeleton(), locale);
      const copy = CATALOGUES[locale].apps.history;
      expect(markup).toMatch(/data-testid="build-history-page"[^>]*aria-busy="true"/);
      expect(markup).toMatch(
        new RegExp(`role="status"[^>]*>\\s*<span[^>]*>${copy.loading}</span>`),
      );
      expect(markup).not.toContain(copy.empty);
      expect(markup).not.toContain('animate-');
      expect(rows(markup)).toHaveLength(0);
    },
  );

  it('reads the same page for a member who may not deploy', async () => {
    await seedHistory();
    await open(mine, await addMember(mine));
    expect(rows(await historyPage())).toHaveLength(5);
  });

  it('draws the read error, never the empty list, when the read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(directChangeService, 'listChangeHistory').mockRejectedValue(new Error('down'));
    const markup = await historyPage();
    expect(markup).toContain(en.apps.history.loadError.title);
    expect(markup).toContain(en.apps.history.loadError.retry);
    expect(markup).not.toContain(en.apps.history.empty);
    expect(markup).not.toContain(en.apps.history.emptyChanges);
    expect(rows(markup)).toHaveLength(0);
  });
});

describe('the next page of the history', () => {
  it('pages by the cursor alone, for the active project', async () => {
    await seedHistory();
    const paged = vi.spyOn(directChangeService, 'listChangeHistory');
    const first = await directChangeService.listChangeHistory(
      app.projectId,
      { workspaceId: app.workspaceId },
      { pageSize: 2 },
    );
    expect(first.hasMore).toBe(true);
    const next = await readBuildHistoryPageAction(first.nextCursor);
    expect(paged).toHaveBeenLastCalledWith(
      app.projectId,
      { workspaceId: app.workspaceId },
      { cursor: first.nextCursor },
    );
    if (!next.ok) throw new Error(`refused: ${next.code}`);
    expect(next.page.entries.map((entry) => entry.changeText)).toEqual([
      'Take payments.',
      'Rename a screen.',
      null,
    ]);
    expect(next.page.hasMore).toBe(false);
  });

  it('is open to a member who may not deploy', async () => {
    await open(mine, await addMember(mine));
    const answer = await readBuildHistoryPageAction(null);
    expect(answer.ok).toBe(true);
  });

  it('answers a typed failure for a regular project, with no active project, and when the read fails', async () => {
    const read = vi.spyOn(directChangeService, 'listChangeHistory');
    await open(regular);
    expect(await readBuildHistoryPageAction(null)).toEqual({
      ok: false,
      code: 'NOT_BUILD_DIRECTLY',
    });
    reader.current = null;
    expect(await readBuildHistoryPageAction(null)).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(read).not.toHaveBeenCalled();

    await open(mine);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    read.mockRejectedValue(new Error('down'));
    expect(await readBuildHistoryPageAction(null)).toEqual({ ok: false, code: 'FAILED' });
  });
});
