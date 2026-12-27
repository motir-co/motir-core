// @vitest-environment happy-dom
// MOTIR-13398 — `/expired`, Motir's page for an app it took down at its expiry. The page runs
// through its real route module and the real `i18n/request.ts`, so its language is the one
// order's answer; the host's resolution, the session and the request are the seams.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import { locales } from '@/lib/i18n/locales';
import { PublicAddressesUnavailableError } from '@/lib/publicAddresses/errors';
import { CHOOSE_PLAN_HREF } from '@/lib/settings/choosePlanHref';
import de from '@/messages/de.json';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';

const HOST = 'shop--acme.motir.site';

const request = vi.hoisted(() => ({
  saved: null as string | null,
  cookie: undefined as string | undefined,
  acceptLanguage: null as string | null,
}));
const { resolveHost, NotFound } = vi.hoisted(() => ({
  resolveHost: vi.fn(),
  NotFound: class PublicHostNotFoundError extends Error {},
}));

vi.mock('@/lib/services/publicAddressesService', () => ({
  PublicHostNotFoundError: NotFound,
  publicAddressesService: { resolveHost },
}));
vi.mock('@/lib/auth', () => ({
  getSession: async () => (request.saved ? { user: { locale: request.saved } } : null),
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: () => (request.cookie === undefined ? undefined : { value: request.cookie }),
  }),
  headers: async () => ({ get: () => request.acceptLanguage }),
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  return {
    getRequestConfig: (fn: unknown) => fn,
    getTranslations: async (namespace: string) => {
      const config = (await import('@/i18n/request')).default as unknown as () => Promise<object>;
      return createTranslator({ ...(await config()), namespace } as never);
    },
  };
});

const route = () => import('@/app/(auth)/expired/page');
type Query = Record<string, string | string[] | undefined>;

async function open(query: Query = { host: HOST }) {
  const { default: Page } = await route();
  return render((await Page({ searchParams: Promise.resolve(query) })) as ReactElement);
}

const expired = (keptForHours = 720) => ({
  kind: 'expired_application',
  workspace: { name: 'Acme' },
  keptForHours,
  pageUrl: `https://app.motir.co/expired?host=${HOST}`,
});

beforeAll(async () => {
  await route();
}, 180_000);

beforeEach(() => {
  Object.assign(request, { saved: null, cookie: undefined, acceptLanguage: null });
  resolveHost.mockReset().mockResolvedValue(expired());
});
afterEach(cleanup);

