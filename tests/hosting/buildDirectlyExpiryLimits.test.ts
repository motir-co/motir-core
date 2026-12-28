// THE STORY'S INTEGRATION GATE (Story MOTIR-8365 · MOTIR-13399): the limits, the launch, the
// cap, the sweep and the expired address meeting over the real datastore.
//
// Real: the limits table and the plan read behind it with its cache, the credit gate, the
// launch, the build-record, expiry and sweep services, the repository row's states, the host
// contract, the catalogues and every Postgres row. Faked, only where a call leaves the
// process: the gateway's mint and revoke, the git host's create, credential and archive, the
// hosted-agent container, the queue sender, the hosting target (`MOTIR_FLEET_ORCHESTRATOR`)
// and the two motir-ai reads one rung below the plan and credit reads.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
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
import { BUILD_DIRECTLY_LIMITS, KEY_ROTATION_HORIZON_MS } from '@/lib/hosting/buildDirectlyLimits';
import { locales, type Locale } from '@/lib/i18n/locales';
import { getMessagesFor } from '@/lib/i18n/messages';
import { directBuildExpirySweep } from '@/lib/jobs/definitions/directBuildExpirySweep';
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
import { publicAddressesService } from '@/lib/services/publicAddressesService';
import { compareMessageShape } from '@/scripts/i18n/messageShape';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import {
  installServiceSpies,
  memoSteps,
  mode as container,
  resetSeams,
  seedMotirSystemAccount,
} from '../generationJob/jobFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  FREE_ROW,
  seedLiveApplication,
  seedLiveInScopeRecords,
  seedOrganizationRepository,
  seedReleasedRecord,
  seedWorkspaceAddress,
} from '../fixtures/hosting/buildDirectlyExpiryLimits';

const BASE = 'motir.site';
const HOUR_MS = 60 * 60 * 1000;
const IDEA = 'a booking page for my dog-walking business';

let f: Awaited<ReturnType<typeof makeWorkItemFixture>>;

/** What each outward seam holds and saw. */
const host = {
  subscription: null as 'active' | null,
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
    };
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
const NOTHING = { selected: 0, released: 0, failed: 0 };
const ONE = { selected: 1, released: 1, failed: 0 };

async function expectReleased(a: OnlineApp, at: Date) {
  const dto = await buildRecordService.getByChoiceId(a.record.choiceId, scope());
  expect(dto).toMatchObject({ outcome: 'launched', expiredAt: at });
  expect((await repoRow(a.repository.id)).state).toBe('released');
  expect(await appRow(a.repository.id)).toMatchObject({
    state: 'handed_over',
    currentReleaseId: null,
    productionAppName: null,
    productionAddress: a.address,
  });
}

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

function capCopy(locale: Locale): string {
  const messages = getMessagesFor(locale) as unknown as {
    onboarding: { build: { refusal: { liveAppCap: string } } };
  };
  return messages.onboarding.build.refusal.liveAppCap;
}

// ── the launch ──────────────────────────────────────────────────────────────

