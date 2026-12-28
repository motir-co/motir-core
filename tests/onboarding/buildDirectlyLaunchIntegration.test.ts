// THE BUILD-DIRECTLY LAUNCH, END TO END (Story MOTIR-8363 · MOTIR-13212) — the gate over the
// writer-to-consumer chain the unit suites each stop short of, against the real datastore.
//
// Real: the build-path page, the launch service, the choice, billing-gate read-through,
// project, repository-set, repository-creation and establish services, the tenant app-key
// service, the generation-job service, the app-shell hook, the environment config service and
// every Postgres row. Faked, each at the seam a shipped suite already installs, and only
// where the call leaves the process: the git host's create call (`provisionRepository`),
// the hosted-org assignment and the quiet fleet / preview / production passes, the GitHub
// write credential and head read (`runGitCredential`), the hosted-agent container
// (`jobFixtures`' boot / settle spies), the queue sender, the gateway's mint and revoke, the
// credit standing, and the session / workspace context / `redirect` of the choice-step suite.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class RedirectError extends Error {
  constructor(public to: string) {
    super(`REDIRECT:${to}`);
  }
}
class NotFoundError extends Error {}
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new RedirectError(to);
  },
  notFound: () => {
    throw new NotFoundError('NOT_FOUND');
  },
}));

const acting = vi.hoisted(() => ({ userId: '', workspaceId: '', locale: 'en' }));
vi.mock('next-intl/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next-intl/server')>()),
  getLocale: async () => acting.locale,
}));
vi.mock('@/lib/workspaces', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workspaces')>()),
  getWorkspaceContext: async () => ({ userId: acting.userId, workspaceId: acting.workspaceId }),
}));
vi.mock('@/lib/ai/motirAiClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/motirAiClient')>()),
  // The establish pass's design-choice read never fails a run; no motir-ai here.
  getPreplanState: vi.fn(async () => {
    throw new Error('no motir-ai in this suite');
  }),
}));
vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: async (name: string, data: Record<string, unknown>) => {
    const { seen } = await import('../generationJob/jobFixtures');
    seen.events.push({ name, data });
  },
}));
vi.mock('@/lib/github/runGitCredential', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/runGitCredential')>()),
  mintRepositoryCredential: async () => {
    const { WRITE_TOKEN } = await import('../generationJob/jobFixtures');
    return {
      repository: 'acme/app',
      token: WRITE_TOKEN,
      expiresAt: new Date(Date.now() + 3600_000),
      author: { name: 'bot', email: 'bot@example.test' },
    };
  },
  readDefaultBranchHeadSha: async () => {
    const { mode } = await import('../generationJob/jobFixtures');
    if (mode.head instanceof Error) throw mode.head;
    return mode.head;
  },
  revokeRepositoryCredential: async (token: string) => {
    const { seen } = await import('../generationJob/jobFixtures');
    seen.revoked.push(token);
    return true;
  },
}));
vi.mock('@/lib/orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestrator')>()),
  hostedAgentFleetConfig: () => ({ image: 'img@sha256:abc', region: 'iad' }),
}));
vi.mock('@/lib/gateway/runKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/runKeyClient')>()),
  gatewayRunUrl: () => 'https://gateway.test',
}));

