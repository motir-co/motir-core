// @vitest-environment happy-dom
// MOTIR-13613 — the app gate's door, `/app-access`, through its real route module. Who is
// let in is `appGateService.test.ts`'s; here the service is stubbed and only the page runs.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { renderWithIntl } from '../helpers/renderWithIntl';

const HOST = 'shop--acme.motir.site';
const DOOR = `/app-access?host=${HOST}&return=%2Forders%3Fpage%3D2`;

const m = vi.hoisted(() => ({
  locale: { current: 'en' as 'en' | 'zh' },
  admit: vi.fn(),
  getSession: vi.fn(),
  resolveRequirement: vi.fn(),
  signOut: vi.fn(),
  push: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: () => null }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
  useRouter: () => ({ push: m.push, refresh: vi.fn() }),
}));
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  const catalogues = {
    en: (await import('@/messages/en.json')).default,
    zh: (await import('@/messages/zh.json')).default,
  };
  return {
    getTranslations: async (namespace: string) =>
      createTranslator({
        locale: m.locale.current,
        messages: catalogues[m.locale.current],
        namespace,
      } as never),
  };
});
vi.mock('@/lib/services/appGateService', () => ({ appGateService: { admit: m.admit } }));
vi.mock('@/lib/auth', () => ({ getSession: m.getSession }));
vi.mock('@/lib/auth/client', () => ({ signOut: m.signOut }));
vi.mock('@/lib/services/twoFactorPolicyService', () => ({
  twoFactorPolicyService: { resolveRequirement: m.resolveRequirement },
}));

const load = () => import('@/app/(auth)/app-access/page');
async function open(search: Record<string, string | string[]>) {
  const door = await load();
  return renderWithIntl(
    (await door.default({ searchParams: Promise.resolve(search) })) as ReactElement,
  );
}

beforeAll(async () => {
  await load();
}, 180_000);
beforeEach(() => {
  vi.clearAllMocks();
  m.locale.current = 'en';
  m.getSession.mockResolvedValue({ user: { id: 'u1', email: 'sam@example.com' } });
  m.resolveRequirement.mockResolvedValue({ required: false, compliant: true });
  m.admit.mockResolvedValue({ admitted: false });
});
afterEach(cleanup);

const search = { host: HOST, return: '/orders?page=2' };

describe('/app-access', () => {
  it('sends a signed-out visitor through sign-in and back here, asking nothing', async () => {
    m.getSession.mockResolvedValue(null);
    await expect(open(search)).rejects.toThrow(
      `NEXT_REDIRECT:/sign-in?next=${encodeURIComponent(DOOR)}`,
    );
    expect(m.admit).not.toHaveBeenCalled();
  });

  it('holds a person who owes a second factor, returning here once enrolled', async () => {
    m.resolveRequirement.mockResolvedValue({ required: true, compliant: false });
    await expect(open(search)).rejects.toThrow(
      `NEXT_REDIRECT:/two-factor-required?next=${encodeURIComponent(DOOR)}`,
    );
    expect(m.admit).not.toHaveBeenCalled();
  });

  it('does not hold an impersonated session on the person’s own second factor', async () => {
    m.getSession.mockResolvedValue({ user: { id: 'u1', email: 's@e.co' }, impersonation: {} });
    m.resolveRequirement.mockResolvedValue({ required: true, compliant: false });
    await open(search);
    expect(m.admit).toHaveBeenCalledTimes(1);
  });

  it('sends a member straight on to the app with the admission', async () => {
    const url = `https://${HOST}/__motir/app-auth?token=t`;
    m.admit.mockResolvedValue({ admitted: true, url });
    await expect(open(search)).rejects.toThrow(`NEXT_REDIRECT:${url}`);
    expect(m.admit).toHaveBeenCalledWith({
      userId: 'u1',
      host: HOST,
      returnPath: '/orders?page=2',
    });
  });

  it.each([
    ['a person who is no member', search, { host: HOST, returnPath: '/orders?page=2' }],
    ['an unknown host', { host: 'x.motir.site' }, { host: 'x.motir.site', returnPath: '/' }],
    [
      'a customer domain',
      { host: 'shop.acme.example' },
      { host: 'shop.acme.example', returnPath: '/' },
    ],
    ['no host', {}, { host: '', returnPath: '/' }],
    ['a host said twice', { host: [HOST, 'b'] }, { host: HOST, returnPath: '/' }],
  ])('shows %s the one not-a-member page', async (_name, params, asked) => {
    const { container } = await open(params);
    expect(m.admit).toHaveBeenCalledWith({ userId: 'u1', ...asked });
    const copy = en.appGate.refused;
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(copy.title);
    // Nothing on the page says whether there is anything at the host.
    expect(container.textContent).not.toMatch(/acme|motir\.site/);
  });

  it.each([
    ['en', en],
    ['zh', zh],
  ] as const)('reads every string from the catalogue in %s', async (locale, messages) => {
    m.locale.current = locale;
    const { container } = await open(search);
    const copy = messages.appGate.refused;
    const signedIn = copy.signedInAs
      .replace(/<\/?strong>/g, '')
      .replace('{email}', 'sam@example.com');
    expect(container.textContent).toBe(
      [copy.pill, copy.title, copy.body, signedIn, copy.home, copy.switch, copy.switchHint].join(
        '',
      ),
    );
    expect(screen.getByText('sam@example.com').tagName).toBe('STRONG');
    expect(screen.getByRole('link', { name: copy.home }).getAttribute('href')).toBe('/');
    const { generateMetadata, dynamic } = await load();
    expect(await generateMetadata()).toEqual({ title: copy.metaTitle, robots: { index: false } });
    expect(dynamic).toBe('force-dynamic');
  });

  it('switching account signs out and comes back to the same door', async () => {
    await open(search);
    fireEvent.click(screen.getByRole('button', { name: en.appGate.refused.switch }));
    await waitFor(() =>
      expect(m.push).toHaveBeenCalledWith(`/sign-in?next=${encodeURIComponent(DOOR)}`),
    );
    expect(m.signOut).toHaveBeenCalledTimes(1);
  });
});
