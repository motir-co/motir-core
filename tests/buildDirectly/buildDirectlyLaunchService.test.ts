import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspacePermissionDeniedError } from '@/lib/workspaces/errors';
import { db } from '@/lib/db';
import {
  BuildLaunchChoiceNotFoundError,
  BuildLaunchNotBuildDirectlyError,
} from '@/lib/buildDirectly/errors';
import {
  ENVIRONMENT_CONFIG_KEY_ENV,
  environmentConfigCrypto,
} from '@/lib/environmentConfig/crypto';
import { GENERATION_ENV } from '@/lib/generationJob/vocabulary';
import { getMessagesFor } from '@/lib/i18n/messages';
import { AiPlanRequiredError } from '@/lib/projectRepos/errors';
import { TenantAppKeyNotMintedError } from '@/lib/tenantAppKeys/errors';
import { PLANNER_MODEL_FALLBACK } from '@/lib/ai/types';
import {
  BUILD_DIRECTLY_LIMITS,
  KEY_ROTATION_HORIZON_MS,
  ORDINARY_APP_CREDIT_BUDGET,
} from '@/lib/hosting/buildDirectlyLimits';
import * as orgPlanReader from '@/lib/services/orgPlanReader';
import { billingService } from '@/lib/services/billingService';
import {
  buildDirectlyLaunchService,
  buildDirectlyProjectName,
  buildDirectlyRepositoryName,
  launchFailureOf,
  type BuildDirectlyLaunchResult,
} from '@/lib/services/buildDirectlyLaunchService';
import { buildRecordService } from '@/lib/services/buildRecordService';
import { environmentConfigService } from '@/lib/services/environmentConfigService';
import { generationJobService } from '@/lib/services/generationJobService';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { projectRepoCreationService } from '@/lib/services/projectRepoCreationService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { projectsService } from '@/lib/services/projectsService';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { seedRegistryService } from '@/lib/services/seedRegistryService';
import { tenantAppKeyService } from '@/lib/services/tenantAppKeyService';
import { workspaceNameClaimService } from '@/lib/services/workspaceNameClaimService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { createTestUser } from '../fixtures/userFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { seedMotirRepository } from '../helpers/motirRepository';
import { truncateAuthTables } from '../helpers/db';

// THE BUILD-DIRECTLY LAUNCH (MOTIR-13210) against the real datastore. The OUTWARD boundaries
// are the faked ones, as the shipped suites fake them: GitHub provisioning (the repository
// creation door — it appends a REAL row, the host's repositories are a set the fake keeps),
// the gateway app-key mint and the motir-ai billing read, and the job's container boot.

/** The catalogue's refusal copy for a locale, read the way the launch reads it. */
function copyOf(
  locale: 'en' | 'zh',
  key: 'noCredit' | 'exhausted' | 'liveAppCap' | 'expired',
): string {
  const messages = getMessagesFor(locale) as unknown as {
    onboarding: { build: { refusal: Record<string, string> } };
  };
  return messages.onboarding.build.refusal[key]!;
}

const IDEA = 'A tracker for the stock in our shop';
const QUICK = { timeoutMs: 40, intervalMs: 5 };

let f: Awaited<ReturnType<typeof makeWorkItemFixture>>;
let logs: string[];
// The launch stores the minted key encrypted (MOTIR-13590), so it needs the key the
// environment-config suites stub.
const savedConfigKey = process.env[ENVIRONMENT_CONFIG_KEY_ENV];

/** The fakes' state: what exists "outside" the database. */
const host = { repos: new Set<string>(), keys: new Map<number, string>(), nextKey: 1, nextJob: 1 };
const calls = {
  create: [] as Array<{ projectKey: string; name: string; starterKey?: string; hosting?: unknown }>,
  mint: [] as Array<Record<string, unknown>>,
  revoke: [] as Array<Record<string, unknown>>,
  jobs: [] as Array<Record<string, unknown>>,
};
const mode = {
  access: { applicable: true, balance: 100, hasPaidAiPlan: true } as
    | { applicable: boolean; balance: number; hasPaidAiPlan: boolean }
    | Error,
  repo: 'ok' as 'ok' | 'failed' | 'plan_required' | 'unsettled',
  mint: 'ok' as 'ok' | 'refused',
  mintDelayMs: 0,
  job: 'ok' as 'ok' | 'typed' | 'raw',
  onMint: null as null | (() => Promise<void>),
  onJob: null as null | (() => Promise<void>),
};

function resetFakes() {
  host.repos.clear();
  host.keys.clear();
  host.nextKey = 1;
  host.nextJob = 1;
  calls.create = [];
  calls.mint = [];
  calls.revoke = [];
  calls.jobs = [];
  mode.access = { applicable: true, balance: 100, hasPaidAiPlan: true };
  mode.repo = 'ok';
  mode.mint = 'ok';
  mode.mintDelayMs = 0;
  mode.job = 'ok';
  mode.onMint = null;
  mode.onJob = null;
}

function installFakes() {
  vi.spyOn(billingService, 'getAiAccessForContext').mockImplementation(async () => {
    if (mode.access instanceof Error) throw mode.access;
    return { ...mode.access } as never;
  });
  vi.spyOn(seedRegistryService, 'listActiveEntries').mockResolvedValue([]);
  vi.spyOn(projectRepoCreationService, 'createProjectRepositoryFromStarter').mockImplementation(
    async (args, ctx) => {
      calls.create.push(args);
      const project = await projectsService.getByKey(args.projectKey, ctx);
      if (mode.repo === 'plan_required') throw new AiPlanRequiredError('A paid AI plan is needed.');
      const existing = (await projectRepoSetService.listByProject(project.id, ctx)).find(
        (r) => r.name === args.name,
      );
      const row =
        existing ??
        (await projectRepoSetService.addRow(
          project.id,
          { name: args.name, role: args.role, seedSource: 'initialised' },
          ctx,
        ));
      if (mode.repo === 'failed') {
        return {
          outcome: 'failed' as const,
          row: { ...row, state: 'failed' as const },
          establish: {
            outcome: 'failed' as const,
            failureCode: 'github_unavailable',
            failureReason: 'GitHub did not answer.',
          },
        };
      }
      if (mode.repo === 'unsettled') {
        return {
          outcome: 'created' as const,
          row: { ...row, state: 'proposed' as const },
          establish: { outcome: 'created' as const, failureCode: null, failureReason: null },
        };
      }
      const adopted = host.repos.has(args.name);
      host.repos.add(args.name);
      return {
        outcome: existing
          ? ('already_settled' as const)
          : adopted
            ? ('adopted' as const)
            : ('created' as const),
        row: { ...row, state: 'created' as const },
        establish: { outcome: 'created' as const, failureCode: null, failureReason: null },
      };
    },
  );
  vi.spyOn(tenantAppKeyService, 'mintAppKey').mockImplementation(async (input) => {
    calls.mint.push(input as never);
    if (mode.mintDelayMs) await new Promise((r) => setTimeout(r, mode.mintDelayMs));
    if (mode.mint === 'refused') {
      throw new TenantAppKeyNotMintedError('refused', 'the gateway refused', 'app_key_not_minted');
    }
    const keyId = host.nextKey++;
    const key = `sk-launch-secret-${keyId}`;
    host.keys.set(keyId, key);
    if (mode.onMint) await mode.onMint();
    return {
      key,
      keyId,
      projectId: input.projectId,
      payingOrganizationId: input.payingOrganizationId,
      expiresAt: input.expiresAt,
      lane: 'app',
    };
  });
  vi.spyOn(tenantAppKeyService, 'revokeAppKeys').mockImplementation(async (target) => {
    calls.revoke.push(target);
    if ('keyId' in target) return { revoked: host.keys.delete(target.keyId) ? 1 : 0 };
    return { revoked: 0 };
  });
  vi.spyOn(generationJobService, 'startFirstBuildGeneration').mockImplementation(async (input) => {
    calls.jobs.push(input as never);
    if (mode.onJob) await mode.onJob();
    if (mode.job === 'typed') {
      throw new TenantAppKeyNotMintedError('unavailable', 'the fleet is unavailable');
    }
    if (mode.job === 'raw') throw new Error('raw internal failure with detail');
    const job = await adminDb.generationJob.create({
      data: {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        projectRepositoryId: input.projectRepositoryId,
        hostingUseCase: 'mvp',
        reportTokenHash: `hash-${host.nextJob++}`,
      },
    });
    return { generationJobId: job.id };
  });
}

