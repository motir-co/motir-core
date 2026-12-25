import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The integration gate for the choice step (Story MOTIR-8360 / MOTIR-13106): the chain
// recommendation → record → redirect, against the real datastore, plus the tenancy and
// contract guards around it. It writes no product code. Seams mocked: the session, the
// active-project resolver, the cookie store, `redirect` (a tagged throw, as in Next) and
// the translation loader — everything below the action (service, repository, Postgres,
// RLS) is real.

class RedirectError extends Error {
  constructor(public to: string) {
    super(`REDIRECT:${to}`);
  }
}
const redirect = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirect(to) }));

const cookieStore = vi.hoisted(() => new Map<string, string>());
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined,
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name),
  }),
}));

const acting = vi.hoisted(() => ({
  userId: '',
  workspaceId: '',
  projectId: null as string | null,
  hasProject: true,
}));
vi.mock('@/lib/auth', () => ({
  getSession: async () => ({ user: { id: acting.userId } }),
}));
vi.mock('@/lib/projects', () => ({
  getActiveProject: async () =>
    acting.hasProject
      ? {
          userId: acting.userId,
          workspaceId: acting.workspaceId,
          projectId: acting.projectId,
          project: { onboardingRanAt: null },
        }
      : null,
}));
vi.mock('@/lib/workspaces', () => ({
  getWorkspaceContext: async () => ({ workspaceId: acting.workspaceId }),
}));
vi.mock('@/lib/services/onboardingSubstrateService', () => ({
  readOnboardingSubstrate: async () => ({ itemCount: 0, repositoryConnected: false }),
}));
vi.mock('next-intl/server', () => ({
  getTranslations: async () => (key: string) => (key === 'project.untitled' ? 'Untitled' : key),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { db } from '@/lib/db';
import { PENDING_IDEA_COOKIE } from '@/lib/onboarding/pendingIdea';
import { recommendChoice } from '@/lib/onboarding/recommendChoice';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { projectsService } from '@/lib/services/projectsService';
import OnboardingEntrancePage from '@/app/(onboarding)/onboarding/page';
import { recordChoiceAction } from '@/app/(onboarding)/onboarding/actions';
import {
  readCreateProjectChoiceAction,
  recordCreateProjectChoiceAction,
} from '@/app/(authed)/_project-actions';
import { HOSTING_USE_CASES, isHostingUseCase } from '@/lib/hosting/vocabulary';
import {
  SEED_SOURCE_INITIALISED,
  SEED_SOURCE_PLATFORM_STARTER,
  defaultSeedSourceForRole,
} from '@/lib/projectRepos/vocabulary';
import enMessages from '@/messages/en.json';
import { OnboardingChoiceKind } from '@/generated/prisma/client';
import { createTestUser } from '../fixtures/userFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { isRlsDenial } from '../helpers/sqlstate';

const OWN_USE = 'a booking page for my dog-walking business';
const MULTI =
  'a booking platform many dog-walking businesses use to take bookings from their own customers';

beforeEach(async () => {
  await truncateAuthTables();
  cookieStore.clear();
  redirect.mockReset();
  redirect.mockImplementation((to: string) => {
    throw new RedirectError(to);
  });
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function actAs(name = 'Alpha', identifier = 'ALP') {
  const f = await makeWorkItemFixture({ name, identifier });
  acting.userId = f.ownerId;
  acting.workspaceId = f.workspaceId;
  acting.projectId = f.projectId;
  acting.hasProject = true;
  return f;
}

async function renderPage(query: Record<string, string> = {}) {
  const element = (await OnboardingEntrancePage({
    searchParams: Promise.resolve(query),
  })) as { props: Record<string, unknown> };
  return element.props;
}

function form(fields: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

const rowCount = () => adminDb.onboardingChoice.count();

describe('the recommendation', () => {
  it('own-use → build_directly, multi-tenant → plan, no signal → null, writing nothing', async () => {
    expect(recommendChoice(OWN_USE)).toBe('build_directly');
    expect(recommendChoice(MULTI)).toBe('plan');
    for (const idea of ['', '   \n', 'thing']) expect(recommendChoice(idea)).toBeNull();
    expect(await rowCount()).toBe(0);
  });
});

describe('the entrance page', () => {
  it('hands the carried idea and its recommendation to the screen and records nothing', async () => {
    await actAs();
    cookieStore.set(PENDING_IDEA_COOKIE, OWN_USE);
    const props = await renderPage();
    expect(props).toMatchObject({
      carriedIdea: OWN_USE,
      recommendation: 'build_directly',
      blocked: null,
    });
    expect(await rowCount()).toBe(0);

    cookieStore.set(PENDING_IDEA_COOKIE, MULTI);
    expect(await renderPage()).toMatchObject({ carriedIdea: MULTI, recommendation: 'plan' });
  });

  it('with no cookie carries nothing, recommends nothing and writes nothing', async () => {
    await actAs();
    expect(await renderPage()).toMatchObject({
      carriedIdea: null,
      recommendation: null,
      blocked: null,
    });
    expect(await rowCount()).toBe(0);
  });

  it('says whether the reader may create a project, and neither when that cannot be read', async () => {
    const f = await actAs();
    expect((await renderPage()).canCreateProject).toBe(true);

    const member = await createTestUser();
    await adminDb.workspaceMembership.create({
      data: { userId: member.id, workspaceId: f.workspaceId, workspaceRole: 'member' },
    });
    acting.userId = member.id;
    expect((await renderPage()).canCreateProject).toBe(false);

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(projectsService, 'canOfferCreateProject').mockRejectedValueOnce(new Error('down'));
    expect((await renderPage()).canCreateProject).toBeNull();
    errors.mockRestore();
  });

  it('reads the refusal of the blocked record, exactly as written', async () => {
    const f = await actAs();
    const created = await onboardingChoiceService.createChoice({
      workspaceId: f.workspaceId,
      projectId: f.projectId,
      userId: f.ownerId,
      ideaText: OWN_USE,
      choice: 'build_directly',
    });
    await onboardingChoiceService.recordRefusal(
      created.id,
      { code: 'no_credit', message: 'Add credit to continue.' },
      { workspaceId: f.workspaceId },
    );
    cookieStore.set(PENDING_IDEA_COOKIE, OWN_USE);
    const props = await renderPage({ blocked: created.id });
    expect(props.blocked).toEqual({ code: 'no_credit', message: 'Add credit to continue.' });
    expect((await renderPage()).blocked).toBeNull();
  });

  it('reads a record another workspace wrote as absent', async () => {
    const other = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const foreign = await onboardingChoiceService.createChoice({
      workspaceId: other.workspaceId,
      projectId: other.projectId,
      userId: other.ownerId,
      ideaText: OWN_USE,
      choice: 'build_directly',
    });
    await onboardingChoiceService.recordRefusal(
      foreign.id,
      { code: 'no_credit', message: 'Secret.' },
      { workspaceId: other.workspaceId },
    );
    await actAs();
    expect((await renderPage({ blocked: foreign.id })).blocked).toBeNull();
  });
});

describe('recordChoiceAction', () => {
  it('Build it directly writes one row and redirects to the build path by its id', async () => {
    const f = await actAs();
    let target = '';
    await recordChoiceAction(form({ idea: `  ${OWN_USE}  `, choice: 'build_directly' })).catch(
      (e: RedirectError) => (target = e.to),
    );
    const rows = await adminDb.onboardingChoice.findMany();
    expect(rows).toHaveLength(1);
    expect(target).toBe(`/onboarding/build/${rows[0]!.id}`);
    expect(rows[0]).toMatchObject({
      choice: 'build_directly',
      ideaText: OWN_USE,
      workspaceId: f.workspaceId,
      projectId: f.projectId,
      userId: f.ownerId,
    });
  });

  it('Make a plan writes the plan row, keeps the idea in the cookie and opens discovery', async () => {
    await actAs();
    let target = '';
    await recordChoiceAction(form({ idea: OWN_USE, choice: 'plan' })).catch(
      (e: RedirectError) => (target = e.to),
    );
    expect(target).toBe('/onboarding/discovery');
    // The pick is the person's, never the page's recommendation for this very idea.
    expect(await adminDb.onboardingChoice.findMany()).toEqual([
      expect.objectContaining({ choice: 'plan' }),
    ]);
    expect(cookieStore.get(PENDING_IDEA_COOKIE)).toBe(OWN_USE);
  });

  it('refuses an empty idea and a non-binary choice with a typed failure and no row', async () => {
    await actAs();
    expect(await recordChoiceAction(form({ idea: '  ', choice: 'plan' }))).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await recordChoiceAction(form({ idea: OWN_USE, choice: 'internal_tool' }))).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(redirect).not.toHaveBeenCalled();
    expect(await rowCount()).toBe(0);
  });
});

describe('the create-project question', () => {
  it.each([true, false])(
    'Build it directly writes a project-less row (active project: %s)',
    async (hasProject) => {
      await actAs();
      acting.hasProject = hasProject;
      let target = '';
      await recordCreateProjectChoiceAction(OWN_USE, 'build_directly').catch(
        (e: RedirectError) => (target = e.to),
      );
      const rows = await adminDb.onboardingChoice.findMany();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.projectId).toBeNull();
      expect(target).toBe(`/onboarding/build/${rows[0]!.id}`);
    },
  );

  it('Make a plan writes a project-less row, makes one new project active and seeds discovery', async () => {
    const f = await actAs();
    const before = await adminDb.project.count({ where: { workspaceId: f.workspaceId } });
    let target = '';
    await recordCreateProjectChoiceAction(MULTI, 'plan').catch(
      (e: RedirectError) => (target = e.to),
    );
    expect(target).toBe('/onboarding/discovery');
    const rows = await adminDb.onboardingChoice.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ choice: 'plan', projectId: null });
    expect(await adminDb.project.count({ where: { workspaceId: f.workspaceId } })).toBe(before + 1);
    const membership = await adminDb.workspaceMembership.findFirstOrThrow({
      where: { workspaceId: f.workspaceId, userId: f.ownerId },
    });
    expect(membership.activeProjectId).not.toBe(f.projectId);
    expect(cookieStore.get(PENDING_IDEA_COOKIE)).toBe(MULTI);
  });

  it('reads own refused choice, then null for another person and another workspace', async () => {
    const f = await actAs();
    const own = await onboardingChoiceService.createChoice({
      workspaceId: f.workspaceId,
      projectId: null,
      userId: f.ownerId,
      ideaText: OWN_USE,
      choice: 'build_directly',
    });
    await onboardingChoiceService.recordRefusal(
      own.id,
      { code: 'no_credit', message: 'Add credit.' },
      { workspaceId: f.workspaceId },
    );
    expect(await readCreateProjectChoiceAction(own.id)).toEqual({
      ideaText: OWN_USE,
      refusal: { code: 'no_credit', message: 'Add credit.' },
    });

    // Another person in the same workspace.
    const member = await adminDb.user.create({
      data: { email: 'm@example.com', name: 'M', emailVerified: true },
    });
    await adminDb.workspaceMembership.create({
      data: {
        workspaceId: f.workspaceId,
        userId: member.id,
        workspaceRole: 'member',
      },
    });
    const theirs = await onboardingChoiceService.createChoice({
      workspaceId: f.workspaceId,
      projectId: null,
      userId: member.id,
      ideaText: 'theirs',
      choice: 'plan',
    });
    expect(await readCreateProjectChoiceAction(theirs.id)).toBeNull();

    // Another workspace.
    const other = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const foreign = await onboardingChoiceService.createChoice({
      workspaceId: other.workspaceId,
      projectId: null,
      userId: other.ownerId,
      ideaText: 'foreign',
      choice: 'plan',
    });
    expect(await readCreateProjectChoiceAction(foreign.id)).toBeNull();
  });
});

describe('tenancy of the choice table', () => {
  async function seedTwoTenants() {
    const a = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
    const b = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    for (const [f, n] of [
      [a, 2],
      [b, 1],
    ] as const) {
      for (let i = 0; i < n; i++) {
        await onboardingChoiceService.createChoice({
          workspaceId: f.workspaceId,
          projectId: f.projectId,
          userId: f.ownerId,
          ideaText: `idea ${i}`,
          choice: 'plan',
        });
      }
    }
    return { a, b };
  }

  function bound<T>(
    guc: Record<string, string>,
    fn: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<T>,
  ) {
    return db.$transaction(async (tx) => {
      for (const [k, v] of Object.entries(guc)) {
        await tx.$executeRaw`SELECT set_config(${k}, ${v}, true)`;
      }
      await tx.$executeRawUnsafe('SET LOCAL ROLE motir_app');
      return fn(tx);
    });
  }

  it('scopes reads to the bound workspace and differs from the true population', async () => {
    const { a, b } = await seedTwoTenants();
    const total = await adminDb.onboardingChoice.count();
    const seenA = await bound({ 'app.workspace_id': a.workspaceId }, (tx) =>
      tx.onboardingChoice.findMany(),
    );
    const seenB = await bound({ 'app.workspace_id': b.workspaceId }, (tx) =>
      tx.onboardingChoice.findMany(),
    );
    const unbound = await bound({}, (tx) => tx.onboardingChoice.findMany());
    expect(seenA).toHaveLength(2);
    expect(seenA.every((r) => r.workspaceId === a.workspaceId)).toBe(true);
    expect(seenB).toHaveLength(1);
    expect(unbound).toHaveLength(0);
    expect(total).toBe(3);
    expect(seenA.length).not.toBe(total);
  });

  it('refuses a write tenanted to another workspace (42501)', async () => {
    const { a, b } = await seedTwoTenants();
    await expect(
      bound({ 'app.workspace_id': a.workspaceId }, (tx) =>
        tx.onboardingChoice.create({
          data: {
            workspaceId: b.workspaceId,
            userId: b.ownerId,
            ideaText: 'x',
            choice: 'plan',
          },
        }),
      ),
    ).rejects.toSatisfy(isRlsDenial);
  });

  it('has no system-admin arm: system_admin without a workspace reads zero rows', async () => {
    await seedTwoTenants();
    const rows = await bound({ 'app.system_admin': 'true' }, (tx) =>
      tx.onboardingChoice.findMany(),
    );
    expect(rows).toHaveLength(0);
  });
});

describe('the contract guards', () => {
  it('the choice enum holds exactly build_directly and plan', () => {
    expect(Object.values(OnboardingChoiceKind).sort()).toEqual(['build_directly', 'plan']);
  });

  it('no column or field names a use case', async () => {
    const columns = await adminDb.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'onboarding_choice'`;
    const schema = readFileSync(join(process.cwd(), 'prisma/schema.prisma'), 'utf8');
    const model = /model OnboardingChoice \{[\s\S]*?\n\}/.exec(schema)![0];
    for (const text of [columns.map((c) => c.column_name).join(' '), model]) {
      expect(text).not.toMatch(/use_?case/i);
      for (const useCase of HOSTING_USE_CASES) expect(text).not.toContain(useCase);
    }
  });

  it('the hosting vocabulary and the seed default are unchanged', () => {
    expect([...HOSTING_USE_CASES]).toEqual(['internal_tool', 'mvp', 'planned_product']);
    for (const v of HOSTING_USE_CASES) expect(isHostingUseCase(v)).toBe(true);
    expect(isHostingUseCase('build_directly')).toBe(false);
    expect(isHostingUseCase('plan')).toBe(false);
    expect(defaultSeedSourceForRole('web')).toBe(SEED_SOURCE_PLATFORM_STARTER);
    expect(defaultSeedSourceForRole('api')).toBe(SEED_SOURCE_INITIALISED);
  });

  it('the entrance page imports nothing from motir-ai', () => {
    const source = readFileSync(
      join(process.cwd(), 'app/(onboarding)/onboarding/page.tsx'),
      'utf8',
    );
    const specifiers = [...source.matchAll(/^\s*import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((s) => /motir-ai/.test(s!))).toEqual([]);
  });

  it('the onboarding.choice copy has no marker word and names no use case', () => {
    const choice = enMessages.onboarding.choice as Record<string, unknown>;
    const values: string[] = [];
    (function walk(node: unknown) {
      if (typeof node === 'string') values.push(node);
      else if (node && typeof node === 'object') Object.values(node).forEach(walk);
    })(choice);
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) {
      expect(value).not.toMatch(/\b(prototype|recommended|suggested|default)\b/i);
      expect(value).not.toMatch(/internal tool|\bMVP\b/i);
    }
  });
});
