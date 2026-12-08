import { generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeOrchestrator } from '@motir/orchestrator';
import { db } from '@/lib/db';
import { _resetRunGitBotAuthors } from '@/lib/github/runGitCredential';
import type { HostingManifest } from '@/lib/hosting/manifest';
import { hostedRunDispatchId } from '@/lib/hostedRuns/ids';
import type { HostedRunAdmitData } from '@/lib/jobs/types';
import { resetShardFakes } from '@/lib/orchestrator';
import { resetDatabaseFakes } from '@/lib/orchestrator/database';
import { resetHostingFakes } from '@/lib/orchestrator/hosting';
import { SEED_SOURCE_PLATFORM_STARTER } from '@/lib/projectRepos/vocabulary';
import { fleetCeilingService } from '@/lib/services/fleetCeilingService';
import { fleetShardOrchestratorService } from '@/lib/services/fleetShardOrchestratorService';
import { HOSTED_RUN_BOOT_WAKE_TRIGGER, hostedRunService } from '@/lib/services/hostedRunService';
import {
  HOSTED_APP_DEPLOY_WAKE_TRIGGER,
  productionReleaseService,
} from '@/lib/services/productionReleaseService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { WAKE_SERVICE_NAMES, WAKE_SERVICES_ENV } from '@/lib/services/serviceWakeService';
import { tenantAppKeyService } from '@/lib/services/tenantAppKeyService';
import { workItemsService } from '@/lib/services/workItemsService';
import { makeWorkItemFixture, type WorkItemFixture } from '../../fixtures/workItemFixtures';
import { adminDb } from '../../helpers/adminDb';
import { grantPaidAiPlan } from '../../helpers/paidAiPlan';
import { truncateAuthTables, truncateJobRuns } from '../../helpers/db';
import {
  asleep,
  clearRecords,
  commandsFor,
  drive,
  driveUntil,
  ecsNameOf,
  forgetWakeMemory,
  GATE_ORIGINS,
  installWakeWorld,
  logsOf,
  raisesOf,
  useVirtualTime,
  world,
} from './_wakeWorld';

// ═══════════════════════════════════════════════════════════════════════════════
// THE WAKE STORY GATE — the hosted run boot and the hosted app (MOTIR-12668)
// ═══════════════════════════════════════════════════════════════════════════════
//
// A hosted run's admission (`hostedRunService.start`'s first pass) and a hosted
// app's production release and key mint, over the REAL wake service and hold.
// Setup follows `tests/hostedRuns/hostedRunWake.test.ts` and
// `tests/hosting/productionReleaseWake.test.ts` — real services over real
// Postgres, the fleet and the hosting port on their fakes, motir-ai, the gateway
// and GitHub at `fetch` — with the hold left real and `./_wakeWorld.ts` holding
// the gateway's services asleep.
//
// ⚠️ These callers open long transactions (the fleet admission lock, a release's
// state moves), so the clock is driven with a 5 ms real pause per 50 ms virtual
// step: no transaction lives long enough in virtual time to meet its timeout.

const SLOW = { realPauseMs: 5 } as const;
const MODEL = 'claude-opus-5-5';
const AI = 'https://ai.hosted.gate.test';
const GATEWAY = GATE_ORIGINS.gateway;
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const RUN_KEY = 'sk-run-key-secret-gate';
const APP_KEY = 'sk-app-key-secret-gate';

const keyMints = () =>
  world.requests.filter((r) => r.url === `${GATEWAY}/api/motir/run-keys` && r.method === 'POST');