beforeEach(async () => {
  await truncateAuthTables();
  process.env[ENVIRONMENT_CONFIG_KEY_ENV] = 'd'.repeat(64);
  resetFakes();
  f = await makeWorkItemFixture({ name: 'Shop', identifier: 'SHOP' });
  logs = [];
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  installFakes();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedConfigKey === undefined) delete process.env[ENVIRONMENT_CONFIG_KEY_ENV];
  else process.env[ENVIRONMENT_CONFIG_KEY_ENV] = savedConfigKey;
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function makeChoice(
  over: { choice?: string; projectId?: string | null; userId?: string; idea?: string } = {},
) {
  const row = await onboardingChoiceService.createChoice({
    workspaceId: f.workspaceId,
    projectId: over.projectId ?? null,
    userId: over.userId ?? f.ownerId,
    ideaText: over.idea ?? IDEA,
    choice: over.choice ?? 'build_directly',
  });
  return row.id;
}

function launch(choiceId: string, extra: { locale?: 'en' | 'zh' } = {}) {
  return buildDirectlyLaunchService.launchBuildDirectly({
    choiceId,
    userId: f.ownerId,
    workspaceId: f.workspaceId,
    locale: extra.locale ?? 'en',
    wait: QUICK,
  });
}

const counts = async () => ({
  projects: await adminDb.project.count({ where: { kind: 'build_directly' } }),
  rows: await adminDb.projectRepo.count(),
  records: await adminDb.buildRecord.count(),
  jobs: await adminDb.generationJob.count(),
});
const NOTHING = { projects: 0, rows: 0, records: 0, jobs: 0 };

async function expectNothingElseHappened() {
  expect(calls.create).toEqual([]);
  expect(calls.mint).toEqual([]);
  expect(calls.revoke).toEqual([]);
  expect(calls.jobs).toEqual([]);
  expect(await counts()).toEqual(NOTHING);
}

function expectNoKeyValue(...things: unknown[]) {
  const text = JSON.stringify(things) + logs.join('\n');
  expect(text).not.toContain('sk-launch-secret');
}

/** The builder keeps the organization membership and loses the Manager role. */
async function demoteOwner(role: 'member' | 'viewer') {
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId: f.ownerId, workspaceId: f.workspaceId } },
    data: { workspaceRole: role },
  });
  const { organizationId } = await adminDb.workspace.findUniqueOrThrow({
    where: { id: f.workspaceId },
  });
  await adminDb.organizationMembership.updateMany({
    where: { userId: f.ownerId, organizationId },
    data: { role: 'member' },
  });
}

const record = (choiceId: string) => adminDb.buildRecord.findUniqueOrThrow({ where: { choiceId } });

describe('the choice gate', () => {
  it('refuses an unknown id and another person’s choice, writing nothing', async () => {
    await expect(launch('nope')).rejects.toBeInstanceOf(BuildLaunchChoiceNotFoundError);
    const other = await createTestUser({ email: 'other@example.com' });
    const theirs = await onboardingChoiceService.createChoice({
      workspaceId: f.workspaceId,
      userId: other.id,
      ideaText: IDEA,
      choice: 'build_directly',
    });
    await expect(launch(theirs.id)).rejects.toBeInstanceOf(BuildLaunchChoiceNotFoundError);
    await expectNothingElseHappened();
  });

  it('refuses a choice from another workspace', async () => {
    const b = await makeWorkItemFixture({ name: 'Other', identifier: 'OTH' });
    const foreign = await onboardingChoiceService.createChoice({
      workspaceId: b.workspaceId,
      userId: b.ownerId,
      ideaText: IDEA,
      choice: 'build_directly',
    });
    await expect(launch(foreign.id)).rejects.toBeInstanceOf(BuildLaunchChoiceNotFoundError);
    await expectNothingElseHappened();
  });

  it('refuses a plan pick and leaves the choice unchanged', async () => {
    const id = await makeChoice({ choice: 'plan' });
    await expect(launch(id)).rejects.toBeInstanceOf(BuildLaunchNotBuildDirectlyError);
    await expectNothingElseHappened();
    const choice = await onboardingChoiceService.getChoice(id, f.ctx);
    expect(choice).toMatchObject({ refusalCode: null, refusalMessage: null });
  });
});

describe('the create-project permission (MOTIR-13485)', () => {
  const asMember = () => demoteOwner('member');

  it.each(['member', 'viewer'] as const)(
    'refuses a workspace %s and leaves no project, repository, key, job or record',
    async (role) => {
      const id = await makeChoice();
      await demoteOwner(role);
      await expect(launch(id)).rejects.toBeInstanceOf(WorkspacePermissionDeniedError);
      await expectNothingElseHappened();
      expect(await adminDb.onboardingChoice.findUniqueOrThrow({ where: { id } })).toMatchObject({
        projectId: null,
      });
    },
  );

  it('refuses Try again on a failed build, leaving its record as it stands', async () => {
    mode.repo = 'failed';
    const id = await makeChoice();
    await launch(id);
    const before = await record(id);
    const made = { create: calls.create.length, mint: calls.mint.length, jobs: calls.jobs.length };
    mode.repo = 'ok';
    await asMember();
    await expect(launch(id)).rejects.toBeInstanceOf(WorkspacePermissionDeniedError);
    expect(await record(id)).toEqual(before);
    expect({
      create: calls.create.length,
      mint: calls.mint.length,
      jobs: calls.jobs.length,
    }).toEqual(made);
  });

  it('still opens a build that is already launched', async () => {
    const id = await makeChoice();
    const first = await launch(id);
    await asMember();
    expect(await launch(id)).toEqual(first);
    expect(calls.jobs).toHaveLength(1);
  });
});

