// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

// MOTIR-13169 — the authed layout resolves the active project's KIND and hands
// it, as `projectKind`, to the rail (both mounts) and the ⌘K palette.
//
// The layout is an async Server Component, so it is CALLED and the returned
// element tree is walked for the props of the three mounts. The kind comes from
// the project ROW: a build-directly project reaches all three as
// `'build_directly'` with no permission held and no repository read performed.
// Everything the layout imports is mocked at module level (the shape of
// `authed-layout-gate.test.tsx`).

const redirected = vi.fn((_to: string) => {
  throw new Error('NEXT_REDIRECT');
});
const getSession = vi.fn();
const getActiveProject = vi.fn();
const listByProject = vi.fn(async (..._a: unknown[]) => []);
const resolved = <T,>(value: T) => vi.fn(async () => value);

const getWorkspaceContext = resolved({ userId: 'u1', workspaceId: 'w1' });
const listUserWorkspaces = resolved([]);
const findStandingByUserId = resolved(null);
const cookiesFn = resolved({ get: () => undefined });
const assertTwoFactorCompliance = resolved(undefined);

vi.mock('next/navigation', () => ({ redirect: (to: string) => redirected(to) }));
vi.mock('next/headers', () => ({ cookies: () => cookiesFn() }));
vi.mock('@/lib/auth', () => ({ getSession: () => getSession() }));
vi.mock('@/lib/auth/twoFactorGate', () => ({
  assertTwoFactorCompliance: () => assertTwoFactorCompliance(),
}));
vi.mock('@/lib/workspaces', () => ({ getWorkspaceContext: () => getWorkspaceContext() }));
vi.mock('@/lib/services/workspacesService', () => ({
  workspacesService: { listUserWorkspaces: () => listUserWorkspaces() },
}));
vi.mock('@/lib/repositories/platformStaffRepository', () => ({
  platformStaffRepository: { findStandingByUserId: () => findStandingByUserId() },
}));

// The rest of the tree: imported, never executed. Stubbed so no service or db
// module loads behind them.
vi.mock('@/lib/services/projectRepoSetService', () => ({
  projectRepoSetService: { listByProject: (...a: unknown[]) => listByProject(...a) },
}));
vi.mock('@/lib/services/organizationsService', () => ({
  organizationsService: {
    resolveActiveOrganization: vi.fn(async () => null),
    listUserOrganizations: vi.fn(async () => []),
  },
}));
vi.mock('@/lib/organizations/cookie', () => ({ ORGANIZATION_COOKIE_NAME: 'org' }));
vi.mock('@/lib/services/projectsService', () => ({
  projectsService: {
    listProjects: vi.fn(async () => []),
    getActiveProject: (...a: unknown[]) => getActiveProject(...a),
    canOfferCreateProject: vi.fn(async () => true),
  },
}));
const getPermissionsDTO = vi.fn(async (..._a: unknown[]): Promise<unknown> => null);
const readProjectBuild = vi.fn(async (..._a: unknown[]): Promise<unknown> => null);
vi.mock('@/lib/services/projectAccessService', () => ({
  projectAccessService: { getPermissionsDTO: (...a: unknown[]) => getPermissionsDTO(...a) },
}));
vi.mock('@/lib/services/buildProgressService', () => ({
  buildProgressService: { readProjectBuild: (...a: unknown[]) => readProjectBuild(...a) },
}));
vi.mock('@/lib/services/notificationsService', () => ({
  notificationsService: { getUnreadCount: vi.fn(async () => ({ unreadCount: 0 })) },
}));
vi.mock('@/lib/ai/availability', () => ({ isMotirAiConfigured: () => false }));
vi.mock('@/lib/onboarding/resumeVisibility', () => ({ resumeGateEnabled: () => false }));
// Both predicates (MOTIR-4035): the shell asks the BILLING question for the org
// menu's plans row and the CLOUD question for the build-in-public slot. Mocking
// only the first leaves `isCloud` undefined and the layout throws at render.
vi.mock('@/lib/billing/availability', () => ({
  isCloudBilling: () => false,
  isCloud: () => false,
}));
vi.mock('@/lib/mappers/workspaceMappers', () => ({ toWorkspaceSummaryDTO: (w: unknown) => w }));
// `@/lib/permissions/catalog` is NOT mocked: it is pure data, and `lib/tokens/grant.ts`
// evaluates it at IMPORT — a module the shell now reaches through the approval overlay's
// decide action → the review agent's start service → the hosted run's credential
// (Story MOTIR-1626), so an empty mock failed the whole file at import.

vi.mock('@/components/ui/Toast', () => ({ ToastProvider: () => null }));
vi.mock('@/components/ui/AppLayout', () => ({ AppLayout: () => null }));
vi.mock('@/app/(authed)/_components/AccountDeletionBanner', () => ({
  AccountDeletionBanner: () => null,
}));
vi.mock('@/app/(authed)/_components/OrganizationClosingBanner', () => ({
  OrganizationClosingBanner: () => null,
}));
vi.mock('@/components/ui/SidebarDrawer', () => ({ SidebarDrawer: () => null }));
vi.mock('@/components/planning/PlanWithAIFab', () => ({ PlanWithAIFab: () => null }));
vi.mock('@/app/(authed)/_components/TopNav', () => ({ TopNav: () => null }));
vi.mock('@/app/(authed)/_components/SidebarNav', () => ({ SidebarNav: () => null }));
vi.mock('@/app/(authed)/_components/ShellTierNav', () => ({ ShellTierNav: () => null }));
vi.mock('@/app/(authed)/_components/CommandPaletteProvider', () => ({
  CommandPaletteProvider: () => null,
}));
vi.mock('@/app/(authed)/_components/CreateIssueProvider', () => ({
  CreateIssueProvider: () => null,
}));
vi.mock('@/app/(authed)/_components/ProjectAccessProvider', () => ({
  ProjectAccessProvider: () => null,
}));
vi.mock('@/app/(authed)/_components/ReportProvider', () => ({ ReportProvider: () => null }));
vi.mock('@/app/(authed)/_components/AppCommandPalette', () => ({ AppCommandPalette: () => null }));
vi.mock('@/app/(authed)/_components/OnboardingResumeProvider', () => ({
  OnboardingResumeProvider: () => null,
}));
vi.mock('@/app/(authed)/_components/ReportButton', () => ({ ReportButton: () => null }));
vi.mock('@/app/(authed)/_components/ThemeToggle', () => ({ ThemeToggle: () => null }));
vi.mock('@/app/(authed)/_components/build-in-public/BuildInPublicButton', () => ({
  BuildInPublicButton: () => null,
}));
vi.mock('@/app/(authed)/_components/build-in-public/BuildingInPublicHeaderLink', () => ({
  BuildingInPublicHeaderLink: () => null,
}));