const appKeyMints = () =>
  world.requests.filter((r) => r.url === `${GATEWAY}/api/motir/app-keys` && r.method === 'POST');

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** motir-ai, the gateway's key mints and GitHub's installation read, as the boot calls them. */
function stubHostedWorld(): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    if (url === `${AI}/v1/agent-models`) {
      return json(200, { models: [{ id: MODEL, provider: 'anthropic' }], default: MODEL });
    }
    if (url === `${AI}/v1/credits/agent-run-check`) {
      return json(200, {
        coreOrganizationId: body?.coreOrganizationId,
        balanceCredits: 250,
        hasCredits: true,
        mayRun: true,
      });
    }
    if (url === `${GATEWAY}/api/motir/run-keys` && method === 'POST') {
      return json(201, {
        key: RUN_KEY,
        runRef: body?.runRef,
        coreOrganizationId: body?.coreOrganizationId,
        expiresAt: body?.expiresAt,
        lane: 'agent',
      });
    }
    if (url.startsWith(`${GATEWAY}/api/motir/run-keys/`) && method === 'DELETE') {
      return json(200, { runRef: url.split('/').pop(), revoked: 1 });
    }
    if (url === `${GATEWAY}/api/motir/app-keys` && method === 'POST') {
      return json(201, {
        key: APP_KEY,
        keyId: 9,
        projectRef: body?.projectRef,
        coreOrganizationId: body?.coreOrganizationId,
        expiresAt: body?.expiresAt,
        lane: 'app',
      });
    }
    const inst = /\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url);
    if (inst && method === 'GET') {
      const owner = (inst[1] ?? '').split('/')[0];
      return json(200, {
        id: 42,
        account: { login: owner },
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
        suspended_at: null,
        html_url: `https://github.com/organizations/${owner}/settings/installations/42`,
      });
    }
    throw new TypeError(`fetch failed: the gate does not answer ${method} ${url}`);
  });
}

let fx: WorkItemFixture;
let repoSeq = 0;

/** A project repository with a realized GitHub repository behind it. */
async function seedRunRepo(): Promise<void> {
  repoSeq += 1;
  const organizationId = fx.workspace.organizationId;
  const inst = await adminDb.githubInstallation.create({
    data: {
      installationId: `inst-${fx.workspaceId}`,
      workspaceId: fx.workspaceId,
      organizationId,
      accountLogin: 'motir-projects',
      accountType: 'Organization',
      provider: 'github',
    },
  });
  const mirror = await adminDb.githubRepo.create({
    data: {
      installationId: inst.id,
      workspaceId: fx.workspaceId,
      organizationId,
      repoId: String(900_000 + repoSeq),
      owner: 'motir-projects',
      name: 'site',
      defaultBranch: 'main',
      archived: false,
      provider: 'github',
    },
  });
  await adminDb.projectRepo.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      role: 'web',
      name: 'site',
      seedSource: SEED_SOURCE_PLATFORM_STARTER,
      state: 'created',
      position: `a${String(repoSeq).padStart(3, '0')}`,
      githubRepoId: mirror.id,
    },
  });
}

let seq = 0;
const startRun = (key: string) =>
  hostedRunService.start(
    { workItemKey: key, model: MODEL, idempotencyKey: `gate-${++seq}` },
    fx.ctx,
  );
const newCard = (title: string) =>
  workItemsService.createWorkItem({ projectId: fx.projectId, kind: 'task', title }, fx.ctx);

