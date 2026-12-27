// @vitest-environment happy-dom
// Story MOTIR-13134 · MOTIR-13455 — the app's own surface, held to ONE answer across the
// four modules that were written apart: the server read, the registry entry, the
// destination guard and the catalogues, with the page and its components drawn from what
// the read answers. Everything runs against real Postgres.
//
// What is faked is what leaves the process or needs a request: the gateway's spend read,
// the motir-ai subscription behind the organisation's plan, the session, the workspace
// cookie read, and Next's redirect / not-found / translator. The gateway client's mint and
// revoke are spied so a surface that wrote would be seen. This suite adds no production
// code and fixes nothing it finds.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Suspense, type ReactElement } from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { createTranslator } from 'next-intl';

const stubs = vi.hoisted(() => ({
  readGatewayAppKeySpend: vi.fn(),
  mintGatewayAppKey: vi.fn(),
  revokeGatewayAppKey: vi.fn(),
  revokeGatewayAppKeysForProject: vi.fn(),
  liftGatewayAppKeyQuota: vi.fn(),
  getOrgSubscription: vi.fn(),
  session: { current: null as { user: { id: string } } | null },
  workspace: { current: null as { userId: string; workspaceId: string } | null },
}));
vi.mock('@/lib/gateway/appKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/appKeyClient')>()),
  readGatewayAppKeySpend: stubs.readGatewayAppKeySpend,
  mintGatewayAppKey: stubs.mintGatewayAppKey,
  revokeGatewayAppKey: stubs.revokeGatewayAppKey,
  revokeGatewayAppKeysForProject: stubs.revokeGatewayAppKeysForProject,
  liftGatewayAppKeyQuota: stubs.liftGatewayAppKeyQuota,
}));
vi.mock('@/lib/ai/motirAiClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/motirAiClient')>()),
  getOrgSubscription: stubs.getOrgSubscription,
}));
vi.mock('@/lib/auth', () => ({ getSession: async () => stubs.session.current }));
vi.mock('@/lib/workspaces', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workspaces')>()),
  getWorkspaceContext: async () => stubs.workspace.current,
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  notFound: () => {
    throw new Error('NEXT_HTTP_ERROR_FALLBACK;404');
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('next-intl/server', async () => {
  const intl = await import('next-intl');
  const messages = (await import('@/messages/en.json')).default;
  return {
    getTranslations: async (namespace: string) =>
      intl.createTranslator({ locale: 'en', messages, namespace } as never),
  };
});

import ProjectAppSurfacePage from '@/app/(authed)/settings/project/app/[appId]/page';
import { AppSurfaceSection } from '@/app/(authed)/settings/project/app/[appId]/AppSurfaceSection';
import { AppSurface } from '@/app/(authed)/settings/project/app/[appId]/_components/AppSurface';
import { AppSurfaceError } from '@/app/(authed)/settings/project/app/[appId]/_components/AppSurfaceError';
import { AppSurfaceSkeleton } from '@/app/(authed)/settings/project/app/[appId]/_components/AppSurfaceSkeleton';
import { guardSettingsPage, resolveSettingsRefusal } from '@/app/(authed)/settings/project/_guard';
import { ProjectAppSurfaceReadError } from '@/lib/appSurface/errors';
import { db } from '@/lib/db';
import type { ProjectAppSurfaceDto, ProjectAppSurfaceLiveDto } from '@/lib/dto/projectAppSurface';
import { GatewayAppKeyUnavailableError } from '@/lib/gateway/errors';
import { ORDINARY_APP_CREDIT_BUDGET } from '@/lib/hosting/buildDirectlyLimits';
import { locales, type Locale } from '@/lib/i18n/locales';
import { getMessagesFor } from '@/lib/i18n/messages';
import { BUILTIN_ROLE_PERMISSIONS } from '@/lib/permissions/builtinRoles';
import { getActiveProject } from '@/lib/projects';
import { _resetOrgPlanCache } from '@/lib/services/orgPlanReader';
import { projectAccessService } from '@/lib/services/projectAccessService';
import {
  PROJECT_APP_NEAR_BUDGET_FRACTION,
  projectAppSurfaceService,
} from '@/lib/services/projectAppSurfaceService';
import { projectsService } from '@/lib/services/projectsService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectAppSurfaceHref } from '@/lib/settings/projectAppSurfaceHref';
import {
  PROJECT_SETTINGS_NAV,
  groupSettingsNav,
  isSettingsEntryOfferedForKind,
  settingsEntryHref,
  toSettingsNavPermissions,
  visibleSettingsNav,
} from '@/lib/settings/projectSettingsNav';
import { compareMessageShape } from '@/scripts/i18n/messageShape';
import { createTestUser } from '../fixtures/userFixtures';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { findAll, findFirst } from '../helpers/serverPageHarness';
import { setWorkspaceRoleFor } from '../helpers/workspaceRoleFixtures';
import {
  SURFACE_SCENARIOS,
  countSurfaceRows,
  seedProjectAppSurfaceScenario,
  type SeededSurface,
  type SurfaceScenario,
} from '../helpers/projectAppSurfaceFixture';

// The budget the stubbed key carries. It is NOT the limits table's number for this
// builder, so a cap read from the table instead of the key is seen.
const KEY_BUDGET = 1_500_000;
const KEY_BUDGET_CREDITS = 1080;
const NOW = new Date('2026-12-20T09:00:00.000Z');
const BUILD = { publicProjectsAvailable: false, projectKind: 'build_directly' as const };
const REGULAR = { publicProjectsAvailable: false, projectKind: 'regular' as const };
const ADMIN = toSettingsNavPermissions([...BUILTIN_ROLE_PERMISSIONS.admin]);
const BROWSE = toSettingsNavPermissions(['project:browse']);
const NOTHING = toSettingsNavPermissions([]);
const APP_ENTRY = PROJECT_SETTINGS_NAV.find((e) => e.id === 'app')!;

let home: WorkItemFixture;

/** What the gateway has recorded for whichever key is asked about, in quota units. */
function debit(usedQuota: number, budget = KEY_BUDGET): void {
  stubs.readGatewayAppKeySpend.mockImplementation(async (keyId: number) => ({
    keyId,
    usedQuota,
    remainingQuota: budget - usedQuota,
  }));
}

/** motir-ai's answer for the organisation's subscription. */
function plan(status: 'active' | 'none'): void {
  _resetOrgPlanCache();
  stubs.getOrgSubscription.mockResolvedValue({
    status: status === 'active' ? 'active' : null,
    currentPeriodEnd: null,
    priceId: null,
    planTier: null,
  });
}

async function seed(scenario: SurfaceScenario): Promise<SeededSurface> {
  const seeded = await seedProjectAppSurfaceScenario(scenario, {
    home: { workspaceId: home.workspaceId, builderId: home.ownerId },
    now: NOW,
  });
  plan(scenario.organisationHasPlan ? 'active' : 'none');
  return seeded;
}

/** The read of an app that has not expired; an expired answer here is a broken fixture. */
async function read(s: SeededSurface, buildId = s.buildId, actor = s.actor) {
  const dto = await projectAppSurfaceService.readSurface(buildId, s.projectId, actor);
  if (dto?.expired) throw new Error('the fixture app reads as expired');
  return dto;
}

/** Sign `userId` in: the session and the workspace the request would carry. */
function signIn(userId: string): void {
  stubs.session.current = { user: { id: userId } };
  stubs.workspace.current = { userId, workspaceId: home.workspaceId };
}

/** A second person of the workspace, on a built-in role, optionally in a project. */
async function addPerson(role: 'member' | 'viewer', projectId?: string): Promise<string> {
  const user = await createTestUser({ name: `Pat ${role}` });
  const { workspaceId } = home;
  await workspacesService.addMember({ userId: user.id, workspaceId });
  await setWorkspaceRoleFor(user.id, workspaceId, role);
  if (projectId) {
    await adminDb.projectMembership.create({ data: { userId: user.id, projectId, workspaceId } });
    await adminDb.workspaceMembership.update({
      where: { userId_workspaceId: { userId: user.id, workspaceId } },
      data: { activeProjectId: projectId },
    });
  }
  return user.id;
}

/** Close a project to everyone but its members, so a non-member cannot browse it. */
const makeMembersOnly = (projectId: string) =>
  adminDb.project.update({ where: { id: projectId }, data: { accessMode: 'members' } });

const page = (appId: string) =>
  ProjectAppSurfacePage({ params: Promise.resolve({ appId }) }) as Promise<ReactElement>;

/** The page as a browser would end up seeing it: its region around the streamed section. */
async function drawPage(appId: string) {
  const tree = await page(appId);
  const section = findFirst<Parameters<typeof AppSurfaceSection>[0]>(tree, AppSurfaceSection)!;
  const label = (tree.props as { 'aria-label': string })['aria-label'];
  const body = (await AppSurfaceSection(section.props)) as ReactElement;
  renderWithIntl(<section aria-label={label}>{body}</section>, { now: NOW });
  return { tree, label };
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('MOTIR_CLOUD', 'true');
  await truncateAuthTables();
  home = await makeWorkItemFixture({ name: 'Acme', identifier: 'REG' });
  stubs.session.current = null;
  stubs.workspace.current = null;
  plan('none');
  debit(0);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  _resetOrgPlanCache();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('the shared fixture', () => {
  it.each(Object.values(SURFACE_SCENARIOS))('seeds the $key scenario', async (scenario) => {
    const s = await seed(scenario);
    const project = await adminDb.project.findUniqueOrThrow({ where: { id: s.projectId } });
    expect(project.kind).toBe('build_directly');
    const build = await adminDb.buildRecord.findUniqueOrThrow({ where: { id: s.buildId } });
    expect(build).toMatchObject({
      projectId: s.projectId,
      userId: s.builderId,
      repositoryId: s.repositoryId,
      generationJobId: s.jobId,
      gatewayKeyRef: scenario.gatewayKeyRef,
      outcome: 'launched',
    });
    expect(build.expiresAt?.getTime() ?? null).toBe(
      scenario.expiresInMs === null ? null : NOW.getTime() + scenario.expiresInMs,
    );
    const job = await adminDb.generationJob.findUniqueOrThrow({ where: { id: s.jobId } });
    expect(job.status).toBe(scenario.jobStatus);
    const app = await adminDb.hostedApplication.findUniqueOrThrow({
      where: { id: s.applicationId },
    });
    expect(app.projectRepositoryId).toBe(s.repositoryId);
    expect(app.productionAddress).toBe(s.productionAddress);
    expect(s.actor).toEqual({ userId: home.ownerId, workspaceId: home.workspaceId });
    expect(s.organizationId).toBe(home.workspace.organizationId);
  });

  it('holds the four scenarios the gate and the browser suite share', () => {
    const { withExpiry, withoutExpiry, organisationPlan, starting } = SURFACE_SCENARIOS;
    expect(withExpiry.expiresInMs).toBeGreaterThan(0);
    expect(withoutExpiry.expiresInMs).toBeNull();
    expect(organisationPlan.organisationHasPlan).toBe(true);
    expect(starting.jobStatus).toBe('running');
    const refs = Object.values(SURFACE_SCENARIOS).map((s) => s.gatewayKeyRef);
    expect(new Set(refs).size).toBe(refs.length);
  });

  it('makes its own builder and workspace when it is given none', async () => {
    const s = await seedProjectAppSurfaceScenario(SURFACE_SCENARIOS.withExpiry, { slug: 'own' });
    expect(s.workspaceId).not.toBe(home.workspaceId);
    expect(s.builderEmail).toBe('app-surface-with-expiry-own@example.com');
    const user = await adminDb.user.findUniqueOrThrow({ where: { id: s.builderId } });
    expect(user.email).toBe(s.builderEmail);
    plan('none');
    expect(await read(s)).toMatchObject({ name: 'recipe-box' });
  });
});

describe('the read — whose app it is', () => {
  it('answers the DTO for a record the project owns, with no key value in it', async () => {
    const s = await seed(SURFACE_SCENARIOS.withExpiry);
    debit(300_000);
    const dto = (await read(s))!;
    expect(dto).toEqual({
      name: 'recipe-box',
      starting: false,
      expiresAt: s.expiresAt,
      credit: {
        spent: 216,
        cap: KEY_BUDGET_CREDITS,
        percent: 20,
        band: 'normal',
        source: 'free_allowance',
        nearLimitPercent: 80,
      },
      expired: null,
    } satisfies ProjectAppSurfaceDto);
    expect(stubs.readGatewayAppKeySpend).toHaveBeenCalledWith(s.gatewayKeyRef);
    const wire = JSON.stringify(dto);
    expect(wire).not.toMatch(/sk-|secret|token|keyRef|gatewayKey/i);
    expect(wire).not.toContain(String(s.gatewayKeyRef));
  });

  it('answers null for another project’s record and for an id naming none, never a throw', async () => {
    const mine = await seed(SURFACE_SCENARIOS.withExpiry);
    const theirs = await seed(SURFACE_SCENARIOS.withoutExpiry);
    expect(await read(mine, theirs.buildId)).toBeNull();
    expect(await read(theirs, mine.buildId)).toBeNull();
    expect(await read(mine, 'no-such-build')).toBeNull();
    expect(stubs.readGatewayAppKeySpend).not.toHaveBeenCalled();
    // …and each still reads its own.
    expect((await read(mine))!.name).toBe('recipe-box');
    expect((await read(theirs))!.name).toBe('team-lunch');
  });

  it('reads for an actor who can browse and refuses one with no project access', async () => {
    const s = await seed(SURFACE_SCENARIOS.withExpiry);
    await makeMembersOnly(s.projectId);
    const member = await addPerson('member', s.projectId);
    const outsider = await addPerson('member');
    const { workspaceId } = home;
    expect(await read(s, s.buildId, { userId: member, workspaceId })).toMatchObject({
      name: 'recipe-box',
    });
    stubs.readGatewayAppKeySpend.mockClear();
    await expect(read(s, s.buildId, { userId: outsider, workspaceId })).rejects.toThrow();
    await expect(
      projectAppSurfaceService.readSurfaceName(s.buildId, s.projectId, {
        userId: outsider,
        workspaceId,
      }),
    ).rejects.toThrow();
    expect(stubs.readGatewayAppKeySpend).not.toHaveBeenCalled();
  });
});

describe('the read — the credit figures', () => {
  it('takes the cap from the key without a plan, and has no cap with one', async () => {
    const s = await seed(SURFACE_SCENARIOS.organisationPlan);
    // The limits table's number for this builder is not the key's budget.
    expect(ORDINARY_APP_CREDIT_BUDGET).not.toBe(KEY_BUDGET);
    debit(300_000);

    plan('none');
    expect((await read(s))!.credit).toEqual({
      spent: 216,
      cap: KEY_BUDGET_CREDITS,
      percent: 20,
      band: 'normal',
      source: 'free_allowance',
      nearLimitPercent: 80,
    });

    plan('active');
    expect((await read(s))!.credit).toEqual({
      spent: 216,
      cap: null,
      percent: null,
      band: 'normal',
      source: 'plan',
      nearLimitPercent: 80,
    });
    expect(stubs.getOrgSubscription).toHaveBeenCalledWith({
      coreOrganizationId: s.organizationId,
    });
  });

  it('reads whole credits: 1,500,000 quota units are 1,080', async () => {
    const s = await seed(SURFACE_SCENARIOS.withExpiry);
    debit(KEY_BUDGET);
    const { credit } = (await read(s))!;
    expect([credit.spent, credit.cap]).toEqual([KEY_BUDGET_CREDITS, KEY_BUDGET_CREDITS]);
    expect(Number.isInteger(credit.spent)).toBe(true);
  });

  it.each([
    ['nothing spent', 0, 0, 0, 'normal'],
    ['below the fraction', 600_000, 432, 40, 'normal'],
    ['just below the fraction', 1_199_999, 864, 80, 'normal'],
    ['at the fraction', KEY_BUDGET * PROJECT_APP_NEAR_BUDGET_FRACTION, 864, 80, 'near_limit'],
    ['at the cap', KEY_BUDGET, 1080, 100, 'reached'],
  ])('%s reads %i quota as %i credits, %i%%, %s', async (_n, used, spent, percent, band) => {
    const s = await seed(SURFACE_SCENARIOS.withoutExpiry);
    debit(used);
    expect((await read(s))!.credit).toMatchObject({ spent, percent, band });
  });

  it('states the near-budget fraction the published design states: 80%', () => {
    expect(PROJECT_APP_NEAR_BUDGET_FRACTION).toBe(0.8);
  });

  it.each([
    ['unavailable', () => new GatewayAppKeyUnavailableError('down')],
    ['refused', () => new Error('401')],
  ])('throws its typed error when the gateway read is %s, never null', async (_name, failure) => {
    const s = await seed(SURFACE_SCENARIOS.withExpiry);
    stubs.readGatewayAppKeySpend.mockRejectedValue(failure());
    await expect(read(s)).rejects.toBeInstanceOf(ProjectAppSurfaceReadError);
    // The name is still readable, so the page can keep it above the read error.
    expect(await projectAppSurfaceService.readSurfaceName(s.buildId, s.projectId, s.actor)).toBe(
      'recipe-box',
    );
  });
});

describe('the registry entry and the guard, by project kind', () => {
  it('a build-directly rail carries App after Project type in General, for an admin and a browser', () => {
    expect(isSettingsEntryOfferedForKind(APP_ENTRY, 'build_directly')).toBe(true);
    expect(isSettingsEntryOfferedForKind(APP_ENTRY, 'regular')).toBe(false);
    for (const held of [ADMIN, BROWSE]) {
      const rail = visibleSettingsNav(held, PROJECT_SETTINGS_NAV, BUILD);
      expect(rail.map((e) => e.id)).toEqual(['project-type', 'app']);
      const [general] = groupSettingsNav(rail);
      expect(general!.group).toBe('general');
      expect(general!.entries.map((e) => e.id)).toEqual(['project-type', 'app']);
    }
    expect(visibleSettingsNav(NOTHING, PROJECT_SETTINGS_NAV, BUILD)).toEqual([]);
    expect(settingsEntryHref(APP_ENTRY, { appId: 'b1' })).toBe(projectAppSurfaceHref('b1'));
  });

  it('a regular project offers no App row and answers not-found at its address, for every actor', () => {
    for (const held of [ADMIN, BROWSE, NOTHING]) {
      const rail = visibleSettingsNav(held, PROJECT_SETTINGS_NAV, REGULAR);
      expect(rail.map((e) => e.id)).not.toContain('app');
      expect(resolveSettingsRefusal('app', held, 'regular')).toEqual({ outcome: 'not_found' });
    }
  });

  it('in a build-directly project the guard admits a browser and refuses an actor holding nothing', () => {
    expect(resolveSettingsRefusal('app', BROWSE, 'build_directly')).toBeNull();
    expect(resolveSettingsRefusal('app', ADMIN, 'build_directly')).toBeNull();
    expect(resolveSettingsRefusal('app', NOTHING, 'build_directly')).toEqual({
      outcome: 'permission_refused',
      descriptionKey: 'noAccess.section.app',
      backHref: '/dashboard',
      backLabelKey: null,
    });
  });
});

describe('the real guard over the real datastore', () => {
  it('admits a member who can browse a build-directly project, and the page reads for them', async () => {
    const s = await seed(SURFACE_SCENARIOS.withExpiry);
    const member = await addPerson('viewer', s.projectId);
    signIn(member);
    const ctx = (await getActiveProject())!;
    expect(ctx.project.kind).toBe('build_directly');
    const held = await projectAccessService.getPermissions(ctx.projectId, ctx);
    expect(held.has('project:browse')).toBe(true);
    expect(held.has('project:administer')).toBe(false);
    expect(await guardSettingsPage('app', ctx)).toBeNull();
    expect(visibleSettingsNav(held, PROJECT_SETTINGS_NAV, BUILD).map((e) => e.id)).toEqual([
      'project-type',
      'app',
    ]);
    await drawPage(s.buildId);
    expect(screen.getByRole('heading', { level: 1, name: 'recipe-box' })).toBeTruthy();
  });

  it('answers the settings not-found in a regular project, before any read', async () => {
    const s = await seed(SURFACE_SCENARIOS.withExpiry);
    await projectsService.setActiveProject({
      userId: home.ownerId,
      workspaceId: home.workspaceId,
      projectId: home.projectId,
    });
    signIn(home.ownerId);
    const ctx = (await getActiveProject())!;
    expect(ctx.project.kind).toBe('regular');
    await expect(guardSettingsPage('app', ctx)).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
    await expect(page(s.buildId)).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
    expect(stubs.readGatewayAppKeySpend).not.toHaveBeenCalled();
  });

  it('gives an actor who cannot browse no row and no admission', async () => {
    const s = await seed(SURFACE_SCENARIOS.withExpiry);
    await makeMembersOnly(s.projectId);
    const outsider = await addPerson('member');
    const actor = { userId: outsider, workspaceId: home.workspaceId };
    const held = await projectAccessService.getPermissions(s.projectId, actor);
    expect(held.has('project:browse')).toBe(false);
    expect(visibleSettingsNav(held, PROJECT_SETTINGS_NAV, BUILD).map((e) => e.id)).not.toContain(
      'app',
    );
    const refusal = await guardSettingsPage('app', {
      ...actor,
      projectId: s.projectId,
      project: { kind: 'build_directly' },
    });
    expect(refusal).not.toBeNull();
    render(refusal as ReactElement);
    expect(screen.getByText(raw('en', 'noAccess.section.app') as string)).toBeTruthy();
    expect(screen.queryByTestId('app-surface')).toBeNull();
  });

  it('answers not-found at the address of another project’s app', async () => {
    const mine = await seed(SURFACE_SCENARIOS.withExpiry);
    const theirs = await seed(SURFACE_SCENARIOS.withoutExpiry);
    await projectsService.setActiveProject({
      userId: home.ownerId,
      workspaceId: home.workspaceId,
      projectId: mine.projectId,
    });
    signIn(home.ownerId);
    await expect(page(theirs.buildId)).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
    await expect(page('no-such-build')).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
    expect(stubs.readGatewayAppKeySpend).not.toHaveBeenCalled();
  });
});

describe('the surface, drawn from the read', () => {
  it('draws one labelled region around the boundary, and the expiry with its keep-it action', async () => {
    const s = await seed(SURFACE_SCENARIOS.withExpiry);
    signIn(home.ownerId);
    debit(300_000);
    const { tree } = await drawPage(s.buildId);
    const boundaries = findAll<{ fallback: ReactElement }>(tree, Suspense);
    expect(boundaries).toHaveLength(1);
    expect(boundaries[0]!.props.fallback.type).toBe(AppSurfaceSkeleton);

    const regions = screen.getAllByRole('region');
    expect(regions.map((r) => r.getAttribute('aria-label'))).toEqual([
      'App details',
      'Access place',
    ]);
    const surface = within(regions[0]!);
    expect(surface.getByRole('heading', { level: 1, name: 'recipe-box' })).toBeTruthy();
    const expiry = surface.getByTestId('app-surface-expiry');
    expect(expiry.textContent).toContain('Expires in 6 days 4 hr');
    const keep = within(expiry).getByRole('link', { name: 'Choose a plan to keep it' });
    expect(keep.getAttribute('href')).toBe('/settings/organization/billing');
    expect(surface.queryByTestId('app-surface-starting')).toBeNull();
  });

  it('draws no expiry element at all for an app that carries none', async () => {
    const s = await seed(SURFACE_SCENARIOS.withoutExpiry);
    signIn(home.ownerId);
    await drawPage(s.buildId);
    expect(screen.getByTestId('app-surface-credit')).toBeTruthy();
    expect(screen.queryByTestId('app-surface-expiry')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(document.body.textContent).not.toMatch(/Expires|keep it/);
  });

  it('draws the starting line while the job runs, with the credit block and the Access place standing', async () => {
    const s = await seed(SURFACE_SCENARIOS.starting);
    signIn(home.ownerId);
    await drawPage(s.buildId);
    expect(screen.getByTestId('app-surface-starting').textContent).toBe(
      'The app is still being set up.',
    );
    expect(screen.getByTestId('app-surface-credit')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Access place' })).toBeTruthy();

    cleanup();
    await adminDb.generationJob.update({
      where: { id: s.jobId },
      data: { status: 'succeeded', endedAt: NOW },
    });
    await drawPage(s.buildId);
    expect(screen.queryByTestId('app-surface-starting')).toBeNull();
    expect(screen.getByTestId('app-surface-credit')).toBeTruthy();
  });

  it('draws the read error, never the not-found state, when the gateway read fails', async () => {
    const s = await seed(SURFACE_SCENARIOS.withExpiry);
    signIn(home.ownerId);
    stubs.readGatewayAppKeySpend.mockRejectedValue(new GatewayAppKeyUnavailableError('down'));
    await drawPage(s.buildId);
    const region = within(screen.getByRole('region', { name: 'App details' }));
    expect(region.getByTestId('app-surface-read-error')).toBeTruthy();
    expect(region.getByRole('alert')).toBeTruthy();
    expect(region.getByRole('heading', { level: 1, name: 'recipe-box' })).toBeTruthy();
    expect(region.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByTestId('app-surface-not-found')).toBeNull();
    expect(screen.queryByTestId('app-surface-credit')).toBeNull();
  });

  it('draws spent credits alone, with no meter, for an app whose organisation has a plan', async () => {
    const s = await seed(SURFACE_SCENARIOS.organisationPlan);
    signIn(home.ownerId);
    debit(300_000);
    await drawPage(s.buildId);
    const credit = screen.getByTestId('app-surface-credit');
    expect(credit.textContent).toContain('216 credits');
    expect(credit.textContent).toContain('Uses your organisation’s credits.');
    expect(credit.textContent).not.toContain('/');
  });
});

/** What the surface hands the Access place beside its DTO. */
const PLACE = { projectKey: 'RB', repositoryId: 'repo_1', address: 'recipe-box--acme.motir.site' };

describe('the accessibility contract', () => {
  const dto = (
    used: number,
    over: Partial<ProjectAppSurfaceLiveDto> = {},
  ): ProjectAppSurfaceLiveDto => ({
    name: 'recipe-box',
    starting: false,
    expiresAt: new Date(NOW.getTime() + SURFACE_SCENARIOS.withExpiry.expiresInMs),
    credit: {
      spent: Math.round((used / KEY_BUDGET) * KEY_BUDGET_CREDITS),
      cap: KEY_BUDGET_CREDITS,
      percent: Math.round((used / KEY_BUDGET) * 100),
      band: used >= KEY_BUDGET ? 'reached' : used >= KEY_BUDGET * 0.8 ? 'near_limit' : 'normal',
      source: 'free_allowance',
      nearLimitPercent: 80,
    },
    expired: null,
    ...over,
  });

  it('the components draw no region beside the Access place, which holds the Access setting', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ access: 'members_only', editable: true }));
    renderWithIntl(<AppSurface {...dto(300_000)} {...PLACE} />, { now: NOW });
    const regions = screen.getAllByRole('region');
    expect(regions).toHaveLength(1);
    const access = regions[0]!;
    expect(access.getAttribute('aria-label')).toBe('Access place');
    expect(access.hasAttribute('tabindex')).toBe(false);
    const heading = within(access).getByRole('heading', { level: 2 }).textContent!;
    expect(await within(access).findByRole('radiogroup', { name: heading })).toBeTruthy();
  });

  it.each([
    [300_000, '216 / 1,080 credits · 20%', 'normal'],
    [1_200_000, '864 / 1,080 credits · 80%', 'near_limit'],
    [KEY_BUDGET, '1,080 / 1,080 credits · 100%', 'reached'],
  ])(
    'the meter is a progressbar carrying its values beside the figures (%i)',
    (used, text, band) => {
      renderWithIntl(<AppSurface {...dto(used)} {...PLACE} />, { now: NOW });
      const meter = screen.getByRole('progressbar');
      expect(meter.getAttribute('aria-valuemin')).toBe('0');
      expect(meter.getAttribute('aria-valuemax')).toBe(String(KEY_BUDGET_CREDITS));
      expect(meter.getAttribute('aria-valuenow')).toBe(String(dto(used).credit.spent));
      expect(meter.getAttribute('data-band')).toBe(band);
      // Named by the label and the printed figures, so the two cannot disagree.
      const named = meter
        .getAttribute('aria-labelledby')!
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent);
      expect(named).toEqual(['Credit cost', text]);
      expect(screen.getByTestId('app-surface-credit').textContent).toContain(text);
    },
  );

  it('the expiry reads as text, with one link and no timer role', () => {
    renderWithIntl(<AppSurface {...dto(0)} {...PLACE} />, { now: NOW });
    const expiry = screen.getByTestId('app-surface-expiry');
    expect(expiry.textContent).toContain('Expires in 6 days 4 hr');
    expect(expiry.querySelector('[role="timer"], [aria-live]')).toBeNull();
    expect(within(expiry).getAllByRole('link')).toHaveLength(1);
  });

  it('loading is announced as a status and the read error as an alert', () => {
    renderWithIntl(<AppSurfaceSkeleton />);
    expect(screen.getByRole('status').textContent).toBe('Loading the app…');
    expect(screen.getByTestId('app-surface-loading').getAttribute('aria-busy')).toBe('true');
    cleanup();
    renderWithIntl(<AppSurfaceError name="recipe-box" />);
    expect(screen.getByRole('alert').textContent).toContain('We couldn’t load this app');
  });
});