describe('a launch with credit', () => {
  it('creates one project, one row, one key and one job, and settles one launched record', async () => {
    const id = await makeChoice();
    const result = await launch(id);

    const project = await adminDb.project.findFirstOrThrow({ where: { kind: 'build_directly' } });
    const row = await adminDb.projectRepo.findFirstOrThrow({ where: { projectId: project.id } });
    const job = await adminDb.generationJob.findFirstOrThrow();
    expect(result).toEqual({
      outcome: 'launched',
      projectId: project.id,
      repositoryId: row.id,
      jobId: job.id,
    });
    expect(project.name).toBe(IDEA);
    expect(await counts()).toEqual({ projects: 1, rows: 1, records: 1, jobs: 1 });

    // the active project is the new one
    expect((await projectsService.getActiveProject(f.ownerId, f.workspaceId))?.id).toBe(project.id);

    // the repository row: web role, the derived hosting values, named from the slug
    expect(calls.create).toHaveLength(1);
    expect(calls.create[0]).toMatchObject({
      projectKey: project.identifier,
      name: project.slug,
      role: 'web',
      hosting: {
        target: 'serverless',
        size: 'small',
        useCase: expect.stringMatching(/^(mvp|internal_tool)$/),
      },
    });
    expect(typeof calls.create[0]!.starterKey).toBe('string');

    // the key: one mint, bound to the project and the workspace's paying organisation
    const workspace = await adminDb.workspace.findUniqueOrThrow({ where: { id: f.workspaceId } });
    expect(calls.mint).toHaveLength(1);
    expect(calls.mint[0]).toMatchObject({
      projectId: project.id,
      payingOrganizationId: workspace.organizationId,
      // The fixture's organisation reads as exempt, which is holding a plan: no ceiling.
      quota: null,
      models: [PLANNER_MODEL_FALLBACK],
    });
    expect((calls.mint[0]!.expiresAt as Date).getTime()).toBeGreaterThan(Date.now());

    // the job: the idea, the row and the key value as the gateway token
    expect(calls.jobs).toEqual([
      {
        workspaceId: f.workspaceId,
        projectId: project.id,
        projectRepositoryId: row.id,
        idea: IDEA,
        gatewayToken: 'sk-launch-secret-1',
      },
    ]);

    const rec = await record(id);
    expect(rec).toMatchObject({
      outcome: 'launched',
      userId: f.ownerId,
      projectId: project.id,
      repositoryId: row.id,
      hostingUseCase:
        calls.create[0]!.hosting && (calls.create[0]!.hosting as { useCase: string }).useCase,
      gatewayKeyRef: 1,
      generationJobId: job.id,
      failureCode: null,
      failureMessage: null,
    });
    expectNoKeyValue(result, rec);
  });

  describe('the workspace’s motir.site name (MOTIR-13495)', () => {
    const names = () => adminDb.publicAddress.findMany({ where: { workspaceId: f.workspaceId } });

    beforeEach(async () => {
      vi.stubEnv('MOTIR_CLOUD', 'true');
      vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', 'motir.example');
      // The creation door is faked here, so its row never reaches `created`.
      await seedMotirRepository({ workspaceId: f.workspaceId });
    });
    afterEach(() => vi.unstubAllEnvs());

    it('is claimed before the key is minted, and once however often the choice is opened', async () => {
      const id = await makeChoice();
      let atMint: string[] = [];
      mode.onMint = async () => {
        atMint = (await names()).map((n) => n.hostname);
      };
      expect((await launch(id)).outcome).toBe('launched');
      expect(atMint).toEqual(['shop.motir.example']);

      const claim = vi.spyOn(workspaceNameClaimService, 'claimForDirectBuildLaunch');
      expect((await launch(id)).outcome).toBe('launched');
      expect(claim).not.toHaveBeenCalled();
      expect(await names()).toHaveLength(1);
    });

    it.each([
      ['answered as not claimed', async () => ({ outcome: 'not_claimed', code: 'no_free_label' })],
      [
        'thrown',
        async () => {
          throw new TypeError('the store is down');
        },
      ],
    ])('does not stop the launch when it is %s, and says why in the log', async (_name, answer) => {
      vi.spyOn(workspaceNameClaimService, 'claimForDirectBuildLaunch').mockImplementation(
        answer as typeof workspaceNameClaimService.claimForDirectBuildLaunch,
      );
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect((await launch(await makeChoice())).outcome).toBe('launched');
      expect(calls.jobs).toHaveLength(1);
      expect(warned).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('no name was claimed'),
        { workspaceId: f.workspaceId, code: expect.stringMatching(/^(no_free_label|TypeError)$/) },
      );
    });
  });

  it('answers a repeat of a launched choice and starts nothing', async () => {
    const id = await makeChoice();
    const first = await launch(id);
    const mintsBefore = calls.mint.length;
    const second = await launch(id);
    expect(second).toEqual(first);
    expect(calls.mint).toHaveLength(mintsBefore);
    expect(calls.jobs).toHaveLength(1);
    expect(calls.create).toHaveLength(1);
    expect(await counts()).toEqual({ projects: 1, rows: 1, records: 1, jobs: 1 });
  });

  it('names the project from the first line of the idea and clamps a long one', async () => {
    const id = await makeChoice({ idea: `${'x'.repeat(200)}\nsecond line` });
    await launch(id);
    const project = await adminDb.project.findFirstOrThrow({ where: { kind: 'build_directly' } });
    expect(project.name.length).toBeLessThanOrEqual(60);
    expect(project.name.endsWith('…')).toBe(true);
    expect(project.name).not.toContain('second');
  });

  it('does not refuse when the paywall does not apply', async () => {
    mode.access = { applicable: false, balance: 0, hasPaidAiPlan: false };
    const result = await launch(await makeChoice());
    expect(result.outcome).toBe('launched');
  });
});

/**
 * The builder's standing, at the plan read behind it; no project makes them a member. A
 * member's organisation has no plan unless `memberPlan` says it holds one (`active`) or that
 * its plan cannot be read (`unknown`).
 */
async function buildsAs(
  standing: 'free' | 'paying' | 'member' | 'unknown',
  memberPlan: 'none' | 'active' | 'unknown' = 'none',
) {
  await adminDb.projectMembership.deleteMany({ where: { userId: f.ownerId } });
  if (standing === 'member') {
    await adminDb.projectMembership.create({
      data: { projectId: f.projectId, userId: f.ownerId, workspaceId: f.workspaceId },
    });
  }
  const unreadable = standing === 'unknown' || (standing === 'member' && memberPlan === 'unknown');
  const status =
    standing === 'paying' || (standing === 'member' && memberPlan === 'active') ? 'active' : null;
  vi.spyOn(orgPlanReader, 'readOrgPlan').mockResolvedValue(
    unreadable
      ? { kind: 'unknown' }
      : ({ kind: 'subscription', subscription: { status } } as never),
  );
}