import BuildPathPage from '@/app/(onboarding)/onboarding/build/[choiceId]/page';
import { db } from '@/lib/db';
import { ENVIRONMENT_CONFIG_KEY_ENV } from '@/lib/environmentConfig/crypto';
import * as appKeyClient from '@/lib/gateway/appKeyClient';
import { GatewayAppKeyRefusedError } from '@/lib/gateway/errors';
import { GENERATION_ENV } from '@/lib/generationJob/vocabulary';
import { repoProvisioningClient, type ProvisionedRepo } from '@/lib/github/repoProvisioning';
import { getMessagesFor } from '@/lib/i18n/messages';
import { HOSTING_USE_CASES } from '@/lib/hosting/vocabulary';
import {
  buildDirectlyHostingValues,
  deriveHostingUseCase,
  matchBuildDirectlyStarter,
} from '@/lib/hosting/buildDirectlyUseCase';
import { RepoNameTakenOnHostError } from '@/lib/github/repoProvisioning';
import { projectsService } from '@/lib/services/projectsService';
import {
  ESTABLISHED_PROJECT_REPO_STATES,
  SEED_SOURCE_ORGANIZATION,
  isOrganizationSeedSource,
} from '@/lib/projectRepos/vocabulary';
import { aiPlanGateService } from '@/lib/services/aiPlanGateService';
import { billingService } from '@/lib/services/billingService';
import { buildRecordService } from '@/lib/services/buildRecordService';
import { fleetGithubOrgAssignmentService } from '@/lib/services/fleetGithubOrgAssignmentService';
import { fleetRunnerVariableService } from '@/lib/services/fleetRunnerVariableService';
import { generationJobService } from '@/lib/services/generationJobService';
import { hostedAgentContainerService } from '@/lib/services/hostedAgentContainerService';
import { BUILD_PAGE_PATH } from '@/lib/onboarding/buildPath';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { previewEnablementService } from '@/lib/services/previewEnablementService';
import { productionEnablementService } from '@/lib/services/productionEnablementService';
import { projectRunnerGroupService } from '@/lib/services/projectRunnerGroupService';
import { seedRegistryService } from '@/lib/services/seedRegistryService';
import { createTestUser } from '../fixtures/userFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  entities,
  installServiceSpies,
  memoSteps,
  mode as containerMode,
  readAppShellEntry,
  resetSeams,
  screens,
  seedMotirSystemAccount,
  seen,
} from '../generationJob/jobFixtures';

const OWN_USE = 'a booking page for my dog-walking business';
const MULTI =
  'a booking platform many dog-walking businesses use to take bookings from their own customers';

let f: Awaited<ReturnType<typeof makeWorkItemFixture>>;
let logs: string[];

/** What exists "outside" the database, and what crossed each seam. */
const host = {
  repos: new Set<string>(),
  nextProviderId: 910_000,
  provisioned: [] as Array<{ name: string; stateAtCall: string | null }>,
  provisionDelayMs: 0,
  provisionFails: false,
  keys: new Map<number, string>(),
  nextKey: 1,
  mints: [] as Array<Record<string, unknown>>,
  revokes: [] as number[],
  mintFails: false,
  access: { applicable: true, balance: 100, hasPaidAiPlan: true },
  aiCalls: 0,
};

function resetHost(): void {
  host.repos.clear();
  host.nextProviderId = 910_000;
  host.provisioned = [];
  host.provisionDelayMs = 0;
  host.provisionFails = false;
  host.keys.clear();
  host.nextKey = 1;
  host.mints = [];
  host.revokes = [];
  host.mintFails = false;
  host.access = { applicable: true, balance: 100, hasPaidAiPlan: true };
  host.aiCalls = 0;
}

function installSeams(): void {
  installServiceSpies();
  vi.spyOn(aiPlanGateService, 'hasPaidAiPlan').mockResolvedValue(true);
  vi.spyOn(fleetGithubOrgAssignmentService, 'ensureHostedGithubOrg').mockResolvedValue({
    outcome: 'unconfigured',
  } as never);
  vi.spyOn(fleetGithubOrgAssignmentService, 'readHostedGithubOrg').mockResolvedValue(null);
  vi.spyOn(projectRunnerGroupService, 'syncQuietly').mockResolvedValue(undefined as never);
  vi.spyOn(fleetRunnerVariableService, 'ensureQuietly').mockResolvedValue(undefined as never);
  vi.spyOn(previewEnablementService, 'enableQuietly').mockResolvedValue(undefined as never);
  vi.spyOn(productionEnablementService, 'enableQuietly').mockResolvedValue(undefined as never);

  vi.spyOn(billingService, 'getAiAccessForContext').mockImplementation(async () => {
    host.aiCalls++;
    return { ...host.access } as never;
  });

  vi.spyOn(repoProvisioningClient, 'provisionRepository').mockImplementation(
    async (input: { name: string }): Promise<ProvisionedRepo> => {
      const row = await adminDb.projectRepo.findFirst({ where: { name: input.name } });
      host.provisioned.push({ name: input.name, stateAtCall: row?.state ?? null });
      if (host.provisionDelayMs) await new Promise((r) => setTimeout(r, host.provisionDelayMs));
      if (host.provisionFails) throw new RepoNameTakenOnHostError(input.name);
      const adopted = host.repos.has(input.name);
      host.repos.add(input.name);
      return {
        installationId: '551100',
        providerRepoId: adopted ? String(host.nextProviderId - 1) : String(host.nextProviderId++),
        owner: 'motir-projects',
        name: input.name,
        defaultBranch: 'main',
        adopted,
        seedHeadSha: 'seed-head',
      } as ProvisionedRepo;
    },
  );

  vi.spyOn(appKeyClient, 'mintGatewayAppKey').mockImplementation(async (input) => {
    host.mints.push({ ...input });
    if (host.mintFails) {
      throw new GatewayAppKeyRefusedError(400, 'app_key_not_minted', 'the gateway refused');
    }
    const keyId = host.nextKey++;
    const key = `sk-integration-secret-${keyId}`;
    host.keys.set(keyId, key);
    return {
      key,
      keyId,
      projectRef: input.projectRef,
      coreOrganizationId: input.coreOrganizationId,
      expiresAt: input.expiresAt,
      lane: 'app',
    };
  });
  vi.spyOn(appKeyClient, 'revokeGatewayAppKey').mockImplementation(async (keyId) => {
    host.revokes.push(keyId);
    return { keyId, revoked: host.keys.delete(keyId) ? 1 : 0 };
  });
  vi.spyOn(appKeyClient, 'revokeGatewayAppKeysForProject').mockImplementation(async (ref) => ({
    projectRef: ref,
    revoked: 0,
  }));
}

