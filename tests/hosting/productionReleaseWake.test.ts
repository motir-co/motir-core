// MOTIR-12661 (story MOTIR-12567) — a production release raises the app's model
// edge, gateway-app and the gateway, just before the port's deploy, and does
// NOT wait on it: against real Postgres and the deploy port's fake, with the
// hold (`wakeAndHold`) faked at its module boundary. The raise comes after the
// migration and before the deploy; a raise that never answers, throws or rejects
// changes nothing about the release; a refused release, an unreadable manifest
// and a failed migration wake nothing.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeHostingControls } from '@motir/orchestrator';
import { db } from '@/lib/db';
import { ReleaseInProgressError } from '@/lib/hosting/errors';
import type { HostingManifest } from '@/lib/hosting/manifest';
import { resetDatabaseFakes } from '@/lib/orchestrator/database';
import { getHostingDeployPort, resetHostingFakes } from '@/lib/orchestrator/hosting';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import {
  HOSTED_APP_DEPLOY_WAKE_TRIGGER,
  productionReleaseService,
  type ProductionReleaseDeps,
} from '@/lib/services/productionReleaseService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { ServiceStartingError } from '@/lib/serviceWake/errors';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

const hold = vi.hoisted(() => ({
  impl: (_trigger: string, _services: readonly string[]): Promise<void> => Promise.resolve(),
}));
vi.mock('@/lib/services/serviceWakeHoldService', () => ({
  wakeAndHold: vi.fn((trigger: string, services: readonly string[]) =>
    hold.impl(trigger, services),
  ),
}));
const { wakeAndHold } = await import('@/lib/services/serviceWakeHoldService');
const holdMock = vi.mocked(wakeAndHold);

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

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
const WITH_DATABASE: HostingManifest = {
  ...MANIFEST,
  database: { kind: 'postgres', migrateCommand: 'node migrate.js deploy' },
};
const DEPS: ProductionReleaseDeps = { readManifest: async () => MANIFEST };

let order: string[];
let warnings: unknown[][];
let unhandled: unknown[];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

function hosting() {
  return getHostingDeployPort('fly') as ReturnType<typeof getHostingDeployPort> &
    FakeHostingControls;
}

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  // The production database's credentials are stored encrypted.
  vi.stubEnv('ENVIRONMENT_CONFIG_ENCRYPTION_KEY', 'ef'.repeat(32));
  resetHostingFakes();
  resetDatabaseFakes();
  order = [];
  warnings = [];
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
  holdMock.mockClear();
  hold.impl = () => {
    order.push('wake');
    return Promise.resolve();
  };
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args);
  });
  const port = hosting();
  for (const op of ['runReleaseCommand', 'deploy'] as const) {
    const inner = port[op].bind(port) as (...a: never[]) => Promise<unknown>;
    vi.spyOn(port, op).mockImplementation((async (...args: never[]) => {
      order.push(op);
      return inner(...args);
    }) as never);
  }
});

afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function repo(): Promise<{ fx: WorkItemFixture; id: string }> {
  const fx = await makeWorkItemFixture({ name: 'ACME', identifier: 'ACME' });
  const row = await projectRepoSetService.addRow(
    fx.projectId,
    { role: 'web', name: 'repo-web' },
    fx.ctx,
  );
  await adminDb.projectRepo.update({
    where: { id: row.id },
    data: { seedSource: 'initialised', state: 'created', hostingTarget: 'fly' },
  });
  return { fx, id: row.id };
}

const release = (repositoryId: string, commitSha = SHA_A) => ({
  projectRepositoryId: repositoryId,
  commitSha,
  artifactRef: `registry.fly.io/mh-${repositoryId}:${commitSha}`,
  cause: 'merge' as const,
});