// Every catalogue key the surface, its states, its rail entry and its guard draw from.
const SURFACE_KEYS = [
  'nav.app',
  'noAccess.section.app',
  'appSurface.regionName',
  'appSurface.starting',
  'appSurface.loading',
  'appSurface.credit.label',
  'appSurface.credit.value',
  'appSurface.credit.spentOnly',
  'appSurface.credit.source.organisation',
  'appSurface.credit.source.free',
  'appSurface.meter.near',
  'appSurface.meter.nearLine',
  'appSurface.meter.out',
  'appSurface.meter.outLineFree',
  'appSurface.expiry.label',
  'appSurface.expiry.end',
  'appSurface.expiry.keep',
  'appSurface.accessPlace',
  'appSurface.readError.title',
  'appSurface.readError.body',
  'appSurface.readError.retry',
  'appSurface.notFound.title',
  'appSurface.notFound.body',
  'appSurface.notFound.back',
] as const;
const FORBIDDEN = /repositor|prototype|仓库|代码库|原型/i;
// The anonymous keep-it variant, the two removed places and a question about a use case.
const WITHDRAWN =
  /sign in to keep|登录以保留|structure|switch to plan|结构面板|切换到计划|use[\s-]?case|用例|使用场景/i;
const ARGS = { spent: 216, cap: 1080, percent: 20, time: '6 days 4 hr' };