describe('the limits', () => {
  const FREE = BUILD_DIRECTLY_LIMITS.free;

  it('writes a free builder’s expiry and mints the key with it and the free budget', async () => {
    await buildsAs('free');
    const from = Date.now();
    const id = await makeChoice();
    expect((await launch(id)).outcome).toBe('launched');
    const { claimedAt, expiresAt, standingUnreadable } = await record(id);
    // Counted from the claim, to the millisecond (MOTIR-13395).
    expect(expiresAt!.getTime()).toBe(claimedAt.getTime() + FREE.lifetimeMs);
    expect(expiresAt!.getTime()).toBeGreaterThanOrEqual(from + FREE.lifetimeMs);
    expect(expiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + FREE.lifetimeMs);
    expect(standingUnreadable).toBe(false);
    expect(calls.mint[0]).toMatchObject({
      expiresAt,
      quota: FREE.perAppCreditBudget,
      models: [PLANNER_MODEL_FALLBACK],
    });
  });

  it.each([
    ['a paying builder', 'paying', 'none', null],
    ['a member of an organisation with a plan', 'member', 'active', null],
    ['a member of an organisation with no plan', 'member', 'none', ORDINARY_APP_CREDIT_BUDGET],
    ['a member whose plan cannot be read', 'member', 'unknown', ORDINARY_APP_CREDIT_BUDGET],
  ] as const)(
    'gives %s no expiry, a key at the rotation horizon, and the budget its organisation’s plan decides',
    async (_name, standing, memberPlan, budget) => {
      await buildsAs(standing, memberPlan);
      const from = Date.now();
      const id = await makeChoice();
      await launch(id);
      const rec = await record(id);
      expect(rec.expiresAt).toBeNull();
      expect(rec.standingUnreadable).toBe(false);
      const { expiresAt, quota } = calls.mint[0] as { expiresAt: Date; quota: number | null };
      expect(expiresAt.getTime()).toBeGreaterThanOrEqual(from + KEY_ROTATION_HORIZON_MS);
      expect(quota).toBe(budget);
    },
  );

  // The real service and client in the loop: what the gateway is actually sent.
  it.each([
    ['a paying builder', 'paying', 'none', { unlimitedQuota: true }],
    ['a member of an organisation with a plan', 'member', 'active', { unlimitedQuota: true }],
    ['a free builder', 'free', 'none', { quota: FREE.perAppCreditBudget }],
    [
      'a member of an organisation with no plan',
      'member',
      'none',
      { quota: ORDINARY_APP_CREDIT_BUDGET },
    ],
    [
      'a member whose plan cannot be read',
      'member',
      'unknown',
      { quota: ORDINARY_APP_CREDIT_BUDGET },
    ],
    ['a builder whose plan cannot be read', 'unknown', 'none', { quota: FREE.perAppCreditBudget }],
  ] as const)(
    'sends the gateway the mint body for %s',
    async (_name, standing, memberPlan, limit) => {
      await buildsAs(standing, memberPlan);
      vi.mocked(tenantAppKeyService.mintAppKey).mockRestore();
      vi.stubEnv('MOTIR_GATEWAY_URL', 'https://gateway.test');
      vi.stubEnv('MOTIR_APP_KEY_MINT_SECRET', 'app-key-mint-secret-value-of-enough-length');
      const bodies: Record<string, unknown>[] = [];
      const realFetch = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).startsWith('https://gateway.test/api/motir/app-keys')) {
          return realFetch(input, init);
        }
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        return new Response(
          JSON.stringify({
            key: 'sk-real-client',
            keyId: 77,
            lane: 'app',
            expiresAt: body['expiresAt'],
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      });
      try {
        const id = await makeChoice();
        await launch(id);
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toMatchObject({ ...limit, models: [PLANNER_MODEL_FALLBACK] });
        expect('quota' in bodies[0]!).toBe('quota' in limit);
        expect('unlimitedQuota' in bodies[0]!).toBe('unlimitedQuota' in limit);
        expect((await record(id)).standingUnreadable).toBe(standing === 'unknown');
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    },
  );

  it('applies the free row and says so when the standing cannot be read', async () => {
    await buildsAs('unknown');
    const id = await makeChoice();
    expect((await launch(id)).outcome).toBe('launched');
    const rec = await record(id);
    expect(rec).toMatchObject({ standingUnreadable: true, expiresAt: expect.any(Date) });
    expect(calls.mint[0]).toMatchObject({
      expiresAt: rec.expiresAt,
      quota: FREE.perAppCreditBudget,
    });
  });

  it('keeps the expiry when the first create fails, and a retry rewrites it with the key', async () => {
    await buildsAs('free');
    vi.spyOn(projectsService, 'createProject').mockRejectedValueOnce(new Error('down'));
    const id = await makeChoice();
    expect((await launch(id)).outcome).toBe('failed');
    const failedAt = (await record(id)).expiresAt!;
    expect(failedAt).toEqual(expect.any(Date));

    expect((await launch(id)).outcome).toBe('launched');
    const { expiresAt } = await record(id);
    expect(expiresAt!.getTime()).toBeGreaterThan(failedAt.getTime());
    expect(calls.mint.map((m) => m.expiresAt)).toEqual([expiresAt]);
  });

  it('clears the expiry when the retry’s builder is paying', async () => {
    await buildsAs('free');
    mode.mint = 'refused';
    const id = await makeChoice();
    await launch(id);
    expect((await record(id)).expiresAt).not.toBeNull();
    await buildsAs('paying');
    mode.mint = 'ok';
    expect((await launch(id)).outcome).toBe('launched');
    expect((await record(id)).expiresAt).toBeNull();
  });

  it.each([
    ['has expired', { expiredAt: new Date() }],
    ['is being taken down', { releaseStartedAt: new Date() }],
  ])('never starts again a build whose app %s, and says so in the language', async (_l, data) => {
    await buildsAs('free');
    mode.repo = 'failed';
    const id = await makeChoice();
    await launch(id);
    await adminDb.buildRecord.update({ where: { choiceId: id }, data });
    mode.repo = 'ok';
    expect(await launch(id, { locale: 'zh' })).toMatchObject({
      outcome: 'failed',
      failureCode: 'build_expired',
    });
    expect((await record(id)).failureMessage).toBe(copyOf('zh', 'expired'));
    expect(calls.create).toHaveLength(1);
    expect(calls.mint).toEqual([]);
  });
});