grantPaidAiPlan('standard');

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
  await adminDb.fleetInFlightSlot.deleteMany({});
  await adminDb.fleetShard.deleteMany({});
  fakeOrchestrator.reset();
  resetShardFakes();
  fleetShardOrchestratorService.resetCache();
  _resetRunGitBotAuthors();
  resetHostingFakes();
  resetDatabaseFakes();
  fx = await makeWorkItemFixture();
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv('MOTIR_AI_URL', `${AI}/`);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
  vi.stubEnv('MOTIR_GATEWAY_URL', GATEWAY);
  vi.stubEnv('MOTIR_GATEWAY_RUN_URL', GATE_ORIGINS['gateway-run']);
  vi.stubEnv('MOTIR_RUN_KEY_MINT_SECRET', 'mint-secret');
  vi.stubEnv('MOTIR_APP_KEY_MINT_SECRET', 'app-key-mint-secret-value-of-enough-length');
  vi.stubEnv('MOTIR_BASE_URL', 'https://app.test/');
  vi.stubEnv('GITHUB_STUDIO_APP_ID', '111');
  vi.stubEnv('GITHUB_STUDIO_APP_PRIVATE_KEY', PEM);
  vi.stubEnv('GITHUB_APP_ID', '222');
  vi.stubEnv('GITHUB_APP_PRIVATE_KEY', PEM);
  vi.stubEnv('ENVIRONMENT_CONFIG_ENCRYPTION_KEY', 'ef'.repeat(32));
  stubHostedWorld();
  installWakeWorld({ conversation: AI, ...GATE_ORIGINS });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await adminDb.fleetInFlightSlot.deleteMany({});
  await adminDb.fleetShard.deleteMany({});
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a hosted run’s boot while the gateway sleeps', () => {
  it('raises the gateway and gateway-run once each, and the run key is minted once, only after both answered', async () => {
    await seedRunRepo();
    const card = await newCard('a card');
    asleep('gateway', { answersAfterMs: 3_000 });
    asleep('gateway-run', { answersAfterMs: 4_000 });
    useVirtualTime();

    const started = await drive(startRun(card.identifier), SLOW);

    expect(
      await adminDb.dispatchRun.findUniqueOrThrow({ where: { id: started.dispatchRunId } }),
    ).toMatchObject({ status: 'running' });
    expect(raisesOf('gateway')).toHaveLength(1);
    expect(raisesOf('gateway-run')).toHaveLength(1);
    expect(keyMints()).toHaveLength(1);
    expect(keyMints()[0]!.awake.has('gateway')).toBe(true);
    expect(keyMints()[0]!.awake.has('gateway-run')).toBe(true);
    expect(fakeOrchestrator.provisioned).toHaveLength(1);
    for (const [service, after] of [
      ['gateway', 3_000],
      ['gateway-run', 4_000],
    ] as const) {
      // The boot hold's own line. A motir-ai call's hold may have raised the
      // gateway first, as conversation's companion, and logged that raise; the
      // boot's wait then starts part-way through the start (or after it), so
      // it is bounded by the start time rather than equal to it.
      const boot = logsOf(service).filter((l) => l.trigger === HOSTED_RUN_BOOT_WAKE_TRIGGER);
      expect(boot).toMatchObject([{ outcome: 'answered' }]);
      const raisedElsewhere = logsOf(service).some(
        (l) => l.trigger !== HOSTED_RUN_BOOT_WAKE_TRIGGER && l.outcome === 'raised',
      );
      if (raisedElsewhere) expect(boot[0]!.waitedMs!).toBeLessThanOrEqual(after + 1_000);
      else expect(Math.abs(boot[0]!.waitedMs! - after)).toBeLessThanOrEqual(1_000);
      expect(
        logsOf(service).every(
          (l) => l.trigger === HOSTED_RUN_BOOT_WAKE_TRIGGER || l.outcome === 'raised',
        ),
      ).toBe(true);
    }
    expect(world.rawLines.some((l) => l.includes(RUN_KEY))).toBe(false);
  });

  it('a run cancelled before its pass sends no ECS command and mints nothing', async () => {
    await seedRunRepo();
    const a = await newCard('the first card');
    const b = await newCard('the second card');
    // The Standard plan runs one at once: the first boots, the second is held.
    const first = await startRun(a.identifier);
    const held = await startRun(b.identifier);
    expect(fakeOrchestrator.provisioned).toHaveLength(1);
    await hostedRunService.cancel(held.dispatchRunId, fx.ctx);
    await fleetCeilingService.release(
      'hosted_agent',
      hostedRunDispatchId(first.dispatchRunId),
      first.dispatchRunId,
    );
    const event = (await adminDb.jobEvent.findMany({ where: { name: 'hosted-run/admit' } })).find(
      (e) => (e.data as unknown as HostedRunAdmitData).dispatchRunId === held.dispatchRunId,
    );
    asleep('gateway', { answersAfterMs: 3_000 });
    asleep('gateway-run', { answersAfterMs: 3_000 });
    clearRecords();

    expect(await hostedRunService.admit(event!.data as unknown as HostedRunAdmitData)).toEqual({
      kind: 'closed',
    });
    expect(world.commands).toEqual([]);
    expect(keyMints()).toEqual([]);
  });
});

