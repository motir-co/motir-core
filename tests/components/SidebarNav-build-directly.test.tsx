// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, within } from '@testing-library/react';
import type { ProjectDTO } from '@/lib/dto/projects';
import { BUILTIN_ROLE_PERMISSIONS } from '@/lib/permissions/builtinRoles';
import { PROJECT_NAV_ACCESS } from '@/lib/settings/projectNavAccess';
import { projectAppSurfaceHref } from '@/lib/settings/projectAppSurfaceHref';
import zhMessages from '@/messages/zh.json';
import { renderWithIntl } from '../helpers/renderWithIntl';

// Story MOTIR-13098 · MOTIR-13170 — the sidebar rail's build-directly row set:
// the App row ALONE in the primary section, the shipped Settings row, and no
// gap where the regular rows filtered away. The rail takes the kind as a prop
// and asks the one kind-taking gate for every row.

let pathname = '/dashboard';
vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));
const { resumeRef, collapsedRef } = vi.hoisted(() => ({
  resumeRef: { value: false },
  collapsedRef: { value: false },
}));
vi.mock('@/app/(authed)/_components/OnboardingResumeProvider', () => ({
  useOnboardingResume: () => resumeRef.value,
}));
vi.mock('@/lib/hooks/useSidebarCollapsed', () => ({
  useSidebarCollapsed: () => [collapsedRef.value, vi.fn()],
}));

import { SidebarNav } from '@/app/(authed)/_components/SidebarNav';

const PROJECT = {
  id: 'p1',
  key: 'APP',
  identifier: 'APP',
  name: 'App',
  archivedAt: null,
} as unknown as ProjectDTO;
const USER = { name: 'Yue', email: 'yue@example.com' };
const ADMIN = [...BUILTIN_ROLE_PERMISSIONS.admin];

const APP_HREF = PROJECT_NAV_ACCESS.find((e) => e.href === '/apps')!.href;
const HISTORY_HREF = PROJECT_NAV_ACCESS.find((e) => e.href === '/apps/history')!.href;
const REGULAR_ROWS = [
  'Workbench',
  'Work Items',
  'Pages',
  'Ready',
  'Runs',
  'My agents',
  'Boards',
  'Roadmap',
  'Plans',
  'Backlog',
  'Dashboard',
  'Triage',
  'Reports',
  'Approval records',
  'Codebase',
];

type Kind = 'regular' | 'build_directly';
function renderRail(
  kind: Kind | undefined,
  extra: { variant?: 'rail' | 'drawer'; permissions?: typeof ADMIN; appId?: string | null } = {},
) {
  return renderWithIntl(
    <SidebarNav
      activeProject={PROJECT}
      user={USER}
      settingsPermissions={extra.permissions ?? ADMIN}
      variant={extra.variant}
      projectKind={kind}
      projectAppId={extra.appId}
    />,
  );
}
const labels = () =>
  within(screen.getByRole('navigation'))
    .queryAllByRole('link')
    .map((l) => l.textContent?.trim());

afterEach(() => {
  cleanup();
  pathname = '/dashboard';
  resumeRef.value = false;
  collapsedRef.value = false;
});