// The launch stores the minted key encrypted (MOTIR-13590), so it needs the key the
// environment-config suites stub.
const savedConfigKey = process.env[ENVIRONMENT_CONFIG_KEY_ENV];

beforeEach(async () => {
  await truncateAuthTables();
  process.env[ENVIRONMENT_CONFIG_KEY_ENV] = 'd'.repeat(64);
  resetSeams();
  resetHost();
  acting.locale = 'en';
  f = await makeWorkItemFixture({ name: 'Shop', identifier: 'SHOP' });
  await seedMotirSystemAccount();
  acting.userId = f.ownerId;
  acting.workspaceId = f.workspaceId;
  logs = [];
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  installSeams();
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

// ── helpers ──────────────────────────────────────────────────────────────────

async function choose(
  idea: string,
  opts: { withProject?: boolean; choice?: 'build_directly' | 'plan'; userId?: string } = {},
) {
  const { withProject = true, choice = 'build_directly', userId = f.ownerId } = opts;
  return onboardingChoiceService.createChoice({
    workspaceId: f.workspaceId,
    projectId: withProject ? f.projectId : null,
    userId,
    ideaText: idea,
    choice,
  });
}

type Visit = { to: string } | { notFound: true };

/** Open the build path as the signed-in person; a redirect or a not-found is the answer. */
async function visit(choiceId: string): Promise<Visit> {
  try {
    await BuildPathPage({ params: Promise.resolve({ choiceId }) });
  } catch (err) {
    if (err instanceof RedirectError) return { to: err.to };
    if (err instanceof NotFoundError) return { notFound: true };
    throw err;
  }
  throw new Error('the build path answered neither a redirect nor a not-found');
}

async function counts() {
  return {
    projects: await adminDb.project.count({ where: { workspaceId: f.workspaceId } }),
    buildDirectlyProjects: await adminDb.project.count({
      where: { workspaceId: f.workspaceId, kind: 'build_directly' },
    }),
    repoRows: await adminDb.projectRepo.count(),
    keys: host.keys.size,
    mints: host.mints.length,
    jobs: await adminDb.generationJob.count(),
    records: await adminDb.buildRecord.count(),
    workItems: await adminDb.workItem.count(),
    plans: await adminDb.generationManifest.count(),
  };
}

async function launchedProject() {
  return adminDb.project.findFirstOrThrow({
    where: { workspaceId: f.workspaceId, kind: 'build_directly' },
  });
}

function copyOf(locale: 'en' | 'zh', key: 'noCredit' | 'exhausted'): string {
  const messages = getMessagesFor(locale) as unknown as {
    onboarding: { build: { refusal: Record<string, string> } };
  };
  return messages.onboarding.build.refusal[key]!;
}

async function expectedStarter(idea: string): Promise<string> {
  return matchBuildDirectlyStarter(idea, await seedRegistryService.listActiveEntries()).key;
}

// ── the launched path ───────────────────────────────────────────────────────

describe('a build-directly launch for an own-use idea', () => {
  it('redirects into the new project and adds one of each thing', async () => {
    const choice = await choose(OWN_USE);
    const before = await counts();
    expect(await visit(choice.id)).toEqual({ to: BUILD_PAGE_PATH });
    const after = await counts();

    expect(after.buildDirectlyProjects).toBe(before.buildDirectlyProjects + 1);
    expect(after.projects).toBe(before.projects + 1);
    expect(after.repoRows).toBe(before.repoRows + 1);
    expect(after.mints).toBe(before.mints + 1);
    expect(after.keys).toBe(1);
    expect(after.jobs).toBe(before.jobs + 1);
    expect(after.records).toBe(before.records + 1);

    const project = await launchedProject();
    expect(project.workspaceId).toBe(f.workspaceId);
    // The active project resolves, through the real read, to the launched project.
    expect((await projectsService.getActiveProject(f.ownerId, f.workspaceId))?.id).toBe(project.id);
  });

  it('creates the one repository row — established only after the host created it', async () => {
    const choice = await choose(OWN_USE);
    await visit(choice.id);
    const project = await launchedProject();
    const rows = await adminDb.projectRepo.findMany({ where: { projectId: project.id } });
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect((ESTABLISHED_PROJECT_REPO_STATES as readonly string[]).includes(row.state)).toBe(true);
    expect(isOrganizationSeedSource(row.seedSource)).toBe(false);
    expect(row.seedSource).not.toBe(SEED_SOURCE_ORGANIZATION);
    expect(row.seedSource).toBe(await expectedStarter(OWN_USE));
    // The host was asked once, and the row was still being created when it was.
    expect(host.provisioned).toEqual([{ name: row.name, stateAtCall: 'creating' }]);
  });

  it('derives internal_tool for the own-use idea and puts the use case on every consumer', async () => {
    const choice = await choose(OWN_USE);
    await visit(choice.id);
    const project = await launchedProject();
    const row = await adminDb.projectRepo.findFirstOrThrow({ where: { projectId: project.id } });
    const record = await adminDb.buildRecord.findFirstOrThrow({ where: { choiceId: choice.id } });
    expect(row.hostingUseCase).toBe('internal_tool');
    expect(record.hostingUseCase).toBe('internal_tool');
    expect(deriveHostingUseCase(OWN_USE)).toBe('internal_tool');
    expect(row.seedSource).toBe(await expectedStarter(OWN_USE));
    // Nothing but the credit standing was read from motir-ai; no model call, no question.
    expect(host.aiCalls).toBe(1);
    expect(seen.events.filter((e) => e.name !== 'generation/first-build')).toEqual([]);
  });

  it('derives mvp (never planned_product) for the multi-tenant idea picked anyway', async () => {
    const choice = await choose(MULTI);
    await visit(choice.id);
    const project = await launchedProject();
    const row = await adminDb.projectRepo.findFirstOrThrow({ where: { projectId: project.id } });
    const record = await adminDb.buildRecord.findFirstOrThrow({ where: { choiceId: choice.id } });
    expect(row.hostingUseCase).toBe('mvp');
    expect(record.hostingUseCase).toBe('mvp');
    expect(row.seedSource).toBe(await expectedStarter(MULTI));
    expect((HOSTING_USE_CASES as readonly string[]).includes(row.hostingUseCase!)).toBe(true);
    expect(row.hostingUseCase).not.toBe('planned_product');
    expect(buildDirectlyHostingValues(MULTI).useCase).toBe('mvp');
  });

  it('starts one generation job whose use case, env and token come from the launch', async () => {
    const choice = await choose(OWN_USE);
    await visit(choice.id);
    const project = await launchedProject();
    const row = await adminDb.projectRepo.findFirstOrThrow({ where: { projectId: project.id } });
    const jobs = await adminDb.generationJob.findMany({ where: { projectRepositoryId: row.id } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.hostingUseCase).toBe(row.hostingUseCase);

    expect(seen.boots).toHaveLength(1);
    const boot = seen.boots[0]!;
    expect(boot.request.env).toMatchObject({
      [GENERATION_ENV.idea]: OWN_USE,
      [GENERATION_ENV.hostingUseCase]: 'internal_tool',
      [GENERATION_ENV.repository]: 'acme/app',
    });
    // The token handed to the start is the value the mint returned, not its reference.
    expect(boot.admissionEnv?.[GENERATION_ENV.gatewayToken]).toBe(host.keys.get(1));
  });

  it('records the key reference only — no row holds, and nothing logs, the key value', async () => {
    const choice = await choose(OWN_USE);
    await visit(choice.id);
    const project = await launchedProject();
    const row = await adminDb.projectRepo.findFirstOrThrow({ where: { projectId: project.id } });
    const record = await adminDb.buildRecord.findFirstOrThrow({ where: { choiceId: choice.id } });
    const job = await adminDb.generationJob.findFirstOrThrow({
      where: { projectRepositoryId: row.id },
    });
    expect(record).toMatchObject({
      userId: f.ownerId,
      projectId: project.id,
      repositoryId: row.id,
      hostingUseCase: 'internal_tool',
      gatewayKeyRef: 1,
      generationJobId: job.id,
      outcome: 'launched',
      failureCode: null,
      failureMessage: null,
    });
    const key = host.keys.get(1)!;
    for (const written of [record, row, job]) {
      expect(JSON.stringify(written)).not.toContain(key);
    }
    expect(logs.join('\n')).not.toContain(key);

    const read = await buildRecordService.getByChoiceId(choice.id, { workspaceId: f.workspaceId });
    expect(read).toMatchObject({ gatewayKeyRef: 1, outcome: 'launched' });
    expect(JSON.stringify(read)).not.toContain(key);
  });

  it('mints one key for the new project and the paying organisation', async () => {
    const choice = await choose(OWN_USE);
    await visit(choice.id);
    const project = await launchedProject();
    const workspace = await adminDb.workspace.findUniqueOrThrow({ where: { id: f.workspaceId } });
    expect(host.mints).toHaveLength(1);
    const mint = host.mints[0]!;
    expect(Object.keys(mint).sort()).toEqual(
      ['coreOrganizationId', 'expiresAt', 'models', 'projectRef', 'quota'].sort(),
    );
    expect(mint).toMatchObject({
      projectRef: project.id,
      coreOrganizationId: workspace.organizationId,
    });
  });

  it('creates no plan and no work item, and links neither to the record', async () => {
    const choice = await choose(OWN_USE);
    const before = await counts();
    await visit(choice.id);
    const after = await counts();
    expect(after.workItems).toBe(before.workItems);
    expect(after.plans).toBe(before.plans);
    const project = await launchedProject();
    expect(await adminDb.workItem.count({ where: { projectId: project.id } })).toBe(0);
    const record = await adminDb.buildRecord.findFirstOrThrow({ where: { choiceId: choice.id } });
    expect(Object.keys(record).filter((k) => /workItem|plan/i.test(k))).toEqual([]);
  });
});

// ── idempotency and retry ───────────────────────────────────────────────────

describe('idempotency on the recorded choice', () => {
  it('two concurrent visits and a later one answer the one launch', async () => {
    host.provisionDelayMs = 60;
    const choice = await choose(OWN_USE);
    const answers = await Promise.all([visit(choice.id), visit(choice.id)]);
    expect(answers).toEqual([{ to: BUILD_PAGE_PATH }, { to: BUILD_PAGE_PATH }]);
    expect(await visit(choice.id)).toEqual({ to: BUILD_PAGE_PATH });
    const after = await counts();
    expect(after.buildDirectlyProjects).toBe(1);
    expect(after.repoRows).toBe(1);
    expect(after.keys).toBe(1);
    expect(after.mints).toBe(1);
    expect(after.jobs).toBe(1);
    expect(after.records).toBe(1);
    expect(host.provisioned).toHaveLength(1);
  }, 30_000);

  it('retries after a refused mint: one project, one repository, one key, one job, one settled record', async () => {
    const choice = await choose(OWN_USE);
    host.mintFails = true;
    const failed = await visit(choice.id);
    // The failure left a project behind, so the person lands inside it.
    expect(failed).toEqual({ to: BUILD_PAGE_PATH });
    const project = await launchedProject();
    expect(
      await adminDb.buildRecord.findFirstOrThrow({ where: { choiceId: choice.id } }),
    ).toMatchObject({
      outcome: 'failed',
      gatewayKeyRef: null,
      repositoryId: null,
    });

    host.mintFails = false;
    expect(await visit(choice.id)).toEqual({ to: BUILD_PAGE_PATH });

    const after = await counts();
    expect(after.buildDirectlyProjects).toBe(1);
    expect(
      await adminDb.project.findFirstOrThrow({ where: { kind: 'build_directly' } }),
    ).toMatchObject({
      id: project.id,
    });
    expect(after.repoRows).toBe(1);
    expect(after.keys).toBe(1);
    expect(after.jobs).toBe(1);
    // The host's repository was adopted by the retry, never created twice.
    expect(host.repos.size).toBe(1);
    expect(host.provisioned).toHaveLength(2);
    const records = await adminDb.buildRecord.findMany({ where: { choiceId: choice.id } });
    expect(records).toHaveLength(1);
    const row = await adminDb.projectRepo.findFirstOrThrow({ where: { projectId: project.id } });
    const job = await adminDb.generationJob.findFirstOrThrow({});
    expect(records[0]).toMatchObject({
      outcome: 'launched',
      repositoryId: row.id,
      hostingUseCase: 'internal_tool',
      gatewayKeyRef: 1,
      generationJobId: job.id,
      failureCode: null,
      failureMessage: null,
    });
  });
});

// ── reopening the address from another project (MOTIR-13294) ──────────────────

describe('reopening a launched choice with another project active', () => {
  const activeProjectId = async (userId = f.ownerId) =>
    (await projectsService.getActiveProject(userId, f.workspaceId))?.id;
  const switchTo = (projectId: string, userId = f.ownerId) =>
    projectsService.setActiveProject({ userId, workspaceId: f.workspaceId, projectId });

  it('makes the build’s own project active, lands where the first visit did and creates nothing', async () => {
    const choice = await choose(OWN_USE);
    const first = await visit(choice.id);
    const build = await launchedProject();
    const before = await counts();
    await switchTo(f.projectId);
    expect(await activeProjectId()).toBe(f.projectId);

    expect(await visit(choice.id)).toEqual(first);
    expect(await activeProjectId()).toBe(build.id);
    expect(await counts()).toEqual(before);
    expect(host.provisioned).toHaveLength(1);
    expect(seen.boots).toHaveLength(1);
  });

  it('opens the build the address names, not another build that is active', async () => {
    const one = await choose(OWN_USE);
    await visit(one.id);
    const oneProject = await activeProjectId();
    const two = await choose(MULTI);
    await visit(two.id);
    const twoProject = await activeProjectId();
    expect(twoProject).not.toBe(oneProject);

    await visit(one.id);
    expect(await activeProjectId()).toBe(oneProject);
    await visit(two.id);
    expect(await activeProjectId()).toBe(twoProject);
  });

  it('is not found when the person can no longer open the project, and changes nothing', async () => {
    const member = await createTestUser({ name: 'Builder' });
    await adminDb.workspaceMembership.create({
      data: { userId: member.id, workspaceId: f.workspaceId, workspaceRole: 'manager' },
    });
    acting.userId = member.id;
    const choice = await choose(OWN_USE, { userId: member.id });
    expect(await visit(choice.id)).not.toEqual({ notFound: true });
    const build = await launchedProject();
    expect(await activeProjectId(member.id)).toBe(build.id);

    // Demoted since: a Manager reaches every project of the workspace.
    await adminDb.workspaceMembership.updateMany({
      where: { userId: member.id, workspaceId: f.workspaceId },
      data: { workspaceRole: 'member' },
    });
    await switchTo(f.projectId, member.id);
    await adminDb.projectMembership.deleteMany({
      where: { projectId: build.id, userId: member.id },
    });
    await adminDb.project.update({
      where: { id: build.id },
      data: { accessMode: 'members' },
    });
    const before = await counts();

    expect(await visit(choice.id)).toEqual({ notFound: true });
    expect(await activeProjectId(member.id)).toBe(f.projectId);
    expect(await counts()).toEqual(before);
  });
});

// ── refusals ────────────────────────────────────────────────────────────────

describe('a refusal for no credit or an exhausted budget', () => {
  const standing = {
    no_credit: { applicable: true, balance: 0, hasPaidAiPlan: false },
    budget_exhausted: { applicable: true, balance: 0, hasPaidAiPlan: true },
  } as const;

  for (const [code, key] of [
    ['no_credit', 'noCredit'],
    ['budget_exhausted', 'exhausted'],
  ] as const) {
    for (const withProject of [true, false]) {
      const entrance = withProject ? 'onboarding choice' : 'create-project question';
      it(`${code} from the ${entrance} records the copy and creates nothing`, async () => {
        host.access = { ...standing[code] };
        const choice = await choose(OWN_USE, { withProject });
        const before = await counts();
        const answer = await visit(choice.id);
        expect(await counts()).toEqual(before);

        const expectedTo = withProject
          ? `/onboarding?blocked=${choice.id}`
          : `/workbench?createProjectChoice=${choice.id}`;
        expect(answer).toEqual({ to: expectedTo });

        const stored = await onboardingChoiceService.getChoice(choice.id, f.ctx);
        expect(stored).toMatchObject({ refusalCode: code, refusalMessage: copyOf('en', key) });
        expect(stored?.refusalMessage).not.toMatch(/prototype/i);
        expect(await adminDb.buildRecord.count()).toBe(0);
        expect(seen.boots).toHaveLength(0);
      });
    }
  }

  it('records the copy in the person’s locale, in neither locale containing "Prototype"', async () => {
    acting.locale = 'zh';
    host.access = { ...standing.no_credit };
    const choice = await choose(OWN_USE);
    await visit(choice.id);
    const stored = await onboardingChoiceService.getChoice(choice.id, f.ctx);
    expect(stored?.refusalMessage).toBe(copyOf('zh', 'noCredit'));
    expect(copyOf('zh', 'noCredit')).not.toMatch(/prototype/i);
    expect(copyOf('en', 'noCredit')).not.toMatch(/prototype/i);
    expect(copyOf('zh', 'exhausted')).not.toMatch(/prototype/i);
    expect(copyOf('en', 'exhausted')).not.toMatch(/prototype/i);
  });
});

// ── failure seams ───────────────────────────────────────────────────────────

describe('the failure seams', () => {
  it('a refused mint: stated failure, no job, no established row, retry settles the same record', async () => {
    const choice = await choose(OWN_USE);
    host.mintFails = true;
    await visit(choice.id);

    const record = await adminDb.buildRecord.findFirstOrThrow({ where: { choiceId: choice.id } });
    expect(record.outcome).toBe('failed');
    expect(record.failureCode).toBeTruthy();
    expect(record.failureMessage).toBeTruthy();
    expect(await adminDb.generationJob.count()).toBe(0);
    const project = await launchedProject();
    const rows = await adminDb.projectRepo.findMany({ where: { projectId: project.id } });
    expect(
      rows.filter((r) => (ESTABLISHED_PROJECT_REPO_STATES as readonly string[]).includes(r.state)),
    ).toEqual([]);
    // The repository stays on the host for the retry's create door to adopt.
    expect(host.repos.size).toBe(1);

    host.mintFails = false;
    await visit(choice.id);
    const settled = await adminDb.buildRecord.findMany({ where: { choiceId: choice.id } });
    expect(settled).toHaveLength(1);
    expect(settled[0]!.id).toBe(record.id);
    expect(settled[0]).toMatchObject({ outcome: 'launched', failureCode: null });
    expect(settled[0]!.generationJobId).not.toBeNull();
    expect(await adminDb.generationJob.count()).toBe(1);
    expect(await adminDb.project.count({ where: { kind: 'build_directly' } })).toBe(1);
  });

  it('a container that cannot boot: the key is revoked, the row removed, the job failed', async () => {
    containerMode.boot = 'throws';
    const choice = await choose(OWN_USE);
    const answer = await visit(choice.id);
    // The failure left a project behind, so nothing reports success by landing outside it.
    expect(answer).toEqual({ to: BUILD_PAGE_PATH });

    const record = await adminDb.buildRecord.findFirstOrThrow({ where: { choiceId: choice.id } });
    expect(record.outcome).toBe('failed');
    expect(record.failureCode).toBeTruthy();
    expect(record.failureMessage).toBeTruthy();
    expect(host.revokes).toEqual([1]);
    expect(host.keys.size).toBe(0);
    const project = await launchedProject();
    expect(
      await adminDb.projectRepo.count({
        where: { projectId: project.id, state: { in: [...ESTABLISHED_PROJECT_REPO_STATES] } },
      }),
    ).toBe(0);
    const jobs = await adminDb.generationJob.findMany({});
    for (const job of jobs) {
      expect(job.status).toBe('failed');
      expect(job.status).not.toBe('succeeded');
    }
    expect(host.repos.size).toBe(1);
  });

  it('a refused repository creation: failed record, unestablished row, no key, no job', async () => {
    host.provisionFails = true;
    const choice = await choose(OWN_USE);
    const answer = await visit(choice.id);
    expect(answer).toEqual({ to: BUILD_PAGE_PATH });

    const record = await adminDb.buildRecord.findFirstOrThrow({ where: { choiceId: choice.id } });
    expect(record).toMatchObject({ outcome: 'failed', repositoryId: null, gatewayKeyRef: null });
    expect(record.failureCode).toBeTruthy();
    expect(record.failureMessage).toBeTruthy();
    const project = await launchedProject();
    const rows = await adminDb.projectRepo.findMany({ where: { projectId: project.id } });
    expect(rows).toHaveLength(1);
    expect((ESTABLISHED_PROJECT_REPO_STATES as readonly string[]).includes(rows[0]!.state)).toBe(
      false,
    );
    expect(host.mints).toHaveLength(0);
    expect(await adminDb.generationJob.count()).toBe(0);
  });
});

// ── refused choice shapes ───────────────────────────────────────────────────

describe('a choice that cannot be launched', () => {
  async function expectUntouched(choiceId: string, before: Awaited<ReturnType<typeof counts>>) {
    expect(await visit(choiceId)).toEqual({ notFound: true });
    expect(await counts()).toEqual(before);
    const row = await adminDb.onboardingChoice.findUnique({ where: { id: choiceId } });
    if (row) expect(row).toMatchObject({ refusalCode: null, refusalMessage: null });
  }

  it('an id that does not exist', async () => {
    await expectUntouched('missing-choice-id', await counts());
  });

  it('another person’s choice', async () => {
    const other = await adminDb.user.create({
      data: { email: 'other-person@example.test', name: 'Other' },
    });
    const choice = await choose(OWN_USE, { userId: other.id });
    await expectUntouched(choice.id, await counts());
  });

  it('a choice in another workspace', async () => {
    const elsewhere = await makeWorkItemFixture({ name: 'Elsewhere', identifier: 'ELS' });
    const choice = await onboardingChoiceService.createChoice({
      workspaceId: elsewhere.workspaceId,
      projectId: elsewhere.projectId,
      userId: elsewhere.ownerId,
      ideaText: OWN_USE,
      choice: 'build_directly',
    });
    await expectUntouched(choice.id, await counts());
  });

  it('a choice that records the plan pick', async () => {
    const choice = await choose(OWN_USE, { choice: 'plan' });
    await expectUntouched(choice.id, await counts());
  });
});

// ── the app shell after a succeeded job ─────────────────────────────────────

describe('the app-shell flag after a succeeded generation job', () => {
  async function succeed(idea: string, hasMultipleDestinations: boolean) {
    const choice = await choose(idea);
    await visit(choice.id);
    const record = await adminDb.buildRecord.findFirstOrThrow({ where: { choiceId: choice.id } });
    const job = await adminDb.generationJob.findFirstOrThrow({
      where: { id: record.generationJobId! },
    });
    const boot = seen.boots[seen.boots.length - 1]!;
    const reportToken = boot.admissionEnv![GENERATION_ENV.reportToken]!;
    vi.spyOn(hostedAgentContainerService, 'advance').mockImplementation(async () => {
      const authed = await generationJobService.authenticateReport(
        job.id,
        f.workspaceId,
        reportToken,
      );
      await generationJobService.acceptReport(authed, {
        kind: 'result',
        outcome: 'succeeded',
        useCase: job.hostingUseCase,
        commitSha: 'c'.repeat(40),
        entities,
        screens,
        hasMultipleDestinations,
      } as never);
      return {
        outcome: 'settled',
        reason: 'job_completed',
        containerId: 'c1',
        exitCode: 0,
        billableSeconds: 1,
        costUsd: '0',
        usage: {},
        failureDetail: null,
      } as never;
    });
    containerMode.head = 'a'.repeat(40);
    await generationJobService.runGenerationJob('queue-run', seen.events[0]!.data as never, {
      steps: memoSteps(),
    });
    return { record, job };
  }

  it('turns the shell on for a multi-destination result, as the exact value "true"', async () => {
    const { record } = await succeed(OWN_USE, true);
    expect(await readAppShellEntry(record.repositoryId!)).toMatchObject({
      value: 'true',
      isSecret: false,
    });
  });

  it('leaves the production environment without the entry for a one-destination result', async () => {
    const { record } = await succeed(OWN_USE, false);
    expect(await readAppShellEntry(record.repositoryId!)).toBeNull();
    expect(
      await adminDb.environmentConfigEntry.count({ where: { name: 'APP_SHELL_ENABLED' } }),
    ).toBe(0);
    // No shell question was put to the person.
    expect(seen.events.map((e) => e.name)).not.toContain('onboarding.shell.question');
  });
});