// ── the hosted app ──────────────────────────────────────────────────────────

const MANIFEST: HostingManifest = {
  schemaVersion: 1,
  targets: ['fly', 'serverless'],
  port: 3000,
  healthCheck: { path: '/api/health' },
  startCommand: 'node server.js',
  buildCommand: 'pnpm build',
  requires: { websockets: false, backgroundWork: false },
  database: { kind: 'none' },
};

async function appRepo(): Promise<string> {
  const row = await projectRepoSetService.addRow(
    fx.projectId,
    { role: 'web', name: 'repo-web' },
    fx.ctx,
  );
  await adminDb.projectRepo.update({
    where: { id: row.id },
    data: { seedSource: 'initialised', state: 'created', hostingTarget: 'fly' },
  });
  return row.id;
}

const releaseOf = (projectRepositoryId: string) => ({
  projectRepositoryId,
  commitSha: 'a'.repeat(40),
  artifactRef: `registry.fly.io/mh-${projectRepositoryId}:${'a'.repeat(40)}`,
  cause: 'merge' as const,
});

describe('a hosted app’s release and key mint while the gateway sleeps', () => {
  it('the release raises gateway-app and the gateway and goes live; the app key is minted once, only after the gateway answered', async () => {
    const repositoryId = await appRepo();
    asleep('gateway-app', { answersAfterMs: 2_000 });
    asleep('gateway', { answersAfterMs: 3_000 });
    useVirtualTime();

    const live = await drive(
      productionReleaseService.deployProductionRelease(releaseOf(repositoryId), {
        readManifest: async () => MANIFEST,
      }),
      SLOW,
    );
    expect(live.state).toBe('live');
    // The raise is not awaited by the release; its hold settles in the background.
    await driveUntil(() => logsOf('gateway').length > 0, SLOW);
    expect(raisesOf('gateway-app')).toHaveLength(1);
    expect(raisesOf('gateway')).toHaveLength(1);
    expect(logsOf('gateway-app')).toMatchObject([
      { trigger: HOSTED_APP_DEPLOY_WAKE_TRIGGER, outcome: 'raised' },
    ]);
    expect(logsOf('gateway')).toMatchObject([
      { trigger: HOSTED_APP_DEPLOY_WAKE_TRIGGER, outcome: 'answered' },
    ]);

    // A fresh process meets the gateway asleep again: the mint waits for it.
    asleep('gateway', { answersAfterMs: 3_000 });
    forgetWakeMemory();
    clearRecords();
    const minted = await drive(
      tenantAppKeyService.mintAppKey({
        projectId: fx.projectId,
        payingOrganizationId: fx.workspace.organizationId,
        expiresAt: new Date(Date.now() + 86_400_000),
        quota: 1_000,
        models: [MODEL],
      }),
    );
    expect(minted.key).toBe(APP_KEY);
    expect(raisesOf('gateway')).toHaveLength(1);
    expect(appKeyMints()).toHaveLength(1);
    expect(appKeyMints()[0]!.awake.has('gateway')).toBe(true);
    expect(world.rawLines.some((l) => l.includes(APP_KEY))).toBe(false);
  });

  it('an install whose map omits gateway-app sends it no command, still raises the gateway, and the release goes live as before', async () => {
    vi.stubEnv(
      WAKE_SERVICES_ENV,
      JSON.stringify(
        Object.fromEntries(
          WAKE_SERVICE_NAMES.filter((s) => s !== 'gateway-app').map((s) => [s, ecsNameOf(s)]),
        ),
      ),
    );
    const repositoryId = await appRepo();
    asleep('gateway-app');
    asleep('gateway', { answersAfterMs: 1_000 });
    useVirtualTime();

    const live = await drive(
      productionReleaseService.deployProductionRelease(releaseOf(repositoryId), {
        readManifest: async () => MANIFEST,
      }),
      SLOW,
    );
    expect(live.state).toBe('live');
    await driveUntil(() => logsOf('gateway').length > 0, SLOW);
    expect(commandsFor('gateway-app')).toEqual([]);
    expect(raisesOf('gateway')).toHaveLength(1);
  });
});
