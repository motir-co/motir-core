// THE STORY'S INTEGRATION GATE (Story MOTIR-13447 · MOTIR-13557): an app built in an
// organisation with a plan has no credit budget of its own, and an app built before the plan
// loses its budget when the plan arrives. The limits, the launch, the two budget passes, the
// billing push and the two sweeps meet here over the real datastore.
//
// Real: the limits table and the plan read behind it with its cache, the credit gate, the
// launch, the build-record, expiry and sweep services, the billing push and every Postgres
// row. Faked, only where a call leaves the process: the gateway's mint, lift and revoke, the
// git host's create, credential and archive, the hosted-agent container, the queue sender,
// the hosting target (`MOTIR_FLEET_ORCHESTRATOR`) and the two motir-ai reads one rung below
// the plan and credit reads. Cloud billing is on, so the real plan read runs.
//
// The request body a no-ceiling mint sends is the gateway client's own suite's
// (`tests/gateway/appKeyClient.test.ts`); what a key with no ceiling may spend is the
// gateway's. The organisation row that cannot be read stays in
// `tests/hosting/buildDirectlyLimits.test.ts`, which stubs the in-process read it needs.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/ai/motirAiClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/motirAiClient')>()),
  // The establish pass's design-choice read never fails a run; no motir-ai here.
  getPreplanState: vi.fn(async () => {
    throw new Error('no motir-ai in this suite');
  }),
  getOrgSubscription: vi.fn(),
  getOrgUsage: vi.fn(),
}));
vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: vi.fn(async () => undefined),
}));
vi.mock('@/lib/github/runGitCredential', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/runGitCredential')>()),
  mintRepositoryCredential: async () => ({
    repository: 'motir-projects/app',
    token: 'ghs_write_token_secret',
    expiresAt: new Date(Date.now() + 3600_000),
    author: { name: 'bot', email: 'bot@example.test' },
  }),
  readDefaultBranchHeadSha: async () => 'a'.repeat(40),
  revokeRepositoryCredential: async () => true,
}));
vi.mock('@/lib/orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestrator')>()),
  hostedAgentFleetConfig: () => ({ image: 'img@sha256:abc', region: 'iad' }),
}));
vi.mock('@/lib/gateway/runKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/runKeyClient')>()),
  gatewayRunUrl: () => 'https://gateway.test',
}));

import { getOrgSubscription, getOrgUsage } from '@/lib/ai/motirAiClient';
import { resetOwnedOrgCache } from '@/lib/ciMetering/ownedOrgs';
import { db } from '@/lib/db';
import { ENVIRONMENT_CONFIG_KEY_ENV } from '@/lib/environmentConfig/crypto';
import * as appKeyClient from '@/lib/gateway/appKeyClient';
import { repoProvisioningClient, type ProvisionedRepo } from '@/lib/github/repoProvisioning';
import * as repoArchive from '@/lib/github/repoArchive';
import { limitsFor, ORDINARY_APP_CREDIT_BUDGET } from '@/lib/hosting/buildDirectlyLimits';
import { directBuildBudgetSweep } from '@/lib/jobs/definitions/directBuildBudgetSweep';
import { jobServices } from '@/lib/jobs/services';
import { directBuildBudgetSweepService } from '@/lib/services/directBuildBudgetSweepService';
import type { Locale } from '@/lib/i18n/locales';
import {
  getHostingDeployPort,
  hostingFakeControls,
  resetHostingFakes,
} from '@/lib/orchestrator/hosting';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { billingPropagationService } from '@/lib/services/billingPropagationService';
import { buildDirectlyExpiryService } from '@/lib/services/buildDirectlyExpiryService';
import { buildDirectlyLaunchService } from '@/lib/services/buildDirectlyLaunchService';
import { buildRecordService } from '@/lib/services/buildRecordService';
import { directBuildExpirySweepService } from '@/lib/services/directBuildExpirySweepService';
import { fleetGithubOrgAssignmentService } from '@/lib/services/fleetGithubOrgAssignmentService';
import { fleetRunnerVariableService } from '@/lib/services/fleetRunnerVariableService';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { _resetOrgPlanCache } from '@/lib/services/orgPlanReader';
import { previewEnablementService } from '@/lib/services/previewEnablementService';
import { productionEnablementService } from '@/lib/services/productionEnablementService';
import { projectRunnerGroupService } from '@/lib/services/projectRunnerGroupService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import {
  installServiceSpies,
  memoSteps,
  resetSeams,
  seedMotirSystemAccount,
} from '../generationJob/jobFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  FREE_ROW,
  seedLiveApplication,
  seedLiveInScopeRecords,
  seedWorkspaceAddress,
} from '../fixtures/hosting/buildDirectlyExpiryLimits';

