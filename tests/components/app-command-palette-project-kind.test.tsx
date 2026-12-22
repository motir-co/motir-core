// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import zhMessages from '@/messages/zh.json';
import type { ProjectDTO } from '@/lib/dto/projects';
import type { PermissionKey } from '@/lib/permissions/catalog';
import { BUILTIN_ROLE_PERMISSIONS } from '@/lib/permissions/builtinRoles';

// Story MOTIR-13098 · MOTIR-13171 — the ⌘K palette answers by the project's KIND.
// The palette holds no kind list: `canOfferNavDestination` and `visibleSettingsNav`
// decide, the palette only passes the kind to them. A build-directly project's
// palette therefore drops every project-management destination, the AI
// sprint-planning action (it lands on the Backlog) and every regular settings
// room, and keeps the rooms scoped to the build-directly kind.

const { navSearchParams } = vi.hoisted(() => ({ navSearchParams: new URLSearchParams() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard',
  // MOTIR-4730 — the palette's planning door reads the address.
  useSearchParams: () => navSearchParams,
}));
vi.mock('@/app/(authed)/_project-actions', () => ({
  setActiveProjectAction: vi.fn(async () => undefined),
}));
vi.mock('@/app/(authed)/_actions', () => ({ switchWorkspaceAction: vi.fn(async () => undefined) }));
vi.mock('@/lib/auth/client', () => ({ signOut: vi.fn(async () => undefined) }));
vi.mock('@/app/(authed)/_components/CommandPaletteProvider', () => ({
  useCommandPalette: () => ({ open: true, setOpen: vi.fn() }),
}));
vi.mock('@/app/(authed)/_components/CreateIssueProvider', () => ({
  useCreateIssue: () => ({ openCreateIssue: vi.fn(), canCreate: false }),
}));
vi.mock('@/app/(authed)/_components/OnboardingResumeProvider', () => ({
  useOnboardingResume: () => false,
}));
vi.mock('@/lib/contexts/theme-context', () => ({
  useTheme: () => ({ pattern: 'light', setPattern: vi.fn() }),
}));

import { AppCommandPalette } from '@/app/(authed)/_components/AppCommandPalette';

const PROJECT = {
  id: 'proj_app',
  workspaceId: 'ws_1',
  name: 'App',
  identifier: 'APP',
  key: 'APP',
  archivedAt: null,
} as unknown as ProjectDTO;
const ADMIN = [...BUILTIN_ROLE_PERMISSIONS.admin];

type Kind = 'regular' | 'build_directly';
function renderPalette(
  kind: Kind | undefined,
  permissions: readonly PermissionKey[] = ADMIN,
  extra: Record<string, unknown> = {},
  intl?: Parameters<typeof renderWithIntl>[1],
) {
  return renderWithIntl(
    <AppCommandPalette
      workspaces={[]}
      activeWorkspaceId="ws_1"
      projects={[PROJECT]}
      activeProjectId={PROJECT.id}
      settingsPermissions={permissions}
      aiPlanningConfigured
      projectKind={kind}
      {...extra}
    />,
    intl,
  );
}
const has = (text: string) => screen.queryByText(text) !== null;
const NAV = [
  'Go to Dashboard',
  'Go to Work Items',
  'Go to Pages',
  'Go to Boards',
  'Go to Backlog',
  'Go to Reports',
  'Go to Approval records',
  'Go to Filters',
  'Go to Codebase',
];

afterEach(cleanup);

describe('the navigation group by kind', () => {
  it.each([[undefined], ['regular' as Kind]])(
    'offers all nine destinations for kind %s',
    (kind) => {
      renderPalette(kind);
      for (const label of NAV) expect(has(label), label).toBe(true);
      expect(has('Plan sprints with Motir')).toBe(true);
    },
  );

  it('offers none of them in a build-directly project — nor the sprint-planning action', () => {
    renderPalette('build_directly');
    for (const label of NAV) expect(has(label), label).toBe(false);
    expect(has('Plan sprints with Motir')).toBe(false);
  });

  it('draws no empty Navigation heading when every destination filtered away', () => {
    renderPalette('build_directly', []);
    expect(has('Navigation')).toBe(false);
  });
});

describe('the project-settings deep links by kind', () => {
  it('a build-directly project is offered Project type and no regular room', () => {
    renderPalette('build_directly');
    expect(has('Project type')).toBe(true);
    for (const room of ['Details', 'Members & access', 'Rules'])
      expect(has(room), room).toBe(false);
  });

  it('a regular project is offered the regular rooms and no Project type', () => {
    renderPalette('regular');
    expect(has('Details')).toBe(true);
    expect(has('Project type')).toBe(false);
  });
});

describe('locale', () => {
  it('renders the Chinese labels and no "Prototype"', () => {
    renderPalette('build_directly', ADMIN, {}, { locale: 'zh', messages: zhMessages });
    expect(has('项目类型')).toBe(true);
    expect(document.body.textContent).not.toMatch(/Prototype|原型/);
  });
});