describe('the credit gate', () => {
  it('records no_credit with the localized copy and creates nothing', async () => {
    mode.access = { applicable: true, balance: 0, hasPaidAiPlan: false };
    const id = await makeChoice();
    const result = await launch(id, { locale: 'zh' });
    const copy = copyOf('zh', 'noCredit');
    expect(result).toEqual({
      outcome: 'refused',
      choiceId: id,
      code: 'no_credit',
      message: copy,
      entrance: 'create_project',
    });
    expect(copy).not.toBe(copyOf('en', 'noCredit'));
    expect(await onboardingChoiceService.getChoice(id, f.ctx)).toMatchObject({
      refusalCode: 'no_credit',
      refusalMessage: copy,
    });
    await expectNothingElseHappened();
  });

  it('records budget_exhausted for a paid plan and names the choice step when the choice has a project', async () => {
    mode.access = { applicable: true, balance: -5, hasPaidAiPlan: true };
    const id = await makeChoice({ projectId: f.projectId });
    const result = await launch(id);
    expect(result).toMatchObject({
      outcome: 'refused',
      code: 'budget_exhausted',
      message: copyOf('en', 'exhausted'),
      entrance: 'onboarding_choice',
    });
    await expectNothingElseHappened();
  });

  it('on a retry leaves the failed record as it stands and records the refusal', async () => {
    mode.mint = 'refused';
    const id = await makeChoice();
    expect((await launch(id)).outcome).toBe('failed');
    const before = await record(id);

    mode.access = { applicable: true, balance: 0, hasPaidAiPlan: true };
    const result = await launch(id);
    expect(result).toMatchObject({ outcome: 'refused', code: 'budget_exhausted' });
    expect(await record(id)).toEqual(before);
    expect(await onboardingChoiceService.getChoice(id, f.ctx)).toMatchObject({
      refusalCode: 'budget_exhausted',
    });
  });

  it('settles a failed record, with no refusal, when the billing read itself fails', async () => {
    mode.access = new Error('motir-ai is down');
    const id = await makeChoice();
    const result = await launch(id);
    expect(result).toMatchObject({
      outcome: 'failed',
      projectId: null,
      failureCode: 'billing_unavailable',
    });
    expect(await counts()).toEqual({ ...NOTHING, records: 1 });
    expect(await record(id)).toMatchObject({
      outcome: 'failed',
      failureCode: 'billing_unavailable',
    });
    expect(await onboardingChoiceService.getChoice(id, f.ctx)).toMatchObject({ refusalCode: null });
    expect(calls.mint).toEqual([]);
  });
});

describe('the live-app cap', () => {
  const CAP = BUILD_DIRECTLY_LIMITS.free.liveAppCap;

  async function liveApps(count: number, over: Record<string, unknown> = {}) {
    for (let i = 0; i < count; i += 1) {
      await adminDb.buildRecord.create({
        data: {
          workspaceId: f.workspaceId,
          userId: f.ownerId,
          choiceId: `live-${i}-${Math.random()}`,
          outcome: 'launched',
          claimedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
          ...over,
        },
      });
    }
  }

  it('launches one below the cap and refuses at it, creating nothing', async () => {
    await buildsAs('free');
    await liveApps(CAP - 1);
    expect((await launch(await makeChoice())).outcome).toBe('launched');

    const before = await counts();
    const id = await makeChoice();
    for (const locale of ['en', 'zh'] as const) {
      const message = copyOf(locale, 'liveAppCap');
      expect(await launch(id, { locale })).toEqual({
        outcome: 'refused',
        choiceId: id,
        code: 'live_app_cap',
        message,
        entrance: 'create_project',
      });
      expect(await onboardingChoiceService.getChoice(id, f.ctx)).toMatchObject({
        refusalCode: 'live_app_cap',
        refusalMessage: message,
      });
    }
    expect(await counts()).toEqual(before);
    expect(calls.mint).toHaveLength(1);

    // An app that was taken down frees its slot, and the same choice launches.
    await adminDb.buildRecord.updateMany({
      where: { choiceId: { startsWith: 'live-0' } },
      data: { expiredAt: new Date() },
    });
    expect((await launch(id)).outcome).toBe('launched');
  });

  it('counts only the builder’s own apps that expire', async () => {
    await buildsAs('free');
    const other = await createTestUser({ email: 'other@example.com' });
    await liveApps(CAP, { userId: other.id });
    await liveApps(CAP, { expiresAt: null });
    expect((await launch(await makeChoice())).outcome).toBe('launched');
  });

  it.each(['paying', 'member'] as const)('never counts a %s builder', async (standing) => {
    await buildsAs(standing);
    await liveApps(CAP);
    const count = vi.spyOn(buildRecordService, 'countLiveInScope');
    expect((await launch(await makeChoice())).outcome).toBe('launched');
    expect(count).not.toHaveBeenCalled();
  });

  it('applies to a builder whose standing cannot be read', async () => {
    await buildsAs('unknown');
    await liveApps(CAP - 1);
    expect((await launch(await makeChoice())).outcome).toBe('launched');
    expect(await launch(await makeChoice())).toMatchObject({ code: 'live_app_cap' });
  });

  it('lets a choice retry into its own slot, and refuses a different one', async () => {
    await buildsAs('free');
    await liveApps(CAP - 1);
    mode.mint = 'refused';
    const id = await makeChoice();
    expect((await launch(id)).outcome).toBe('failed');
    expect(await launch(await makeChoice())).toMatchObject({ code: 'live_app_cap' });
    mode.mint = 'ok';
    expect((await launch(id)).outcome).toBe('launched');
  });

  it('gives no slot back to a retry whose own record holds none', async () => {
    await buildsAs('free');
    mode.access = new Error('billing down');
    const id = await makeChoice();
    expect((await launch(id)).outcome).toBe('failed');
    mode.access = { applicable: true, balance: 100, hasPaidAiPlan: false };
    await liveApps(CAP);
    expect(await launch(id)).toMatchObject({ code: 'live_app_cap' });
  });
});