const BASE = 'motir.site';
const HOUR_MS = 60 * 60 * 1000;
const IDEA = 'a booking page for my dog-walking business';

let f: Awaited<ReturnType<typeof makeWorkItemFixture>>;

/** What each outward seam holds and saw. */
const host = {
  /** The status motir-ai answers for the organisation's subscription. */
  subscription: null as string | null,
  /** Subscription reads answered before the rest throw; null never throws. */
  readsBeforeOutage: null as number | null,
  keys: new Set<number>(),
  nextKey: 1,
  mints: [] as Parameters<typeof appKeyClient.mintGatewayAppKey>[0][],
  /** The keys whose quota ceiling the gateway was asked to lift, in order (MOTIR-13555). */
  lifted: [] as number[],
  nextRepoId: 910_000,
  /** The effects that really happened, in order. A repeat that changes nothing is absent. */
  effects: [] as string[],
};

beforeEach(async () => {
  await truncateAuthTables();
  resetSeams();
  resetHostingFakes();
  _resetOrgPlanCache();
  resetOwnedOrgCache();
  Object.assign(host, {
    subscription: null,
    readsBeforeOutage: null,
    keys: new Set(),
    nextKey: 1,
    mints: [],
    lifted: [],
    nextRepoId: 910_000,
    effects: [],
  });
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', BASE);
  vi.stubEnv('GITHUB_FALLBACK_ORG', 'motir-projects');
  // The launch stores the minted key encrypted (MOTIR-13590).
  vi.stubEnv(ENVIRONMENT_CONFIG_KEY_ENV, 'd'.repeat(64));
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }

  f = await makeWorkItemFixture({ name: 'Acme', identifier: 'SHOP' });
  // The builder is nobody's project member: their plan alone decides their standing.
  await adminDb.projectMembership.deleteMany({ where: { userId: f.ownerId } });
  await seedMotirSystemAccount();
  await seedWorkspaceAddress(f.workspaceId, `acme.${BASE}`);
  installSeams();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetOrgPlanCache();
  resetOwnedOrgCache();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

function installSeams(): void {
  installServiceSpies();
  // The sweep reads the row's real mirror, so the container suite's stand-in row goes.
  vi.mocked(projectRepoRepository.findById).mockRestore();
  vi.spyOn(fleetGithubOrgAssignmentService, 'ensureHostedGithubOrg').mockResolvedValue({
    outcome: 'unconfigured',
  } as never);
  vi.spyOn(fleetGithubOrgAssignmentService, 'readHostedGithubOrg').mockResolvedValue(null);
  vi.spyOn(projectRunnerGroupService, 'syncQuietly').mockResolvedValue(undefined as never);
  vi.spyOn(fleetRunnerVariableService, 'ensureQuietly').mockResolvedValue(undefined as never);
  vi.spyOn(previewEnablementService, 'enableQuietly').mockResolvedValue(undefined as never);
  vi.spyOn(productionEnablementService, 'enableQuietly').mockResolvedValue(undefined as never);

  vi.mocked(getOrgUsage).mockResolvedValue({ balance: 100, tier: null } as never);
  vi.mocked(getOrgSubscription).mockImplementation(async () => {
    if (host.readsBeforeOutage !== null && host.readsBeforeOutage-- <= 0) {
      throw new Error('motir-ai is down');
    }
    return {
      status: host.subscription,
      currentPeriodEnd: null,
      priceId: null,
      planTier: null,
    } as never;
  });

  vi.spyOn(repoProvisioningClient, 'provisionRepository').mockImplementation(
    async (input: { name: string }) =>
      ({
        installationId: '551100',
        providerRepoId: String(host.nextRepoId++),
        owner: 'motir-projects',
        name: input.name,
        defaultBranch: 'main',
        adopted: false,
        seedHeadSha: 'seed-head',
      }) as ProvisionedRepo,
  );
  vi.spyOn(repoArchive, 'archiveMotirRepository').mockImplementation(async ({ owner, repo }) => {
    host.effects.push(`archive:${owner}/${repo}`);
  });

  vi.spyOn(appKeyClient, 'mintGatewayAppKey').mockImplementation(async (input) => {
    host.mints.push(input);
    const keyId = host.nextKey++;
    host.keys.add(keyId);
    return {
      key: `sk-gate-${keyId}`,
      keyId,
      projectRef: input.projectRef,
      coreOrganizationId: input.coreOrganizationId,
      expiresAt: input.expiresAt,
      lane: 'app',
    };
  });
  vi.spyOn(appKeyClient, 'revokeGatewayAppKey').mockImplementation(async (keyId) => {
    const revoked = host.keys.delete(keyId) ? 1 : 0;
    if (revoked) host.effects.push(`revoke:${keyId}`);
    return { keyId, revoked };
  });
  vi.spyOn(appKeyClient, 'liftGatewayAppKeyQuota').mockImplementation(async (keyId) => {
    host.lifted.push(keyId);
    return { keyId, updated: host.lifted.filter((k) => k === keyId).length === 1 ? 1 : 0 };
  });
  vi.spyOn(appKeyClient, 'revokeGatewayAppKeysForProject').mockImplementation(async (ref) => ({
    projectRef: ref,
    revoked: 0,
  }));

  const port = getHostingDeployPort('fly');
  const destroy = port.destroyApp.bind(port);
  vi.spyOn(port, 'destroyApp').mockImplementation(async (input) => {
    host.effects.push(`destroy:${input.appRef}`);
    return destroy(input);
  });
}

// ── the chain, step by step ─────────────────────────────────────────────────

async function pick(locale: Locale = 'en') {
  const choice = await onboardingChoiceService.createChoice({
    workspaceId: f.workspaceId,
    projectId: null,
    userId: f.ownerId,
    ideaText: IDEA,
    choice: 'build_directly',
  });
  const result = await buildDirectlyLaunchService.launchBuildDirectly({
    choiceId: choice.id,
    userId: f.ownerId,
    workspaceId: f.workspaceId,
    locale,
  });
  return { choice, result };
}

/** A build that launched, read back as the DTO a screen reads. */
async function launchApp() {
  const { choice, result } = await pick();
  expect(result).toMatchObject({ outcome: 'launched' });
  const record = await buildRecordService.getByChoiceId(choice.id, scope());
  return record!;
}

const scope = () => ({ workspaceId: f.workspaceId });
const recordRow = (id: string) => adminDb.buildRecord.findUniqueOrThrow({ where: { id } });
const repoRow = (id: string) => adminDb.projectRepo.findUniqueOrThrow({ where: { id } });
const appRow = (repositoryId: string) =>
  adminDb.hostedApplication.findUniqueOrThrow({ where: { projectRepositoryId: repositoryId } });

/** Launch an app and put it online on the fake hosting target. */
async function launchOnline(slug = 'shop') {
  const record = await launchApp();
  const repository = await repoRow(record.repositoryId!);
  const { appRef } = await getHostingDeployPort('fly').ensureApp({
    repositoryId: repository.id,
    environment: { kind: 'production' },
  });
  const controls = hostingFakeControls('fly');
  await getHostingDeployPort('fly').deploy({
    appRef,
    environment: { kind: 'production' },
    artifact: { kind: 'image', ref: `registry.fly.io/${appRef}:${'a'.repeat(40)}` },
    runtime: {
      port: 3000,
      healthCheck: { path: '/api/health' },
      startCommand: 'node server.js',
      database: { kind: 'none' },
    },
    env: [],
    idle: { mode: 'suspend', idleSeconds: 300 },
  });
  controls.setHealth(appRef, 'healthy');
  const address = `${slug}--acme.${BASE}`;
  await seedLiveApplication({ repository, slug, address, productionAppName: appRef });
  return { record, repository, appRef, address };
}

type OnlineApp = Awaited<ReturnType<typeof launchOnline>>;

const releaseOrder = (a: OnlineApp) => [
  `revoke:${a.record.gatewayKeyRef}`,
  `destroy:${a.appRef}`,
  `archive:motir-projects/${a.repository.name}`,
];

const after = (record: { expiresAt: Date | null }, ms = 1000) =>
  new Date(record.expiresAt!.getTime() + ms);

const { sweep } = directBuildExpirySweepService;
const ONE = { selected: 1, released: 1, failed: 0 };

async function created() {
  return {
    projects: await adminDb.project.count(),
    repositories: await adminDb.projectRepo.count(),
    mints: host.mints.length,
    keys: host.keys.size,
    jobs: await adminDb.generationJob.count(),
    records: await adminDb.buildRecord.count(),
  };
}

// ── this story's own helpers ────────────────────────────────────────────────

const FREE_BUDGET = FREE_ROW.perAppCreditBudget;
const builder = () => ({ userId: f.ownerId, workspaceId: f.workspaceId });
const limits = () => limitsFor(builder());

/** The organisation's subscription now reads `status`; the 30-second plan cache is dropped. */
function planReads(status: string | null): void {
  host.subscription = status;
  host.readsBeforeOutage = null;
  _resetOrgPlanCache();
}

/** Every read of the plan from now on fails. */
function planUnreadable(): void {
  host.readsBeforeOutage = 0;
  _resetOrgPlanCache();
}

const becomeMember = () =>
  adminDb.projectMembership.create({
    data: { projectId: f.projectId, userId: f.ownerId, workspaceId: f.workspaceId },
  });

async function becomeExempt(field: 'isMeta' | 'internalBilling'): Promise<void> {
  await adminDb.organization.update({
    where: { id: f.workspace.organizationId },
    data: { [field]: true },
  });
  _resetOrgPlanCache();
}

const push = () =>
  billingPropagationService.setAiIncludedSeat({
    organizationId: f.workspace.organizationId,
    included: true,
  });

/** How many deploys the hosting target was asked for; counted from the first call of this. */
function deployCalls(): number {
  const port = getHostingDeployPort('fly');
  if (!vi.isMockFunction(port.deploy)) vi.spyOn(port, 'deploy');
  return vi.mocked(port.deploy).mock.calls.length;
}

/** Everything a lift must leave alone, as one comparable value. */
async function world(app: OnlineApp) {
  return {
    record: await recordRow(app.record.id),
    repository: await repoRow(app.repository.id),
    application: await appRow(app.repository.id),
    counts: await created(),
    effects: [...host.effects],
    deploys: deployCalls(),
  };
}

// ── the limits, over the real plan read ─────────────────────────────────────

describe('limitsFor answers no per-app budget where the organisation holds a plan', () => {
  it.each(['active', 'past_due'])('a paying builder on a %s subscription', async (status) => {
    planReads(status);
    expect(await limits()).toMatchObject({
      standing: 'paying',
      perAppCreditBudget: null,
      inScope: false,
      lifetimeMs: null,
      liveAppCap: null,
      standingUnreadable: false,
    });
  });

  it('a project member: still the member standing, and the plan is read for them too', async () => {
    await becomeMember();
    planReads('active');
    expect(await limits()).toMatchObject({ standing: 'member', perAppCreditBudget: null });
    expect(getOrgSubscription).toHaveBeenCalled();
  });

  it.each(['isMeta', 'internalBilling'] as const)(
    'an exempt organisation (%s), for a paying builder and a member alike, with no subscription read',
    async (field) => {
      await becomeExempt(field);
      vi.mocked(getOrgSubscription).mockClear();
      expect(await limits()).toMatchObject({ standing: 'paying', perAppCreditBudget: null });
      await becomeMember();
      expect(await limits()).toMatchObject({ standing: 'member', perAppCreditBudget: null });
      expect(getOrgSubscription).not.toHaveBeenCalled();
    },
  );
});

describe('limitsFor keeps the table’s number where there is no plan, or none can be read', () => {
  it.each([null, 'canceled', 'trialing'])('a free builder with subscription %s', async (status) => {
    planReads(status);
    expect(await limits()).toMatchObject({ standing: 'free', perAppCreditBudget: FREE_BUDGET });
    expect(FREE_BUDGET).toBe(1_500_000);
  });

  it('a member with no plan', async () => {
    await becomeMember();
    expect(await limits()).toMatchObject({
      standing: 'member',
      perAppCreditBudget: ORDINARY_APP_CREDIT_BUDGET,
    });
    expect(ORDINARY_APP_CREDIT_BUDGET).toBe(2_500_000);
  });

  it('a plan that cannot be read: a number, never null, and no throw', async () => {
    host.subscription = 'active';
    planUnreadable();
    expect(await limits()).toMatchObject({
      standing: 'unknown',
      perAppCreditBudget: FREE_BUDGET,
      standingUnreadable: true,
    });
    await becomeMember();
    expect(await limits()).toMatchObject({
      standing: 'member',
      perAppCreditBudget: ORDINARY_APP_CREDIT_BUDGET,
    });
  });
});

// ── the launch ──────────────────────────────────────────────────────────────

describe('the launch mints the key the limits call for', () => {
  it.each([
    ['a paying builder', false],
    ['a project member', true],
  ] as const)(
    '%s in an organisation with a plan: no ceiling, a key on the record, no expiry',
    async (_n, member) => {
      if (member) await becomeMember();
      planReads('active');
      const dto = await launchApp();
      expect(host.mints).toHaveLength(1);
      expect(host.mints[0]!.quota).toBeNull();
      expect(dto).toMatchObject({
        outcome: 'launched',
        expiresAt: null,
        standingUnreadable: false,
      });
      expect(dto.gatewayKeyRef).toEqual(expect.any(Number));
      expect(host.keys.has(dto.gatewayKeyRef!)).toBe(true);
    },
  );

  it.each([
    ['a free builder', false, FREE_BUDGET],
    ['a project member', true, ORDINARY_APP_CREDIT_BUDGET],
  ] as const)(
    '%s in an organisation with no plan: the table’s number',
    async (_n, member, quota) => {
      if (member) await becomeMember();
      await launchApp();
      expect(host.mints).toHaveLength(1);
      expect(host.mints[0]!.quota).toBe(quota);
    },
  );

  it('a plan that cannot be read: the free row’s number, and the record says why', async () => {
    host.subscription = 'active';
    // The credit gate's own read answers; every read of the plan after it fails.
    host.readsBeforeOutage = 1;
    const dto = await launchApp();
    expect(host.mints).toHaveLength(1);
    expect(host.mints[0]!.quota).toBe(FREE_BUDGET);
    expect(dto.standingUnreadable).toBe(true);
  });
});

// ── an app built before the plan ────────────────────────────────────────────

describe('an app built before its organisation had a plan', () => {
  it('is lifted once by the organisation-wide pass, and again as a no-op by the sweep', async () => {
    const app = await launchOnline();
    expect(host.mints[0]!.quota).toBe(FREE_BUDGET);
    const key = app.record.gatewayKeyRef!;
    planReads('active');
    const before = await world(app);

    expect(
      await buildDirectlyExpiryService.reapplyBudgetForOrganization(f.workspace.organizationId),
    ).toEqual({ checked: 1, lifted: 1, failed: 0 });
    expect(host.lifted).toEqual([key]);
    expect(await world(app)).toEqual(before);

    // The scheduled sweep asks again; the gateway answers that nothing moved.
    const answers: unknown[] = [];
    const stub = vi.mocked(appKeyClient.liftGatewayAppKeyQuota);
    expect(await directBuildBudgetSweepService.sweep()).toEqual({
      selected: 1,
      lifted: 1,
      unchanged: 0,
      failed: 0,
    });
    for (const result of stub.mock.results) answers.push(await result.value);
    expect(answers).toEqual([
      { keyId: key, updated: 1 },
      { keyId: key, updated: 0 },
    ]);
    expect(await world(app)).toEqual(before);
    expect(host.mints).toHaveLength(1);
    expect(host.keys.has(key)).toBe(true);
  });

  it('is answered one record at a time by the standing re-application', async () => {
    const app = await launchOnline();
    planReads('active');
    expect(
      await buildDirectlyExpiryService.reapplyBudgetForStanding(app.record.id, scope()),
    ).toMatchObject({ action: 'lifted', record: { id: app.record.id } });
    expect(host.lifted).toEqual([app.record.gatewayKeyRef]);
  });

  it('with no expiry is reached by the sweep, which the expiring-records read misses', async () => {
    const app = await launchOnline();
    await buildDirectlyExpiryService.releaseExpiry(app.record.id, scope());
    planReads('active');
    expect(
      await buildDirectlyExpiryService.reapplyExpiryForOrganization(f.workspace.organizationId),
    ).toMatchObject({ checked: 0 });
    expect(host.lifted).toEqual([]);

    expect(await directBuildBudgetSweepService.sweep()).toMatchObject({ selected: 1, lifted: 1 });
    expect(host.lifted).toEqual([app.record.gatewayKeyRef]);
  });

  it('runs as the scheduled job, a step for the record', async () => {
    const app = await launchOnline();
    planReads('active');
    const step = memoSteps();
    expect(await directBuildBudgetSweep.handler({ step } as never, jobServices)).toEqual({
      selected: 1,
      lifted: 1,
      unchanged: 0,
      failed: 0,
    });
    expect(host.lifted).toEqual([app.record.gatewayKeyRef]);
  });
});

describe('the plan push lifts the organisation’s apps after it commits', () => {
  it('once for an app with no expiry', async () => {
    const app = await launchOnline();
    await buildDirectlyExpiryService.releaseExpiry(app.record.id, scope());
    host.subscription = 'active';
    const before = await world(app);
    await push();
    expect(host.lifted).toEqual([app.record.gatewayKeyRef]);
    expect(await world(app)).toEqual(before);
  });

  it('twice for an app that carries an expiry: the expiry pass, then the budget pass', async () => {
    const app = await launchOnline();
    const key = app.record.gatewayKeyRef!;
    host.subscription = 'active';
    const before = await world(app);
    await push();
    expect(host.lifted).toEqual([key, key]);
    // The expiry pass cleared the expiry; the budget pass wrote nothing.
    const after = await world(app);
    expect(after.record.expiresAt).toBeNull();
    expect(after).toEqual({
      ...before,
      record: { ...before.record, expiresAt: null },
    });
    expect(host.mints).toHaveLength(1);
  });
});

describe('nothing is lifted without a plan that reads as one', () => {
  it.each([
    ['no plan', () => planReads(null), false],
    ['a trial', () => planReads('trialing'), false],
    [
      'a plan that cannot be read',
      () => {
        host.subscription = 'active';
        planUnreadable();
      },
      true,
    ],
  ] as const)('%s: both passes ask the gateway nothing', async (_n, arrange, unreadable) => {
    const app = await launchOnline();
    arrange();
    const before = await world(app);

    expect(
      await buildDirectlyExpiryService.reapplyBudgetForOrganization(f.workspace.organizationId),
    ).toEqual({ checked: 1, lifted: 0, failed: 0 });
    expect(await directBuildBudgetSweepService.sweep()).toEqual({
      selected: 1,
      lifted: 0,
      unchanged: 1,
      failed: 0,
    });
    // The standing re-application is where an unreadable plan is reported. Asked as of the
    // claim, a free builder's expiry is already the full lifetime, so it writes nothing.
    expect(
      await buildDirectlyExpiryService.reapplyExpiryForStanding(
        app.record.id,
        scope(),
        app.record.claimedAt,
      ),
    ).toMatchObject({ standingUnreadable: unreadable });
    expect(host.lifted).toEqual([]);
    const after = await world(app);
    expect(after.record.gatewayKeyRef).toBe(before.record.gatewayKeyRef);
    expect(after.record.expiresAt).toEqual(before.record.expiresAt);
    expect(after).toEqual(before);
  });
});

// ── what this story leaves as it was ────────────────────────────────────────

describe('the expiry rule is unchanged', () => {
  it('still extends a free builder’s expiry and lifts a paying builder’s', async () => {
    const app = await launchOnline();
    const later = new Date(app.record.expiresAt!.getTime() - FREE_ROW.lifetimeMs + HOUR_MS);
    expect(
      await buildDirectlyExpiryService.reapplyExpiryForStanding(app.record.id, scope(), later),
    ).toMatchObject({
      action: 'extended',
      record: { expiresAt: new Date(later.getTime() + FREE_ROW.lifetimeMs) },
    });
    expect(host.lifted).toEqual([]);

    planReads('active');
    expect(
      await buildDirectlyExpiryService.reapplyExpiryForStanding(app.record.id, scope(), later),
    ).toMatchObject({ action: 'released', record: { expiresAt: null } });
  });

  it('the expiry sweep lifts a due record’s key once when the plan reads paid, and releases nothing', async () => {
    const app = await launchOnline();
    planReads('active');
    expect(await sweep({ now: after(app.record) })).toEqual({
      selected: 1,
      released: 0,
      failed: 0,
    });
    expect(host.lifted).toEqual([app.record.gatewayKeyRef]);
    expect(host.effects).toEqual([]);
    expect(await recordRow(app.record.id)).toMatchObject({ expiresAt: null, expiredAt: null });
    expect((await appRow(app.repository.id)).state).toBe('live');
    expect((await repoRow(app.repository.id)).state).toBe('created');
  });

  it('the expiry sweep still takes a free builder’s due app down, lifting nothing', async () => {
    const app = await launchOnline();
    expect(await sweep({ now: after(app.record) })).toEqual(ONE);
    expect(host.lifted).toEqual([]);
    expect(host.effects).toEqual(releaseOrder(app));
  });
});

describe('the live-app cap is unchanged', () => {
  it('refuses a free builder at the row’s cap, with nothing created', async () => {
    await seedLiveInScopeRecords(builder(), FREE_ROW.liveAppCap);
    const before = await created();
    const { result } = await pick();
    expect(result).toMatchObject({ outcome: 'refused', code: 'live_app_cap' });
    expect(await created()).toEqual(before);
  });

  it('never counts a builder whose organisation holds a plan: allowed, with no ceiling', async () => {
    await seedLiveInScopeRecords(builder(), FREE_ROW.liveAppCap);
    planReads('active');
    const dto = await launchApp();
    expect(dto).toMatchObject({ outcome: 'launched', expiresAt: null });
    expect(host.mints.map((m) => m.quota)).toEqual([null]);
  });
});