import AuthedLayout from '@/app/(authed)/layout';
import { SidebarNav } from '@/app/(authed)/_components/SidebarNav';
import { AppCommandPalette } from '@/app/(authed)/_components/AppCommandPalette';
import { findAll } from '../helpers/serverPageHarness';

const PROJECT = { id: 'p1', identifier: 'ACME', name: 'Acme', accessMode: 'private' };

async function mounts() {
  const tree = await AuthedLayout({ children: null });
  return {
    rails: findAll<{ projectKind?: string }>(tree, SidebarNav),
    palettes: findAll<{ projectKind?: string }>(tree, AppCommandPalette),
  };
}

beforeEach(() => {
  getSession.mockReset();
  getSession.mockResolvedValue({ user: { id: 'u1', name: 'Yue', email: 'y@example.com' } });
  getActiveProject.mockReset();
  listByProject.mockClear();
  getPermissionsDTO.mockReset();
  getPermissionsDTO.mockResolvedValue(null);
  readProjectBuild.mockReset();
  readProjectBuild.mockResolvedValue(null);
});

describe('the authed layout threads the active project kind (MOTIR-13169)', () => {
  it.each([
    ['build_directly', 'build_directly'],
    ['regular', 'regular'],
  ])(
    'a %s active project reaches the rail, the drawer and the palette as %s',
    async (kind, expected) => {
      getActiveProject.mockResolvedValue({ ...PROJECT, kind });
      const { rails, palettes } = await mounts();
      // The persistent rail and the drawer's body — exactly two mounts.
      expect(rails).toHaveLength(2);
      expect(palettes).toHaveLength(1);
      for (const el of [...rails, ...palettes]) expect(el.props.projectKind).toBe(expected);
    },
  );

  it('no active project reads regular on all three mounts', async () => {
    getActiveProject.mockResolvedValue(null);
    const { rails, palettes } = await mounts();
    for (const el of [...rails, ...palettes]) expect(el.props.projectKind).toBe('regular');
  });

  it('is read off the project row — no repository read, no permission held', async () => {
    getActiveProject.mockResolvedValue({ ...PROJECT, kind: 'build_directly' });
    const { rails } = await mounts();
    expect(rails[0]!.props.projectKind).toBe('build_directly');
    // `getPermissionsDTO` is mocked to null: the actor holds nothing, so the
    // repository-set read the Environment flag needs never runs.
    expect(listByProject).not.toHaveBeenCalled();
  });
});

// MOTIR-13453 — the layout resolves the project's one APP, once, for the settings
// rail's App row and its ⌘K twin. Only where the row can exist: a build-directly
// project whose actor may browse it.
describe('the authed layout threads the active project app (MOTIR-13453)', () => {
  const browse = () => getPermissionsDTO.mockResolvedValue({ permissions: ['project:browse'] });
  async function appIds() {
    const tree = await AuthedLayout({ children: null });
    return [
      ...findAll<{ projectAppId?: string | null }>(tree, SidebarNav),
      ...findAll<{ projectAppId?: string | null }>(tree, AppCommandPalette),
    ].map((el) => el.props.projectAppId);
  }

  it('hands the build record id to the rail, the drawer and the palette', async () => {
    getActiveProject.mockResolvedValue({ ...PROJECT, kind: 'build_directly' });
    browse();
    readProjectBuild.mockResolvedValue({ id: 'build_1' });
    expect(await appIds()).toEqual(['build_1', 'build_1', 'build_1']);
    expect(readProjectBuild).toHaveBeenCalledTimes(1);
    expect(readProjectBuild).toHaveBeenCalledWith('p1', { workspaceId: 'w1' });
  });

  it('hands null when the project holds no build record', async () => {
    getActiveProject.mockResolvedValue({ ...PROJECT, kind: 'build_directly' });
    browse();
    expect(await appIds()).toEqual([null, null, null]);
    expect(readProjectBuild).toHaveBeenCalledTimes(1);
  });

  it('does not read a build for an actor who may not browse the project', async () => {
    getActiveProject.mockResolvedValue({ ...PROJECT, kind: 'build_directly' });
    expect(await appIds()).toEqual([null, null, null]);
    expect(readProjectBuild).not.toHaveBeenCalled();
  });

  it('does not read a build in a regular project, nor with no active project', async () => {
    browse();
    getActiveProject.mockResolvedValue({ ...PROJECT, kind: 'regular' });
    expect(await appIds()).toEqual([null, null, null]);
    getActiveProject.mockResolvedValue(null);
    expect(await appIds()).toEqual([null, null, null]);
    expect(readProjectBuild).not.toHaveBeenCalled();
  });
});