describe('failure seams', () => {
  it('a failed project creation settles a failed record and creates nothing else', async () => {
    vi.spyOn(projectsService, 'createProject').mockRejectedValueOnce(
      new Error('prisma: connection reset (secret detail)'),
    );
    const id = await makeChoice();
    const result = await launch(id);
    expect(result).toEqual({
      outcome: 'failed',
      projectId: null,
      failureCode: 'launch_failed',
      failureMessage: 'The build could not be started.',
      entrance: 'create_project',
    });
    expect(JSON.stringify(result)).not.toContain('secret detail');
    expect(await counts()).toEqual({ ...NOTHING, records: 1 });
    expect(calls.create).toEqual([]);
    expect(calls.mint).toEqual([]);
    expect(calls.jobs).toEqual([]);
  });

  it('a failed repository ends as one failed record with the shipped code, minting nothing', async () => {
    mode.repo = 'failed';
    const id = await makeChoice();
    const result = await launch(id);
    expect(result).toMatchObject({
      outcome: 'failed',
      failureCode: 'github_unavailable',
      failureMessage: 'GitHub did not answer.',
    });
    expect(calls.mint).toEqual([]);
    expect(calls.jobs).toEqual([]);
    expect(await record(id)).toMatchObject({
      outcome: 'failed',
      failureCode: 'github_unavailable',
    });
  });

  it('an organisation without a paid AI plan is the same stated failure', async () => {
    mode.repo = 'plan_required';
    const result = await launch(await makeChoice());
    expect(result).toMatchObject({ outcome: 'failed', failureCode: 'ai_plan_required' });
    expect(calls.mint).toEqual([]);
    expect(calls.jobs).toEqual([]);
  });

  it('a refused mint removes the established row, issues no revoke and records the failure', async () => {
    mode.mint = 'refused';
    const id = await makeChoice();
    const result = await launch(id);
    expect(result).toMatchObject({ outcome: 'failed', failureCode: 'app_key_refused' });
    expect(await adminDb.projectRepo.count()).toBe(0);
    expect(calls.revoke).toEqual([]);
    expect(calls.jobs).toEqual([]);
    expect(await record(id)).toMatchObject({
      outcome: 'failed',
      repositoryId: null,
      gatewayKeyRef: null,
    });
    expect(host.repos.size).toBe(1); // the repository itself stays on the host
  });

  it('a failed job start revokes the key by its id and removes the row', async () => {
    mode.job = 'typed';
    const id = await makeChoice();
    const result = await launch(id);
    expect(result).toMatchObject({ outcome: 'failed', failureCode: 'app_key_unavailable' });
    expect(calls.revoke).toEqual([{ keyId: 1 }]);
    expect(host.keys.size).toBe(0);
    expect(await adminDb.projectRepo.count()).toBe(0);
    expect(await adminDb.generationJob.count()).toBe(0);
    const rec = await record(id);
    expect(rec).toMatchObject({ outcome: 'failed', gatewayKeyRef: null, repositoryId: null });
    expect(rec.projectId).not.toBeNull();
    expectNoKeyValue(result, rec);
  });

  it('an untyped job error is named, not passed through', async () => {
    mode.job = 'raw';
    const result = await launch(await makeChoice());
    expect(result).toMatchObject({
      outcome: 'failed',
      failureCode: 'launch_failed',
      failureMessage: 'The build could not be started.',
    });
    expect(JSON.stringify(result)).not.toContain('raw internal');
  });
});

describe('retrying a failed record', () => {
  it('reuses the project and the one host repository and settles the one record to launched', async () => {
    mode.mint = 'refused';
    const id = await makeChoice();
    const failed = (await launch(id)) as Extract<BuildDirectlyLaunchResult, { outcome: 'failed' }>;
    expect(failed.projectId).not.toBeNull();

    mode.mint = 'ok';
    const result = await launch(id);
    expect(result).toMatchObject({ outcome: 'launched', projectId: failed.projectId });
    expect(await counts()).toEqual({ projects: 1, rows: 1, records: 1, jobs: 1 });
    expect(host.repos.size).toBe(1);
    expect(calls.create).toHaveLength(2);
    expect(calls.create[1]!.name).toBe(calls.create[0]!.name);
    expect(calls.jobs).toHaveLength(1);
    expect(await record(id)).toMatchObject({
      outcome: 'launched',
      gatewayKeyRef: 1,
      failureCode: null,
      failureMessage: null,
    });
    expect((await projectsService.getActiveProject(f.ownerId, f.workspaceId))?.id).toBe(
      failed.projectId,
    );
  });

  it('settles the one record to failed again with the fresh reason', async () => {
    mode.mint = 'refused';
    const id = await makeChoice();
    await launch(id);
    mode.mint = 'ok';
    mode.job = 'typed';
    const result = await launch(id);
    expect(result).toMatchObject({ outcome: 'failed', failureCode: 'app_key_unavailable' });
    expect(await adminDb.buildRecord.count()).toBe(1);
    expect(await adminDb.project.count({ where: { kind: 'build_directly' } })).toBe(1);
    expect(await adminDb.projectRepo.count()).toBe(0);
  });
});

describe('one launch per choice at a time', () => {
  it('two simultaneous launches leave one of everything and answer the same outcome', async () => {
    mode.mintDelayMs = 25;
    const id = await makeChoice();
    const [a, b] = await Promise.all([
      buildDirectlyLaunchService.launchBuildDirectly({
        choiceId: id,
        userId: f.ownerId,
        workspaceId: f.workspaceId,
        locale: 'en',
        wait: { timeoutMs: 5000, intervalMs: 5 },
      }),
      buildDirectlyLaunchService.launchBuildDirectly({
        choiceId: id,
        userId: f.ownerId,
        workspaceId: f.workspaceId,
        locale: 'en',
        wait: { timeoutMs: 5000, intervalMs: 5 },
      }),
    ]);
    expect(a.outcome).toBe('launched');
    expect(b).toEqual(a);
    expect(await counts()).toEqual({ projects: 1, rows: 1, records: 1, jobs: 1 });
    expect(calls.mint).toHaveLength(1);
    expect(calls.jobs).toHaveLength(1);
    expect(calls.create).toHaveLength(1);
  });

  it('answers in_progress when a fresh launch does not settle within the wait', async () => {
    const id = await makeChoice();
    await buildRecordService.claim(
      { choiceId: id, userId: f.ownerId, hostingUseCase: 'mvp' },
      { workspaceId: f.workspaceId },
    );
    const result = await launch(id);
    expect(result).toEqual({
      outcome: 'in_progress',
      projectId: null,
      entrance: 'create_project',
    });
    expect(calls.create).toEqual([]);
    expect(calls.mint).toEqual([]);
    expect(calls.jobs).toEqual([]);
  });

  it('a launch whose claim is taken over mid-way revokes its own key and writes nothing more', async () => {
    const id = await makeChoice();
    mode.onMint = async () => {
      // another launch took the choice over: the claim timestamp moves
      await adminDb.buildRecord.update({
        where: { choiceId: id },
        data: { claimedAt: new Date(Date.now() + 1000) },
      });
    };
    const result = await launch(id);
    expect(result.outcome).toBe('in_progress');
    expect(calls.revoke).toEqual([{ keyId: 1 }]);
    expect(calls.jobs).toEqual([]);
    expect(await record(id)).toMatchObject({ outcome: 'launching', generationJobId: null });
  });
});