describe('the launch applies the limits of who is building', () => {
  it('a free builder: the row’s lifetime from the claim, on the record, the key and the DTO', async () => {
    const dto = await launchApp();
    const row = await recordRow(dto.id);
    const expiresAt = new Date(row.claimedAt.getTime() + BUILD_DIRECTLY_LIMITS.free.lifetimeMs);
    expect(row.expiresAt).toEqual(expiresAt);
    expect(host.mints).toHaveLength(1);
    expect(host.mints[0]).toMatchObject({
      expiresAt,
      quota: BUILD_DIRECTLY_LIMITS.free.perAppCreditBudget,
    });
    expect(dto).toMatchObject({ expiresAt, expiredAt: null, standingUnreadable: false });
  });

  it('a paying builder: no expiry, and a key that still ends and carries no budget of its own', async () => {
    host.subscription = 'active';
    const dto = await launchApp();
    expect(dto).toMatchObject({ expiresAt: null, standingUnreadable: false });
    expect((await recordRow(dto.id)).expiresAt).toBeNull();
    expect(host.mints[0]).toMatchObject({
      expiresAt: new Date(dto.claimedAt.getTime() + KEY_ROTATION_HORIZON_MS),
      quota: null,
    });
    expect(host.mints[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('a plan that cannot be read: the free row, and the record says why', async () => {
    host.subscription = 'active';
    // The credit gate's own read answers; every read of the plan after it fails.
    host.readsBeforeOutage = 1;
    const dto = await launchApp();
    expect(dto).toMatchObject({
      expiresAt: new Date(dto.claimedAt.getTime() + FREE_ROW.lifetimeMs),
      standingUnreadable: true,
    });
    expect(host.mints[0]).toMatchObject({ quota: FREE_ROW.perAppCreditBudget });
  });
});

describe('the live-app cap', () => {
  it('admits every app up to the row’s cap, and refuses the next with nothing created', async () => {
    await seedLiveInScopeRecords(builder(), FREE_ROW.liveAppCap - 1);
    await launchApp();
    const before = await created();

    const { choice, result } = await pick();
    expect(result).toMatchObject({ outcome: 'refused', code: 'live_app_cap' });
    expect(await created()).toEqual(before);
    expect(await onboardingChoiceService.getChoice(choice.id, f.ctx)).toMatchObject({
      refusalCode: 'live_app_cap',
      refusalMessage: capCopy('en'),
    });
  });

  it.each(['en', 'zh'] as const)(
    'records the refusal in the person’s words (%s)',
    async (locale) => {
      await seedLiveInScopeRecords(builder(), FREE_ROW.liveAppCap);
      const { choice } = await pick(locale);
      const stored = await onboardingChoiceService.getChoice(choice.id, f.ctx);
      expect(stored?.refusalMessage).toBe(capCopy(locale));
      expect(stored?.refusalMessage).not.toContain('liveAppCap');
      expectPlainCopy(stored!.refusalMessage!);
    },
  );

  it('never refuses a paying builder who holds as many', async () => {
    await seedLiveInScopeRecords(builder(), FREE_ROW.liveAppCap);
    host.subscription = 'active';
    const before = await created();
    expect((await launchApp()).outcome).toBe('launched');
    expect(await created()).toEqual({
      projects: before.projects + 1,
      repositories: before.repositories + 1,
      mints: before.mints + 1,
      keys: before.keys + 1,
      jobs: before.jobs + 1,
      records: before.records + 1,
    });
  });

  it('does not count an app already taken down', async () => {
    await seedLiveInScopeRecords(builder(), FREE_ROW.liveAppCap - 1);
    await seedReleasedRecord(builder());
    expect((await launchApp()).outcome).toBe('launched');
  });
});

const builder = () => ({ userId: f.ownerId, workspaceId: f.workspaceId });

// ── the sweep ───────────────────────────────────────────────────────────────

describe('the sweep takes an expired app down', () => {
  it('in the fixed order, through the job itself, only once its expiry has passed', async () => {
    const app = await launchOnline();
    const realMark = buildRecordService.markExpired;
    vi.spyOn(buildRecordService, 'markExpired').mockImplementation(async (...args) => {
      host.effects.push('mark');
      return realMark(...args);
    });
    expect(await sweep({ now: after(app.record, -1) })).toEqual(NOTHING);
    expect(host.effects).toEqual([]);

    // The scheduled job, at a clock just past the expiry the launch wrote.
    vi.useFakeTimers({ toFake: ['Date'], now: after(app.record) });
    try {
      const answer = await directBuildExpirySweep.handler(
        { step: memoSteps() } as never,
        { directBuildExpirySweep: directBuildExpirySweepService } as never,
      );
      expect(answer).toEqual(ONE);
    } finally {
      vi.useRealTimers();
    }
    expect(host.effects).toEqual([...releaseOrder(app), 'mark']);
    expect((await recordRow(app.record.id)).expiredAt).not.toBeNull();
    await expectReleased(app, (await recordRow(app.record.id)).expiredAt!);
  });

  it.each([
    ['the revoke', () => vi.mocked(appKeyClient.revokeGatewayAppKey)],
    ['the destroy', () => vi.mocked(getHostingDeployPort('fly').destroyApp)],
    ['the archive', () => vi.mocked(repoArchive.archiveMotirRepository)],
    ['the mark', () => vi.spyOn(buildRecordService, 'markExpired')],
  ])('cut off at %s, it is finished by the next run with nothing done twice', async (_n, seam) => {
    const app = await launchOnline();
    const now = after(app.record);
    seam().mockRejectedValueOnce(new Error('cut off'));
    expect(await sweep({ now })).toEqual({ selected: 1, released: 0, failed: 1 });
    expect((await recordRow(app.record.id)).expiredAt).toBeNull();

    expect(await sweep({ now })).toEqual(ONE);
    expect(host.effects).toEqual(releaseOrder(app));
    await expectReleased(app, now);

    expect(await sweep({ now })).toEqual(NOTHING);
    expect(host.effects).toEqual(releaseOrder(app));
  });

  it('never touches a repository the organisation brought to the same project', async () => {
    const app = await launchOnline();
    const brought = await seedOrganizationRepository(f.workspaceId, app.repository.projectId);
    const now = after(app.record);
    expect(await sweep({ now })).toEqual(ONE);
    expect(await repoRow(brought.id)).toEqual(brought);
    expect(host.effects.filter((e) => e.startsWith('archive:'))).toEqual([releaseOrder(app)[2]]);
    await expectReleased(app, now);
  });

  it('releases a build that never started, whose key the launch already took back', async () => {
    container.boot = 'throws';
    const { choice } = await pick();
    const record = (await buildRecordService.getByChoiceId(choice.id, scope()))!;
    expect(record).toMatchObject({ outcome: 'failed', gatewayKeyRef: null });
    expect(host.keys.size).toBe(0);

    const now = after(record);
    expect(await sweep({ now })).toEqual(ONE);
    expect(await recordRow(record.id)).toMatchObject({ outcome: 'failed', expiredAt: now });
    expect(host.keys.size).toBe(0);
  });

  it('releases a failed build that still holds a key and a repository', async () => {
    const app = await launchOnline();
    await adminDb.buildRecord.update({
      where: { id: app.record.id },
      data: { outcome: 'failed', failureCode: 'generation_failed' },
    });
    expect(host.keys.size).toBe(1);
    const now = after(app.record);
    expect(await sweep({ now })).toEqual(ONE);
    expect(host.keys.size).toBe(0);
    expect((await repoRow(app.repository.id)).state).toBe('released');
    expect(await recordRow(app.record.id)).toMatchObject({ outcome: 'failed', expiredAt: now });
  });
});

describe('an app whose expiry is lifted stays', () => {
  async function expectUntouched(app: OnlineApp) {
    expect(host.effects).toEqual([]);
    expect(await recordRow(app.record.id)).toMatchObject({ expiresAt: null, expiredAt: null });
    expect((await appRow(app.repository.id)).state).toBe('live');
    expect((await repoRow(app.repository.id)).state).toBe('created');
  }

  it('by releaseExpiry before it is due: the sweep never selects it', async () => {
    const app = await launchOnline();
    const { released } = await buildDirectlyExpiryService.releaseExpiry(app.record.id, scope());
    expect(released).toBe(true);
    expect(await sweep({ now: after(app.record) })).toEqual(NOTHING);
    await expectUntouched(app);
  });

  it('by the sweep itself, when its builder pays by then: selected, and nothing released', async () => {
    const app = await launchOnline();
    host.subscription = 'active';
    _resetOrgPlanCache();
    expect(await sweep({ now: after(app.record) })).toEqual({
      selected: 1,
      released: 0,
      failed: 0,
    });
    await expectUntouched(app);
    // Its existing key loses its ceiling in that step: the same key, and none minted.
    expect(host.lifted).toEqual([app.record.gatewayKeyRef]);
    expect(host.mints).toHaveLength(1);
    expect(host.keys.has(app.record.gatewayKeyRef!)).toBe(true);
  });
});

// The app's own budget goes away when its organisation gets a plan (Story MOTIR-13447).
describe('an app built before the plan loses its budget when the plan arrives', () => {
  const push = () =>
    billingPropagationService.setAiIncludedSeat({
      organizationId: f.workspace.organizationId,
      included: true,
    });

  it('by the billing push: every live app’s existing key is lifted, and nothing else moves', async () => {
    const app = await launchOnline();
    const second = await launchApp();
    expect(host.mints.map((m) => m.quota)).toEqual([
      BUILD_DIRECTLY_LIMITS.free.perAppCreditBudget,
      BUILD_DIRECTLY_LIMITS.free.perAppCreditBudget,
    ]);

    host.subscription = 'active';
    await push();
    expect([...new Set(host.lifted)].sort()).toEqual(
      [app.record.gatewayKeyRef, second.gatewayKeyRef].sort(),
    );
    expect(host.effects).toEqual([]);
    expect(host.mints).toHaveLength(2);
    expect(await recordRow(app.record.id)).toMatchObject({
      expiresAt: null,
      expiredAt: null,
      gatewayKeyRef: app.record.gatewayKeyRef,
    });
    expect((await appRow(app.repository.id)).state).toBe('live');
  });

  it('a later push reaches an app that has no expiry left to lift', async () => {
    const app = await launchOnline();
    await buildDirectlyExpiryService.releaseExpiry(app.record.id, scope());
    host.subscription = 'active';
    await push();
    expect(host.lifted).toEqual([app.record.gatewayKeyRef]);
  });

  it('keeps every budget while the plan cannot be read', async () => {
    await launchOnline();
    host.subscription = 'active';
    host.readsBeforeOutage = 0;
    _resetOrgPlanCache();
    await push();
    expect(host.lifted).toEqual([]);
  });

  it('never lifts the key of an app the sweep took down', async () => {
    const app = await launchOnline();
    expect(await sweep({ now: after(app.record) })).toEqual(ONE);
    host.subscription = 'active';
    await push();
    expect(host.lifted).toEqual([]);
  });
});

describe('converting the project says nothing about the expiry', () => {
  it('a regular project’s app keeps its expiry and is released at it', async () => {
    const app = await launchOnline();
    const release = vi.spyOn(buildDirectlyExpiryService, 'releaseExpiry');
    await adminDb.project.update({
      where: { id: app.repository.projectId },
      data: { kind: 'regular' },
    });
    expect((await recordRow(app.record.id)).expiresAt).toEqual(app.record.expiresAt);
    expect(release).not.toHaveBeenCalled();
    const now = after(app.record);
    expect(await sweep({ now })).toEqual(ONE);
    await expectReleased(app, now);
  });

  it('no production module both writes a project’s kind and lifts an expiry', () => {
    const writers = productionSources().filter(
      ({ text }) =>
        /\bkind:\s*(?:input\.kind|data\.kind|'(?:regular|build_directly)')/.test(text) &&
        /\bproject(?:Repository|sService)?\b/.test(text),
    );
    // Non-vacuous: the module that creates projects is one of them.
    expect(writers.map(({ path }) => path)).toContain('lib/services/projectsService.ts');
    expect(writers.filter(({ text }) => text.includes('releaseExpiry'))).toEqual([]);
  });
});

function productionSources(): { path: string; text: string }[] {
  return ['lib', 'app'].flatMap((root) =>
    readdirSync(join(process.cwd(), root), { recursive: true, encoding: 'utf8' })
      .filter((path) => /\.tsx?$/.test(path))
      .map((path) => ({
        path: `${root}/${path}`,
        text: readFileSync(join(process.cwd(), root, path), 'utf8'),
      })),
  );
}

// ── the address ─────────────────────────────────────────────────────────────

describe('the address of an expired app', () => {
  it('answers expired_application to anyone and to the edge, and a live app still answers', async () => {
    const gone = await launchOnline('gone');
    await sweep({ now: after(gone.record) });
    const live = await launchOnline('here');

    for (const credentialed of [false, true]) {
      const answer = await publicAddressesService.resolveHost(gone.address, { credentialed });
      expect(answer).toEqual({
        kind: 'expired_application',
        workspace: { name: 'Acme' },
        keptForHours: FREE_ROW.lifetimeMs / HOUR_MS,
        pageUrl: `http://localhost:3000/expired?host=${gone.address}`,
      });
      const payload = JSON.stringify(answer);
      expect(payload).not.toContain(gone.repository.name);
      expect(payload).not.toContain(gone.repository.id);
      expect(
        await publicAddressesService.resolveHost(live.address, { credentialed }),
      ).toMatchObject({ kind: 'application', application: { slug: 'here' } });
    }
    expect((await recordRow(gone.record.id)).expiredAt).not.toBeNull();
  });
});

// ── the words ───────────────────────────────────────────────────────────────

function expectPlainCopy(text: string) {
  expect(text).not.toMatch(/prototype|原型/i);
  expect(text).not.toMatch(/repositor|\brepo\b|仓库|代码库/i);
}

describe('the refusal’s copy', () => {
  it('is in every catalogue, in the shape of the English one', () => {
    const files = readdirSync(join(process.cwd(), 'messages')).filter((n) => n.endsWith('.json'));
    for (const locale of locales) {
      expect(files).toContain(`${locale}.json`);
      const catalogue = JSON.parse(
        readFileSync(join(process.cwd(), 'messages', `${locale}.json`), 'utf8'),
      ) as { onboarding: { build: { refusal: { liveAppCap: string } } } };
      const text = catalogue.onboarding.build.refusal.liveAppCap;
      expect(text.trim(), locale).not.toBe('');
      expect(compareMessageShape(capCopy('en'), text, locale), locale).toEqual([]);
      expect(text, locale).not.toMatch(/prototype|原型/i);
    }
    for (const locale of ['en', 'zh'] as const) expectPlainCopy(capCopy(locale));
  });
});
