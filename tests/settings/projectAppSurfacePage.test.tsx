// @vitest-environment happy-dom
import { Suspense, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { findAll, findFirst } from '../helpers/serverPageHarness';
import type { ProjectAppSurfaceDto } from '@/lib/dto/projectAppSurface';
import zhMessages from '@/messages/zh.json';

// THE /settings/project/app/{appId} ROOM (Story MOTIR-13134 · MOTIR-13453) — the real
// page, streamed section and not-found modules. The session, the active project, the
// destination guard, the services and the translator are stubbed at their module
// boundaries; the service's own reads are `projectAppSurfaceService.test.ts`'s, the
// components' are `projectAppSurface.test.tsx`'s, and the guard's kind decision is
// `settings-destination-guard.test.tsx`'s.

const m = vi.hoisted(() => ({
  getSession: vi.fn(),
  getActiveProject: vi.fn(),
  guardSettingsPage: vi.fn(),
  readOwnedBuild: vi.fn(),
  readSurface: vi.fn(),
  readSurfaceName: vi.fn(),
  getPermissions: vi.fn(),
  getApplicationForRepository: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw new Error(`redirect:${to}`);
  }),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));

vi.mock('@/lib/auth', () => ({ getSession: m.getSession }));
vi.mock('@/lib/projects', () => ({ getActiveProject: m.getActiveProject }));
vi.mock('@/app/(authed)/settings/project/_guard', () => ({
  guardSettingsPage: m.guardSettingsPage,
}));
vi.mock('@/lib/services/buildProgressService', () => ({
  buildProgressService: { readOwnedBuild: m.readOwnedBuild },
}));
vi.mock('@/lib/services/projectAppSurfaceService', () => ({
  projectAppSurfaceService: { readSurface: m.readSurface, readSurfaceName: m.readSurfaceName },
}));
vi.mock('@/lib/services/hostedApplicationService', () => ({
  hostedApplicationService: { getApplicationForRepository: m.getApplicationForRepository },
}));
vi.mock('@/lib/services/projectAccessService', () => ({
  projectAccessService: { getPermissions: m.getPermissions },
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  redirect: m.redirect,
  notFound: m.notFound,
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  const messages = (await import('@/messages/en.json')).default;
  return {
    getTranslations: async (namespace: string) =>
      createTranslator({ locale: 'en', messages, namespace } as never),
  };
});

import ProjectAppSurfacePage from '@/app/(authed)/settings/project/app/[appId]/page';
import ProjectAppSurfaceNotFound from '@/app/(authed)/settings/project/app/[appId]/not-found';
import { AppSurfaceSection } from '@/app/(authed)/settings/project/app/[appId]/AppSurfaceSection';
import { AppSurfaceSkeleton } from '@/app/(authed)/settings/project/app/[appId]/_components/AppSurfaceSkeleton';

const CTX = {
  projectId: 'p1',
  userId: 'u',
  workspaceId: 'w',
  project: { kind: 'build_directly', identifier: 'RB' },
};
const ACTOR = { userId: 'u', workspaceId: 'w' };
const SURFACE: ProjectAppSurfaceDto = {
  name: 'Recipe box',
  starting: false,
  expiresAt: new Date('2030-01-01T00:00:00Z'),
  credit: {
    spent: 1080,
    cap: 5000,
    percent: 22,
    band: 'normal',
    source: 'plan',
    nearLimitPercent: 80,
  },
  expired: null,
};
const EXPIRED: ProjectAppSurfaceDto = {
  name: 'Recipe box',
  expired: { at: new Date('2026-12-24T09:15:00Z'), keptForHours: 720 },
};

const page = (appId = 'build_1') =>
  ProjectAppSurfacePage({ params: Promise.resolve({ appId }) }) as Promise<ReactElement>;
const sectionProps = {
  appId: 'build_1',
  projectId: 'p1',
  actor: ACTOR,
  name: 'Recipe box',
  projectKey: 'RB',
  repositoryId: 'repo_1',
};

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockClear();
  m.getSession.mockResolvedValue({ user: { id: 'u' } });
  m.getActiveProject.mockResolvedValue(CTX);
  m.guardSettingsPage.mockResolvedValue(null);
  m.readOwnedBuild.mockResolvedValue({ id: 'build_1', repositoryId: 'repo_1' });
  m.readSurfaceName.mockResolvedValue('Recipe box');
  m.readSurface.mockResolvedValue(SURFACE);
  m.getPermissions.mockResolvedValue(new Set(['project:browse']));
  m.getApplicationForRepository.mockResolvedValue({ productionAddress: 'box--acme.motir.site' });
  vi.stubGlobal('fetch', async () => Response.json({ access: 'members_only', editable: true }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the app surface page — what is settled before anything streams', () => {
  it('redirects a signed-out visitor to sign-in', async () => {
    m.getSession.mockResolvedValue(null);
    await expect(page()).rejects.toThrow('redirect:/sign-in');
    expect(m.readOwnedBuild).not.toHaveBeenCalled();
  });

  it('redirects to the no-project state when there is no active project', async () => {
    m.getActiveProject.mockResolvedValue(null);
    await expect(page()).rejects.toThrow(/^redirect:/);
    expect(m.guardSettingsPage).not.toHaveBeenCalled();
  });

  it('asks the guard about the app entry and returns its refusal untouched, reading nothing', async () => {
    const refusal = <p>refused</p>;
    m.guardSettingsPage.mockResolvedValue(refusal);
    await expect(page()).resolves.toBe(refusal);
    expect(m.guardSettingsPage).toHaveBeenCalledWith('app', CTX);
    expect(m.readOwnedBuild).not.toHaveBeenCalled();
    expect(m.readSurfaceName).not.toHaveBeenCalled();
  });

  it('answers not-found for an app this project does not own, before any surface read', async () => {
    m.readOwnedBuild.mockResolvedValue(null);
    await expect(page('someone-elses')).rejects.toThrow('NEXT_NOT_FOUND');
    expect(m.readOwnedBuild).toHaveBeenCalledWith('someone-elses', 'p1', { workspaceId: 'w' });
    expect(m.readSurfaceName).not.toHaveBeenCalled();
    expect(m.readSurface).not.toHaveBeenCalled();
  });

  it('settles ownership with the address the request carries, scoped to the active project', async () => {
    await page('build_9');
    expect(m.readOwnedBuild).toHaveBeenCalledWith('build_9', 'p1', { workspaceId: 'w' });
    expect(m.readSurfaceName).toHaveBeenCalledWith('build_9', 'p1', ACTOR);
  });
});

describe('the app surface page — the room it returns', () => {
  it('is ONE labelled region wrapping the boundary, with the skeleton as its fallback', async () => {
    const tree = await page();
    expect(tree.type).toBe('section');
    expect((tree.props as { 'aria-label': string })['aria-label']).toBe('App details');
    const boundaries = findAll<{ fallback: ReactElement }>(tree, Suspense);
    expect(boundaries).toHaveLength(1);
    expect(boundaries[0]!.props.fallback.type).toBe(AppSurfaceSkeleton);
    expect(boundaries[0]!.key).toBe('build_1');
  });

  it('hands the streamed section the app, the project, the actor and the name', async () => {
    const section = findFirst(await page(), AppSurfaceSection)!;
    expect(section.props).toEqual(sectionProps);
    // The surface itself is read by the section, inside the boundary — not by the page.
    expect(m.readSurface).not.toHaveBeenCalled();
  });

  it('hands on a build that names no repository row as one', async () => {
    m.readOwnedBuild.mockResolvedValue({ id: 'build_1', repositoryId: null });
    const section = findFirst(await page(), AppSurfaceSection)!;
    expect(section.props).toEqual({ ...sectionProps, repositoryId: null });
  });

  it('keeps the page when the name cannot be read: the section gets no name', async () => {
    m.readSurfaceName.mockRejectedValue(new Error('down'));
    const section = findFirst<{ name: string | null }>(await page(), AppSurfaceSection)!;
    expect(section.props.name).toBeNull();
  });

  it('shows the skeleton inside the region while the read is pending', async () => {
    const tree = await page();
    const fallback = findFirst<{ fallback: ReactElement }>(tree, Suspense)!.props.fallback;
    renderWithIntl(<section aria-label="App details">{fallback}</section>);
    const region = screen.getByRole('region', { name: 'App details' });
    expect(region.querySelector('[data-testid="app-surface-loading"]')).toBeTruthy();
  });
});

describe('the streamed section', () => {
  it('reads the surface once and draws it', async () => {
    renderWithIntl((await AppSurfaceSection(sectionProps)) as ReactElement);
    expect(m.readSurface).toHaveBeenCalledTimes(1);
    expect(m.readSurface).toHaveBeenCalledWith('build_1', 'p1', ACTOR);
    expect(screen.getByRole('heading', { level: 1, name: 'Recipe box' })).toBeTruthy();
    expect(screen.getByTestId('app-surface-credit')).toBeTruthy();
    expect(screen.getByTestId('app-surface-expiry')).toBeTruthy();
    expect(screen.getByTestId('app-surface-access-place')).toBeTruthy();
    expect(screen.queryByTestId('app-surface-read-error')).toBeNull();
  });

  it('draws the read error with Try again, keeping the name, when the read throws', async () => {
    m.readSurface.mockRejectedValue(new Error('gateway down'));
    renderWithIntl((await AppSurfaceSection(sectionProps)) as ReactElement);
    expect(screen.getByTestId('app-surface-read-error')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Recipe box' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByTestId('app-surface-credit')).toBeNull();
    expect(m.notFound).not.toHaveBeenCalled();
  });

  it('draws the read error, never a not-found, when the record went away between the reads', async () => {
    m.readSurface.mockResolvedValue(null);
    renderWithIntl((await AppSurfaceSection({ ...sectionProps, name: null })) as ReactElement);
    expect(screen.getByTestId('app-surface-read-error')).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(m.notFound).not.toHaveBeenCalled();
  });

  it('hands the Access place the app’s address, read for its repository row', async () => {
    renderWithIntl((await AppSurfaceSection(sectionProps)) as ReactElement);
    expect(m.getApplicationForRepository).toHaveBeenCalledWith('w', 'repo_1');
    expect(await screen.findByText('The app’s address is box--acme.motir.site.')).toBeTruthy();
  });

  it.each([
    ['throws', () => m.getApplicationForRepository.mockRejectedValue(new Error('down'))],
    ['throws no error', () => m.getApplicationForRepository.mockRejectedValue('down')],
    ['finds no application', () => m.getApplicationForRepository.mockResolvedValue(null)],
  ])('keeps the surface, with no address, when that read %s', async (_name, arrange) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    arrange();
    renderWithIntl((await AppSurfaceSection(sectionProps)) as ReactElement);
    expect(await screen.findByRole('radiogroup')).toBeTruthy();
    expect(screen.queryByTestId('app-surface-read-error')).toBeNull();
    expect(screen.queryByText(/address is/)).toBeNull();
    logged.mockRestore();
  });

  it('asks for no address when the build names no repository row', async () => {
    renderWithIntl(
      (await AppSurfaceSection({ ...sectionProps, repositoryId: null })) as ReactElement,
    );
    expect(m.getApplicationForRepository).not.toHaveBeenCalled();
    expect(screen.getByTestId('app-surface-access-place')).toBeTruthy();
  });

  it('draws the starting state the read reports', async () => {
    m.readSurface.mockResolvedValue({ ...SURFACE, starting: true });
    renderWithIntl((await AppSurfaceSection(sectionProps)) as ReactElement);
    expect(screen.getByTestId('app-surface-starting')).toBeTruthy();
  });

  it('draws the expired state the read reports, with no credit, expiry or place', async () => {
    m.readSurface.mockResolvedValue(EXPIRED);
    renderWithIntl(
      <section aria-label="App details">
        {(await AppSurfaceSection(sectionProps)) as ReactElement}
      </section>,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Recipe box' })).toBeTruthy();
    expect(screen.getByTestId('app-surface-expired')).toBeTruthy();
    for (const gone of [
      'app-surface-header',
      'app-surface-credit',
      'app-surface-expiry',
      'app-surface-access-place',
      'app-surface-read-error',
    ]) {
      expect(screen.queryByTestId(gone)).toBeNull();
    }
    // The page's own region stays the one labelled region.
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual([
      'App details',
    ]);
  });

  it('renders the expired state in Chinese with no forbidden word', async () => {
    m.readSurface.mockResolvedValue(EXPIRED);
    renderWithIntl((await AppSurfaceSection(sectionProps)) as ReactElement, {
      locale: 'zh',
      messages: zhMessages,
    });
    expect(screen.getByText(zhMessages.settings.appSurface.expired.pill)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Prototype|原型|repository|仓库/i);
  });

  it('renders in Chinese with no forbidden word', async () => {
    renderWithIntl((await AppSurfaceSection(sectionProps)) as ReactElement, {
      locale: 'zh',
      messages: zhMessages,
    });
    expect(screen.getByTestId('app-surface')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Prototype|原型|repository|仓库/i);
  });
});

describe('the app surface not-found', () => {
  it('leads back to the first other room the project offers the person', async () => {
    renderWithIntl(await ProjectAppSurfaceNotFound());
    expect(screen.getByTestId('app-surface-not-found')).toBeTruthy();
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe('/settings/project/project-type');
    expect(m.getPermissions).toHaveBeenCalledWith('p1', ACTOR);
  });

  it('offers a regular project its own first room, never the app room', async () => {
    m.getActiveProject.mockResolvedValue({ ...CTX, project: { kind: 'regular' } });
    renderWithIntl(await ProjectAppSurfaceNotFound());
    const href = screen.getByRole('link').getAttribute('href')!;
    expect(href.startsWith('/settings/project')).toBe(true);
    expect(href).not.toContain('/app');
  });

  it.each([
    ['the person holds no room', () => m.getPermissions.mockResolvedValue(new Set())],
    ['there is no active project', () => m.getActiveProject.mockResolvedValue(null)],
    ['the lookup fails', () => m.getPermissions.mockRejectedValue(new Error('down'))],
  ])('shows the state with no link when %s', async (_name, arrange) => {
    arrange();
    renderWithIntl(await ProjectAppSurfaceNotFound());
    expect(screen.getByTestId('app-surface-not-found')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