describe('the active project after an answer', () => {
  const active = async () => (await projectsService.getActiveProject(f.ownerId, f.workspaceId))?.id;
  const switchAway = () =>
    projectsService.setActiveProject({
      userId: f.ownerId,
      workspaceId: f.workspaceId,
      projectId: f.projectId,
    });

  it('is the build’s own for a launched choice opened from another project', async () => {
    const id = await makeChoice();
    const first = await launch(id);
    await switchAway();
    expect(await launch(id)).toEqual(first);
    expect(await active()).toBe((first as { projectId: string }).projectId);
  });

  it('is the build’s own for a launch still running elsewhere', async () => {
    const id = await makeChoice();
    const { projectId } = (await launch(id)) as { projectId: string };
    await adminDb.buildRecord.update({
      where: { choiceId: id },
      data: { outcome: 'launching', claimedAt: new Date() },
    });
    await switchAway();
    expect(await launch(id)).toMatchObject({ outcome: 'in_progress', projectId });
    expect(await active()).toBe(projectId);
  });

  it('is the build’s own for a retry that fails before it reaches the project', async () => {
    mode.mint = 'refused';
    const id = await makeChoice();
    const { projectId } = (await launch(id)) as { projectId: string };
    await switchAway();
    mode.access = new Error('billing down');
    expect(await launch(id)).toMatchObject({ outcome: 'failed', projectId });
    expect(await active()).toBe(projectId);
  });

  it('is left alone by a refusal', async () => {
    mode.mint = 'refused';
    const id = await makeChoice();
    await launch(id);
    await switchAway();
    mode.access = { applicable: true, balance: 0, hasPaidAiPlan: true };
    expect(await launch(id)).toMatchObject({ outcome: 'refused' });
    expect(await active()).toBe(f.projectId);
  });

  it('lets an unexpected error from the switch surface', async () => {
    const id = await makeChoice();
    await launch(id);
    vi.spyOn(projectsService, 'setActiveProject').mockRejectedValue(new Error('boom'));
    await expect(launch(id)).rejects.toThrow('boom');
  });
});

describe('taking over a launch that died', () => {
  const STALE = new Date(Date.now() - 60 * 60 * 1000);

  async function dieMidLaunch(choiceId: string, fields: { project?: boolean; job?: boolean }) {
    const { record: claimed } = await buildRecordService.claim(
      { choiceId, userId: f.ownerId, hostingUseCase: 'mvp' },
      { workspaceId: f.workspaceId },
    );
    const project = fields.project
      ? await projectsService.createProject({
          workspaceId: f.workspaceId,
          actorUserId: f.ownerId,
          name: 'Half built',
          kind: 'build_directly',
        })
      : null;
    const job = fields.job
      ? await adminDb.generationJob.create({
          data: {
            workspaceId: f.workspaceId,
            projectId: project!.id,
            projectRepositoryId: 'row-x',
            hostingUseCase: 'mvp',
            reportTokenHash: 'h',
          },
        })
      : null;
    await adminDb.buildRecord.update({
      where: { id: claimed.id },
      data: { claimedAt: STALE, projectId: project?.id ?? null, generationJobId: job?.id ?? null },
    });
    return { project, job };
  }

  it('with a job on the record settles it to launched and creates nothing', async () => {
    const id = await makeChoice();
    const { project, job } = await dieMidLaunch(id, { project: true, job: true });
    const result = await launch(id);
    expect(result).toMatchObject({ outcome: 'launched', projectId: project!.id, jobId: job!.id });
    expect(calls.create).toEqual([]);
    expect(calls.mint).toEqual([]);
    expect(calls.revoke).toEqual([]);
    expect(calls.jobs).toEqual([]);
    expect(await record(id)).toMatchObject({ outcome: 'launched' });
  });

  it('without a job reuses the project, revokes its earlier keys, then mints one key and starts one job', async () => {
    const id = await makeChoice();
    const { project } = await dieMidLaunch(id, { project: true, job: false });
    const result = await launch(id);
    expect(result).toMatchObject({ outcome: 'launched', projectId: project!.id });
    expect(calls.revoke[0]).toEqual({ projectId: project!.id });
    expect(calls.mint).toHaveLength(1);
    expect(calls.jobs).toHaveLength(1);
    expect(await adminDb.project.count({ where: { kind: 'build_directly' } })).toBe(1);
    expect(await adminDb.buildRecord.count()).toBe(1);
  });

  it('with no project yet creates one', async () => {
    const id = await makeChoice();
    await dieMidLaunch(id, { project: false, job: false });
    const result = await launch(id);
    expect(result.outcome).toBe('launched');
    expect(await adminDb.project.count({ where: { kind: 'build_directly' } })).toBe(1);
  });
});

describe('what it never does', () => {
  it('keeps the key value out of every result, record and log across a launch and a failed retry', async () => {
    const id = await makeChoice();
    mode.job = 'typed';
    const failed = await launch(id);
    mode.job = 'ok';
    const launched = await launch(id);
    expectNoKeyValue(failed, launched, await adminDb.buildRecord.findMany());
    expect(logs.join('\n')).not.toContain('sk-');
  });

  it('creates no plan and no work item and sets nothing outside its own services', async () => {
    const before = await adminDb.workItem.count();
    await launch(await makeChoice());
    expect(await adminDb.workItem.count()).toBe(before);
  });
});

describe('the pure rules', () => {
  it('names the project from the first non-blank line, clamped, and the repository from the slug', () => {
    expect(buildDirectlyProjectName('  \n  Shop   tracker \nmore')).toBe('Shop tracker');
    expect(buildDirectlyProjectName('   ')).toBe('New app');
    expect(buildDirectlyRepositoryName('My Shop_App!!')).toBe('my-shop_app');
    expect(buildDirectlyRepositoryName('!!!')).toBe('app');
    expect(buildDirectlyRepositoryName('a'.repeat(300))).toHaveLength(100);
  });

  it('turns any error into a non-blank code and message and never a raw one', () => {
    const typed = Object.assign(new Error('  '), { code: ' E1 ' });
    expect(launchFailureOf(typed)).toEqual({
      failureCode: 'E1',
      failureMessage: 'The build could not be started.',
    });
    expect(launchFailureOf(Object.assign(new Error('nope'), { reason: 'refused' }))).toEqual({
      failureCode: 'app_key_refused',
      failureMessage: 'nope',
    });
    expect(launchFailureOf(new Error('raw'))).toMatchObject({ failureCode: 'launch_failed' });
    expect(launchFailureOf('text')).toMatchObject({ failureCode: 'launch_failed' });
  });
});