const raw = (locale: Locale, key: string): unknown =>
  key
    .split('.')
    .reduce<unknown>(
      (node, part) => (node as Record<string, unknown> | undefined)?.[part],
      getMessagesFor(locale).settings,
    );
const sourceRecord = (locale: Locale): Record<string, string> =>
  JSON.parse(readFileSync(join(process.cwd(), 'messages/sources', `${locale}.json`), 'utf8'));
const designCopy = () => {
  const notes = readFileSync(join(process.cwd(), 'design/build-directly/design-notes.md'), 'utf8');
  return notes.slice(notes.indexOf('### 16.7 Copy'), notes.indexOf('### 16.8'));
};

describe('the copy, from the catalogues', () => {
  it.each(['en', 'zh'] as const)('every string resolves through the translator in %s', (locale) => {
    const t = createTranslator({
      locale,
      messages: getMessagesFor(locale),
      namespace: 'settings',
    } as never) as unknown as (key: string, args: object) => string;
    for (const key of SURFACE_KEYS) {
      const drawn = t(key, ARGS);
      expect(drawn.trim(), key).not.toBe('');
      expect(drawn, key).not.toContain(`settings.${key}`);
      expect(drawn, key).not.toMatch(/\{\w+\}/);
      expect(drawn, key).not.toMatch(FORBIDDEN);
      expect(drawn, key).not.toMatch(WITHDRAWN);
    }
  });

  it('the Chinese strings are the published copy table’s', () => {
    const table = designCopy();
    expect(table).toContain('| Starting line');
    const verbatim = [
      'appSurface.starting',
      'appSurface.regionName',
      'appSurface.credit.label',
      'appSurface.credit.source.free',
      'appSurface.meter.near',
      'appSurface.meter.out',
      'appSurface.expiry.keep',
      'appSurface.loading',
      'appSurface.readError.title',
      'appSurface.readError.body',
      'appSurface.readError.retry',
      'appSurface.notFound.title',
      'appSurface.notFound.body',
      'appSurface.notFound.back',
    ];
    for (const locale of ['en', 'zh'] as const) {
      for (const key of verbatim) expect(table, `${locale} ${key}`).toContain(raw(locale, key));
    }
    expect(raw('zh', 'nav.app')).toBe('应用');
    expect(table).toContain('应用（常规组');
    expect(table).toContain(raw('en', 'appSurface.accessPlace'));
    expect(table).toContain(raw('zh', 'appSurface.accessPlace'));
  });

  it.each(locales.filter((l) => l !== 'en'))(
    '%s holds every key with a recorded source and the shape English has',
    (locale) => {
      const sources = sourceRecord(locale);
      for (const key of SURFACE_KEYS) {
        const english = raw('en', key);
        const translated = raw(locale, key);
        expect(typeof english, key).toBe('string');
        expect(typeof translated, `${locale} ${key}`).toBe('string');
        expect(sources[`settings.${key}`], `${locale} ${key}`).toBe(english);
        expect(
          compareMessageShape(english as string, translated as string, locale),
          `${locale} ${key}`,
        ).toEqual([]);
        expect(translated, `${locale} ${key}`).not.toMatch(FORBIDDEN);
        expect(translated, `${locale} ${key}`).not.toMatch(WITHDRAWN);
      }
    },
  );

  it('what the surface draws in zh carries no forbidden or withdrawn word', async () => {
    const s = await seed(SURFACE_SCENARIOS.withExpiry);
    debit(KEY_BUDGET);
    const dto = (await read(s))!;
    const zh = getMessagesFor('zh') as unknown as Record<string, unknown>;
    renderWithIntl(<AppSurface {...dto} {...PLACE} />, { locale: 'zh', messages: zh, now: NOW });
    const drawn = document.body.textContent!;
    expect(drawn).toContain('已达上限');
    expect(drawn).toContain('选择套餐以保留');
    expect(drawn).not.toMatch(FORBIDDEN);
    expect(drawn).not.toMatch(WITHDRAWN);
  });
});