/** Let a background rejection reach its catch (or the unhandled-rejection hook). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

async function expectLive(repositoryId: string, releaseId: string) {
  const app = await hostedApplicationService.getApplicationForRepositorySystem(repositoryId);
  expect(app?.currentRelease?.id).toBe(releaseId);
  expect(app?.currentRelease?.state).toBe('live');
}

describe('the release raises gateway-app and the gateway before the deploy', () => {
  it('once, after the migration and before the deploy, and the release goes live', async () => {
    const { id } = await repo();
    const live = await productionReleaseService.deployProductionRelease(release(id), {
      readManifest: async () => WITH_DATABASE,
    });
    expect(live.state).toBe('live');
    expect(holdMock).toHaveBeenCalledTimes(1);
    expect(holdMock).toHaveBeenCalledWith(HOSTED_APP_DEPLOY_WAKE_TRIGGER, [
      'gateway-app',
      'gateway',
    ]);
    expect(HOSTED_APP_DEPLOY_WAKE_TRIGGER).toBe('hosted-app-deploy');
    expect(order).toEqual(['runReleaseCommand', 'wake', 'deploy']);
    await expectLive(id, live.id);
  });

  it('does not wait: a wake that never answers still reaches the deploy, and the release goes live', async () => {
    hold.impl = () => {
      order.push('wake');
      return new Promise<void>(() => {});
    };
    const { id } = await repo();
    const live = await productionReleaseService.deployProductionRelease(release(id), DEPS);
    expect(live.state).toBe('live');
    expect(order).toEqual(['wake', 'deploy']);
    await expectLive(id, live.id);
  });

  it('a wake that rejects logs one warning, leaves no unhandled rejection, and the release goes live', async () => {
    hold.impl = () => Promise.reject(new Error('AccessDeniedException'));
    const { id } = await repo();
    const live = await productionReleaseService.deployProductionRelease(release(id), DEPS);
    await settle();
    expect(live.state).toBe('live');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]![0]).toBe(
      '[productionReleaseService] the gateway-app wake failed; the release goes on',
    );
    expect(warnings[0]![1]).toMatchObject({ releaseId: live.id, detail: 'AccessDeniedException' });
    expect(unhandled).toEqual([]);
  });

  it('a wake that throws synchronously logs one warning, and the release goes live', async () => {
    hold.impl = () => {
      throw 'not an Error';
    };
    const { id } = await repo();
    const live = await productionReleaseService.deployProductionRelease(release(id), DEPS);
    expect(live.state).toBe('live');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]![1]).toMatchObject({ detail: 'not an Error' });
    const row = await adminDb.hostedRelease.findUniqueOrThrow({ where: { id: live.id } });
    expect(row.state).toBe('live');
  });

  it("the hold's own starting error is swallowed with no second line", async () => {
    hold.impl = () =>
      Promise.reject(new ServiceStartingError('gateway', 'hosted-app-deploy', 90_000));
    const { id } = await repo();
    const live = await productionReleaseService.deployProductionRelease(release(id), DEPS);
    await settle();
    expect(live.state).toBe('live');
    expect(warnings).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});

describe('a release that does not reach its deploy wakes nothing', () => {
  it('a release refused because one is in flight', async () => {
    const { fx, id } = await repo();
    const app = await hostedApplicationService.ensureApplication(id);
    await adminDb.hostedRelease.create({
      data: {
        workspaceId: fx.workspaceId,
        applicationId: app.id,
        commitSha: SHA_B,
        cause: 'merge',
        state: 'building',
      },
    });
    await expect(
      productionReleaseService.deployProductionRelease(release(id), DEPS),
    ).rejects.toBeInstanceOf(ReleaseInProgressError);
    expect(holdMock).not.toHaveBeenCalled();
  });

  it('a manifest that cannot be read: the release fails at its manifest step', async () => {
    const { id } = await repo();
    const failed = await productionReleaseService.deployProductionRelease(release(id), {
      readManifest: async () => {
        throw new Error('no manifest at this commit');
      },
    });
    expect(failed).toMatchObject({ state: 'failed' });
    expect(failed.failureReason).toMatch(/^manifest:/);
    expect(holdMock).not.toHaveBeenCalled();
  });

  it('a migration that fails', async () => {
    const { id } = await repo();
    hosting().setReleaseCommandResult({ exitCode: 1, timedOut: false });
    const failed = await productionReleaseService.deployProductionRelease(release(id), {
      readManifest: async () => WITH_DATABASE,
    });
    expect(failed).toMatchObject({ state: 'failed', failureReason: 'migrate: exit 1' });
    expect(holdMock).not.toHaveBeenCalled();
    expect(order).toEqual(['runReleaseCommand']);
  });
});