describe('the rarer seams', () => {
  it('an unsettled repository row fails the launch before any key is minted', async () => {
    mode.repo = 'unsettled';
    const result = await launch(await makeChoice());
    expect(result).toMatchObject({ outcome: 'failed', failureCode: 'repository_not_established' });
    expect(calls.mint).toEqual([]);
    expect(await adminDb.projectRepo.count()).toBe(0);
  });

  it('a workspace with no paying organisation fails before the mint', async () => {
    vi.spyOn(workspaceRepository, 'findOrganizationId').mockResolvedValue(null);
    const result = await launch(await makeChoice());
    expect(result).toMatchObject({ outcome: 'failed', failureCode: 'no_organization' });
    expect(calls.mint).toEqual([]);
  });

  it('still records the failure when a compensation itself fails', async () => {
    mode.job = 'typed';
    vi.spyOn(tenantAppKeyService, 'revokeAppKeys').mockRejectedValue(new Error('gateway down'));
    vi.spyOn(projectRepoSetService, 'removeRow').mockRejectedValue(new Error('db down'));
    const id = await makeChoice();
    const result = await launch(id);
    expect(result.outcome).toBe('failed');
    expect(await record(id)).toMatchObject({ outcome: 'failed', gatewayKeyRef: 1 });
    expect(logs.join('\n')).toContain('could not be revoked');
    expect(logs.join('\n')).toContain('could not be removed');
  });

  it('a claim taken over before the settle answers the recorded outcome', async () => {
    const id = await makeChoice();
    mode.onJob = async () => {
      await adminDb.buildRecord.update({
        where: { choiceId: id },
        data: { claimedAt: new Date(Date.now() + 1000) },
      });
    };
    const result = await launch(id);
    expect(result.outcome).toBe('in_progress');
    expect(await record(id)).toMatchObject({ outcome: 'launching' });
  });

  it('a claim taken over while compensating writes nothing more', async () => {
    const id = await makeChoice();
    mode.job = 'typed';
    mode.onJob = async () => {
      await adminDb.buildRecord.update({
        where: { choiceId: id },
        data: { claimedAt: new Date(Date.now() + 1000) },
      });
    };
    const result = await launch(id);
    expect(result.outcome).toBe('in_progress');
    expect(await record(id)).toMatchObject({ outcome: 'launching', failureCode: null });
  });

  it('answers what the holder settled when the claim was lost at the door', async () => {
    const id = await makeChoice();
    const first = await launch(id);
    // a stale first read says "nothing recorded yet": the claim then finds the launched row
    vi.spyOn(buildRecordService, 'getByChoiceId').mockResolvedValueOnce(null);
    const second = await launch(id);
    expect(second).toEqual(first);
    expect(calls.mint).toHaveLength(1);
  });

  it('runs with the default wait when none is given', async () => {
    const id = await makeChoice();
    await launch(id);
    const again = await buildDirectlyLaunchService.launchBuildDirectly({
      choiceId: id,
      userId: f.ownerId,
      workspaceId: f.workspaceId,
      locale: 'en',
    });
    expect(again.outcome).toBe('launched');
  });
});

describe('the app’s own gateway key, stored for a later change (MOTIR-13590)', () => {
  const entries = () =>
    adminDb.environmentConfigEntry.findMany({ orderBy: [{ workspaceId: 'asc' }, { name: 'asc' }] });

  it('stores the minted key as the one production secret of the app’s repository', async () => {
    const id = await makeChoice();
    const result = await launch(id);
    expect(result.outcome).toBe('launched');

    const rec = await record(id);
    const rows = await entries();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workspaceId: f.workspaceId,
      projectRepositoryId: rec.repositoryId,
      environment: 'production',
      name: GENERATION_ENV.gatewayToken,
      isSecret: true,
    });
    expect(rows[0]!.value).not.toContain('sk-launch-secret');
    expect(environmentConfigCrypto.decryptToken(rows[0]!.value)).toBe(host.keys.get(1));
    expect(rec.gatewayKeyRef).toBe(1);

    // A system write: no change row, no event, and the value in no log or record.
    expect(await adminDb.environmentConfigChange.count()).toBe(0);
    expect(await adminDb.jobEvent.count({ where: { name: 'environment.config.changed' } })).toBe(0);
    expectNoKeyValue(result, rec);
  });

  it('writes no entry when the launch lost its claim before the key’s id was recorded', async () => {
    const id = await makeChoice();
    mode.onMint = async () => {
      await adminDb.buildRecord.update({
        where: { choiceId: id },
        data: { claimedAt: new Date(Date.now() + 1000) },
      });
    };
    expect((await launch(id)).outcome).toBe('in_progress');
    expect(await entries()).toEqual([]);
    expect(await record(id)).toMatchObject({ gatewayKeyRef: null });
  });

  it('rolls the key’s id back with a failed entry write', async () => {
    const id = await makeChoice();
    const write = vi
      .spyOn(environmentConfigService, 'setSystemSecretInTx')
      .mockImplementation(async (tx, input) => {
        // The entry is written, then the transaction fails: both must go.
        await tx.environmentConfigEntry.create({
          data: {
            workspaceId: input.workspaceId,
            projectRepositoryId: input.projectRepositoryId,
            environment: input.environment,
            name: input.name,
            isSecret: true,
            value: 'v1.placeholder',
          },
        });
        throw new Error('the entry could not be stored');
      });
    const result = await launch(id);
    expect(result.outcome).toBe('failed');
    expect(write).toHaveBeenCalledTimes(1);
    expect(await entries()).toEqual([]);
    expect(await record(id)).toMatchObject({ outcome: 'failed', gatewayKeyRef: null });
    expect(calls.revoke).toEqual([{ keyId: 1 }]);
    expect(calls.jobs).toEqual([]);
    expectNoKeyValue(result, await record(id));
  });

  it('a failed launch takes the entry with its repository row, and the retry stores the new key', async () => {
    const id = await makeChoice();
    mode.job = 'typed';
    expect((await launch(id)).outcome).toBe('failed');
    // No code deletes the entry: it went with the row the compensation removed.
    expect(await adminDb.projectRepo.count()).toBe(0);
    expect(await entries()).toEqual([]);

    mode.job = 'ok';
    expect((await launch(id)).outcome).toBe('launched');
    const rows = await entries();
    expect(rows).toHaveLength(1);
    expect(environmentConfigCrypto.decryptToken(rows[0]!.value)).toBe(host.keys.get(2));
    expect(await record(id)).toMatchObject({ gatewayKeyRef: 2 });
  });

  it('a second key for the same repository replaces the value in place', async () => {
    const id = await makeChoice();
    await launch(id);
    const [first] = await entries();
    // The launch's own write, repeated with a newer key on the same row.
    await withWorkspaceServiceContext(f.workspaceId, (tx) =>
      environmentConfigService.setSystemSecretInTx(tx, {
        workspaceId: f.workspaceId,
        projectRepositoryId: first!.projectRepositoryId,
        environment: 'production',
        name: GENERATION_ENV.gatewayToken,
        value: 'sk-launch-secret-newer',
      }),
    );
    const rows = await entries();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(first!.id);
    expect(environmentConfigCrypto.decryptToken(rows[0]!.value)).toBe('sk-launch-secret-newer');
  });

  it('is kept inside its own workspace by the table’s policy', async () => {
    await launch(await makeChoice());
    const mine = f;
    const other = await makeWorkItemFixture({ name: 'Other', identifier: 'OTH' });
    f = other;
    expect((await launch(await makeChoice())).outcome).toBe('launched');
    f = mine;

    const rows = await entries();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.workspaceId))).toEqual(
      new Set([mine.workspaceId, other.workspaceId]),
    );
    for (const ws of [mine.workspaceId, other.workspaceId]) {
      const seen = await withWorkspaceServiceContext(ws, (tx) =>
        tx.environmentConfigEntry.findMany(),
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]!.workspaceId).toBe(ws);
    }
  });
});