describe('opening the surface writes nothing', () => {
  it('leaves every row as it was, and asks the gateway only for the spend', async () => {
    const s = await seed(SURFACE_SCENARIOS.starting);
    signIn(home.ownerId);
    const snapshot = async () => ({
      counts: await countSurfaceRows(),
      build: await adminDb.buildRecord.findUniqueOrThrow({ where: { id: s.buildId } }),
      repository: await adminDb.projectRepo.findUniqueOrThrow({ where: { id: s.repositoryId } }),
      job: await adminDb.generationJob.findUniqueOrThrow({ where: { id: s.jobId } }),
      application: await adminDb.hostedApplication.findUniqueOrThrow({
        where: { id: s.applicationId },
      }),
    });
    const before = await snapshot();

    await read(s);
    await projectAppSurfaceService.readSurfaceName(s.buildId, s.projectId, s.actor);
    await drawPage(s.buildId);

    expect(await snapshot()).toEqual(before);
    expect(stubs.readGatewayAppKeySpend).toHaveBeenCalledTimes(2);
    for (const call of stubs.readGatewayAppKeySpend.mock.calls) {
      expect(call).toEqual([s.gatewayKeyRef]);
    }
    for (const write of [
      stubs.mintGatewayAppKey,
      stubs.revokeGatewayAppKey,
      stubs.revokeGatewayAppKeysForProject,
      stubs.liftGatewayAppKeyQuota,
    ]) {
      expect(write).not.toHaveBeenCalled();
    }
  });
});