describe('the build-directly rail', () => {
  it('offers Build, then Build history, in the primary section, then Settings', () => {
    renderRail('build_directly');
    expect(labels()).toEqual(['Build', 'Build history', 'Settings']);
    const build = screen.getByRole('link', { name: 'Build' });
    expect(build.getAttribute('href')).toBe(APP_HREF);
    for (const row of REGULAR_ROWS) expect(screen.queryByRole('link', { name: row })).toBeNull();
  });

  it('puts the Build history row directly under Build, on its own address', () => {
    renderRail('build_directly');
    const history = screen.getByRole('link', { name: 'Build history' });
    expect(history.getAttribute('href')).toBe(HISTORY_HREF);
    expect(HISTORY_HREF).toBe('/apps/history');
    expect(history.querySelector('svg.lucide-history')).not.toBeNull();
    // On another page neither row is current.
    expect(history.getAttribute('aria-current')).toBeNull();
  });

  it.each([
    ['/apps', 'Build'],
    ['/apps/build_1', 'Build'],
    ['/apps/history', 'Build history'],
  ])('on %s only the %s row is current', (path, current) => {
    pathname = path;
    renderRail('build_directly');
    for (const name of ['Build', 'Build history']) {
      expect(screen.getByRole('link', { name }).getAttribute('aria-current')).toBe(
        name === current ? 'page' : null,
      );
    }
  });

  it('announces the Build history row in the collapsed rail and in the drawer', () => {
    collapsedRef.value = true;
    renderRail('build_directly');
    expect(screen.getByRole('link', { name: 'Build history' }).getAttribute('href')).toBe(
      HISTORY_HREF,
    );
    cleanup();
    collapsedRef.value = false;
    renderRail('build_directly', { variant: 'drawer' });
    expect(screen.getByRole('link', { name: 'Build history' })).toBeTruthy();
  });

  it('offers the Build history row to a member holding no keys', () => {
    renderRail('build_directly', { permissions: [] });
    expect(screen.getByRole('link', { name: 'Build history' })).toBeTruthy();
  });

  it('the Settings door opens onto the Project type room', () => {
    renderRail('build_directly');
    expect(screen.getByRole('link', { name: 'Settings' }).getAttribute('href')).toBe(
      '/settings/project/project-type',
    );
  });

  it('renders the same rows in the collapsed rail and in the drawer', () => {
    collapsedRef.value = true;
    renderRail('build_directly');
    expect(screen.getByRole('link', { name: 'Build' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Codebase' })).toBeNull();
    cleanup();
    renderRail('build_directly', { variant: 'drawer' });
    expect(labels()).toEqual(['Build', 'Build history', 'Settings']);
  });

  it('never renders the Resume onboarding row, even when one is in progress', () => {
    resumeRef.value = true;
    renderRail('build_directly');
    expect(screen.queryByRole('link', { name: /Resume onboarding/ })).toBeNull();
    expect(labels()).toEqual(['Build', 'Build history', 'Settings']);
  });

  it('shows no regular settings room and only Project type in the settings rail', () => {
    pathname = '/settings/project/project-type';
    renderRail('build_directly');
    const links = labels();
    expect(links).toContain('Project type');
    for (const room of ['Details', 'Members & access', 'Workflow', 'Boards', 'Production'])
      expect(links).not.toContain(room);
  });

  // MOTIR-13453 — the app's own surface is the second build-directly room. Its row's
  // address is the project's app, resolved by the registry, never typed in the rail.
  it('adds the App row under Project type, opening the app the layout resolved', () => {
    pathname = '/settings/project/project-type';
    renderRail('build_directly', { appId: 'build_1' });
    const rail = within(screen.getByRole('navigation'));
    const rows = rail.queryAllByRole('link').map((l) => l.textContent?.trim());
    expect(rows.slice(rows.indexOf('Project type'))).toEqual(['Project type', 'App']);
    expect(rail.getByRole('link', { name: 'App' }).getAttribute('href')).toBe(
      projectAppSurfaceHref('build_1'),
    );
  });

  it('marks the App row current on the app address, and Project type not', () => {
    pathname = projectAppSurfaceHref('build_1');
    renderRail('build_directly', { appId: 'build_1' });
    const rail = within(screen.getByRole('navigation'));
    expect(rail.getByRole('link', { name: 'App' }).getAttribute('aria-current')).toBe('page');
    expect(
      rail.getByRole('link', { name: 'Project type' }).getAttribute('aria-current'),
    ).toBeNull();
  });

  it.each([[null], [undefined]])('draws no App row when the project has no app (%s)', (appId) => {
    pathname = '/settings/project/project-type';
    renderRail('build_directly', { appId });
    expect(labels()).toContain('Project type');
    expect(labels()).not.toContain('App');
  });

  it('never draws the App row in a regular project, whatever id arrives', () => {
    pathname = '/settings/project';
    renderRail('regular', { appId: 'build_1' });
    expect(labels()).toContain('Details');
    expect(labels()).not.toContain('App');
  });

  it('offers no regular destination to an actor holding no keys either', () => {
    renderRail('build_directly', { permissions: [] });
    for (const row of REGULAR_ROWS) expect(screen.queryByRole('link', { name: row })).toBeNull();
  });

  it('localises the App row (zh)', () => {
    renderWithIntl(
      <SidebarNav
        activeProject={PROJECT}
        user={USER}
        settingsPermissions={ADMIN}
        projectKind="build_directly"
      />,
      { locale: 'zh', messages: zhMessages },
    );
    expect(screen.getByRole('link', { name: '构建' })).toBeTruthy();
    expect(screen.getByRole('link', { name: zhMessages.apps.history.nav })).toBeTruthy();
    expect(zhMessages.apps.history.nav).toBe('构建历史');
  });
});

describe('the regular rail is unchanged', () => {
  it.each([[undefined], ['regular' as Kind]])("renders today's rows for kind %s", (kind) => {
    renderRail(kind);
    const links = labels();
    for (const row of REGULAR_ROWS) expect(links).toContain(row);
    expect(links).not.toContain('Build');
    expect(links).not.toContain('Build history');
    expect(links).toContain('Settings');
  });
});