describe('the expired app page', () => {
  it('says whose app it was, how long it was kept, and the two ways on', async () => {
    const { container } = await open({ host: HOST, name: 'Evil', keptForHours: '1' });
    expect(resolveHost).toHaveBeenCalledExactlyOnceWith(HOST);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(en.expiredApp.heading);
    expect(container.textContent).toContain('Acme');
    expect(container.textContent).toContain(en.expiredApp.body.replace('{duration}', '30 days'));
    expect(container.textContent).not.toMatch(/Evil|prototype|\bMVP\b|repositor/i);
    expect(screen.getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual(
      [
        [en.expiredApp.startAgain, '/onboarding'],
        [en.expiredApp.choosePlan, CHOOSE_PLAN_HREF],
      ],
    );
  });

  it.each([
    [24, '1 day'],
    [1, '1 hour'],
    [36, '36 hours'],
    [719, '719 hours'],
  ])('%i hours reads %s, never rounded up to a day', async (hours, words) => {
    resolveHost.mockResolvedValue(expired(hours));
    const { container } = await open();
    expect(container.textContent).toContain(`was kept for ${words}.`);
  });

  it('is not indexed, and is titled in the reader’s language', async () => {
    request.acceptLanguage = 'zh-CN';
    expect(await (await route()).generateMetadata()).toEqual({
      title: zh.expiredApp.metaTitle,
      robots: { index: false, follow: false },
    });
  });
});

describe('where choosing a plan leads', () => {
  // MOTIR-13596: the app surface's keep-it action opened `/plans`, the planning Plans room,
  // while this page opened plan and billing. Both now read one constant, and neither source
  // writes a destination of its own.
  const SOURCES = [
    'app/(auth)/expired/page.tsx',
    'app/(authed)/settings/project/app/[appId]/_components/ExpiryBlock.tsx',
  ] as const;

  it('is plan and billing settings', () => {
    expect(CHOOSE_PLAN_HREF).toBe('/settings/organization/billing');
  });

  it.each(SOURCES)('%s reads the shared constant and writes no path of its own', (file) => {
    const source = readFileSync(join(process.cwd(), file), 'utf8');
    expect(source).toContain("import { CHOOSE_PLAN_HREF } from '@/lib/settings/choosePlanHref';");
    expect(source).toContain('href={CHOOSE_PLAN_HREF}');
    expect(source).not.toMatch(/['"`]\/(?:plans|settings\/organization\/billing)['"`]/);
  });
});

describe('a host that is not expired is Motir’s not-found', () => {
  it.each([
    ['a live app', { kind: 'application', workspace: { name: 'Acme' } }],
    ['nothing published', { kind: 'no_application', workspace: { name: 'Acme' } }],
    ['a members-only app', { kind: 'members_only_application', workspace: { name: 'Acme' } }],
  ])('%s', async (_label, answer) => {
    resolveHost.mockResolvedValue(answer);
    await expect(open()).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it.each([
    ['an unknown host', () => new NotFound()],
    ['a build with no public addresses', () => new PublicAddressesUnavailableError()],
  ])('%s', async (_label, error) => {
    resolveHost.mockRejectedValue(error());
    await expect(open()).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('no host, or more than one, asks nothing', async () => {
    for (const query of [{}, { host: [HOST, 'other.motir.site'] }]) {
      await expect(open(query)).rejects.toThrow('NEXT_NOT_FOUND');
    }
    expect(resolveHost).not.toHaveBeenCalled();
  });

  it('a failed read is an error, never a not-found', async () => {
    resolveHost.mockRejectedValue(new Error('the database did not answer'));
    await expect(open()).rejects.toThrow('the database did not answer');
  });
});

describe('its language is Motir’s, by the one order', () => {
  const heading = () => screen.getByRole('heading', { level: 1 }).textContent;

  it('the signed-in person’s saved language wins', async () => {
    Object.assign(request, { saved: 'zh', cookie: 'de', acceptLanguage: 'fr' });
    const { container } = await open();
    expect(heading()).toBe(zh.expiredApp.heading);
    expect(container.textContent).toContain('保留了 30 天。');
  });

  it('then this browser’s choice, then what it asks for, then English', async () => {
    Object.assign(request, { cookie: 'zh', acceptLanguage: 'de' });
    await open();
    expect(heading()).toBe(zh.expiredApp.heading);
    cleanup();
    request.cookie = undefined;
    await open();
    expect(heading()).toBe(de.expiredApp.heading);
    cleanup();
    request.acceptLanguage = null;
    await open();
    expect(heading()).toBe(en.expiredApp.heading);
  });

  it('every string is in every catalogue, translated, with its placeholders', async () => {
    const flat = (node: object, path = ''): [string, string][] =>
      Object.entries(node).flatMap(([key, value]) =>
        typeof value === 'string' ? [[`${path}${key}`, value]] : flat(value, `${path}${key}.`),
      );
    const english = flat(en.expiredApp);
    for (const locale of locales) {
      const catalogue = (await import(`../../messages/${locale}.json`)).default as typeof en;
      const own = flat(catalogue.expiredApp);
      expect(
        own.map(([key]) => key),
        locale,
      ).toEqual(english.map(([key]) => key));
      expect(catalogue.expiredApp.body, locale).toContain('{duration}');
      if (locale !== 'en') {
        for (const [i, [key, value]] of own.entries()) {
          expect(value, `${locale} ${key}`).not.toBe(english[i]![1]);
        }
      }
    }
  });
});
