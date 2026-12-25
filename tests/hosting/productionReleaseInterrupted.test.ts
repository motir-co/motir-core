// MOTIR-13481 — a production release whose process stopped is settled to
// `failed` and the application releases again; one that is still running is never
// settled, however long it takes. Against real Postgres and the ports' fakes.
//
// A stopped process is a `releasing` row nobody renews: `stoppedRelease` opens
// one exactly as the release path does, and `pass` moves its lease back by the
// time the test lets go by — what the database's clock would have done.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeHostingControls } from '@motir/orchestrator';
import { db } from '@/lib/db';
import { ReleaseInProgressError, ReleaseLeaseLostError } from '@/lib/hosting/errors';
import type { HostingManifest } from '@/lib/hosting/manifest';
import { hostedReleaseSweep } from '@/lib/jobs/definitions/hostedReleaseSweep';
import { productionConfigRedeploy } from '@/lib/jobs/definitions/productionConfigRedeploy';
import { productionMergeRelease } from '@/lib/jobs/definitions/productionMergeRelease';
import { jobServices } from '@/lib/jobs/services';
import { resetDatabaseFakes } from '@/lib/orchestrator/database';
import { getHostingDeployPort, resetHostingFakes } from '@/lib/orchestrator/hosting';
import { hostedReleaseRepository } from '@/lib/repositories/hostedReleaseRepository';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import { hostedIdlePolicyService } from '@/lib/services/hostedIdlePolicyService';
import {
  RELEASE_INTERRUPTED_REASON,
  RELEASE_LEASE_MS,
  hostedReleaseLeaseService as leases,
} from '@/lib/services/hostedReleaseLeaseService';
import { hostedRepositoryAccessService } from '@/lib/services/hostedRepositoryAccessService';
import {
  productionReleaseService as service,
  type ProductionReleaseDeps,
} from '@/lib/services/productionReleaseService';
import { productionRollbackService } from '@/lib/services/productionRollbackService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { withSystemContext } from '@/lib/workspaces/context';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { JobTestEngine } from '../helpers/jobs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const SHA_D = 'd'.repeat(40);
const MANIFEST: HostingManifest = {
  schemaVersion: 1,
  targets: ['fly'],
  port: 3000,
  healthCheck: { path: '/api/health' },
  startCommand: 'node server.js',
  buildCommand: 'pnpm build',
  requires: { websockets: false, backgroundWork: false },
  database: { kind: 'postgres', migrateCommand: 'node migrate.js deploy' },
};

let fx: WorkItemFixture;

function hosting() {
  return getHostingDeployPort('fly') as ReturnType<typeof getHostingDeployPort> &
    FakeHostingControls;
}
const portCalls = (operation: string) =>
  hosting().calls.filter((call) => call.operation === operation).length;

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv('ENVIRONMENT_CONFIG_ENCRYPTION_KEY', 'cd'.repeat(32));
  resetHostingFakes();
  resetDatabaseFakes();
  vi.spyOn(hostedRepositoryAccessService, 'readManifestAt').mockResolvedValue(MANIFEST);
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  fx = await makeWorkItemFixture({ name: 'ACME', identifier: 'ACME' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function repo(role: 'web' | 'api' = 'web'): Promise<string> {
  const row = await projectRepoSetService.addRow(
    fx.projectId,
    { role, name: `repo-${role}` },
    fx.ctx,
  );
  await adminDb.projectRepo.update({
    where: { id: row.id },
    data: { seedSource: 'initialised', state: 'created', hostingTarget: 'fly' },
  });
  return row.id;
}

const deploy = (repositoryId: string, commitSha: string, deps?: ProductionReleaseDeps) =>
  service.deployProductionRelease(
    {
      projectRepositoryId: repositoryId,
      commitSha,
      artifactRef: `registry.fly.io/mh-${repositoryId}:${commitSha}`,
      cause: 'merge',
    },
    deps,
  );

const application = (projectRepositoryId: string) =>
  adminDb.hostedApplication.findUniqueOrThrow({ where: { projectRepositoryId } });
const releaseRow = (id: string) => adminDb.hostedRelease.findUniqueOrThrow({ where: { id } });

/** What a process that stopped after opening its release leaves behind. */
async function stoppedRelease(repositoryId: string, commitSha: string): Promise<string> {
  const app = await hostedApplicationService.ensureApplication(repositoryId);
  return withSystemContext(async (tx) => {
    const row = await hostedApplicationService.createRelease(
      { applicationId: app.id, commitSha, cause: 'merge' },
      tx,
    );
    await hostedApplicationService.transitionRelease(row.id, 'building', 'releasing', {}, tx);
    await leases.takeLease(row.id, tx);
    return row.id;
  });
}

/** Let `ms` go by for every lease. */
async function pass(ms: number): Promise<void> {
  await adminDb.$executeRaw`
    UPDATE "hosted_release"
       SET "lease_expires_at" = "lease_expires_at" - make_interval(secs => ${ms / 1000}::double precision)
     WHERE "state" = 'releasing'`;
}

/** A renewal that answers nothing until `end`, which the test calls once the
 *  release is over so that its transaction does not outlive it. */
function hangingRenewal() {
  let end!: () => void;
  const answer = new Promise<number>((resolve) => (end = () => resolve(0)));
  return { renew: () => answer, end };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sweep = async () =>
  (await new JobTestEngine({ function: hostedReleaseSweep }).execute()).result;
const INTERRUPTED = { state: 'failed', failureReason: RELEASE_INTERRUPTED_REASON };

describe('a release whose process stopped', () => {
  it('is settled by the next release, which goes live', async () => {
    const id = await repo();
    const serving = await deploy(id, SHA_A);
    const stuck = await stoppedRelease(id, SHA_B);
    await pass(RELEASE_LEASE_MS);

    const next = await deploy(id, SHA_C);

    expect(next.state).toBe('live');
    const settled = await releaseRow(stuck);
    expect(settled).toMatchObject(INTERRUPTED);
    expect(settled.endedAt).not.toBeNull();
    // The interrupted release never became a pointer.
    expect(await application(id)).toMatchObject({
      currentReleaseId: next.id,
      previousReleaseId: serving.id,
    });
  });

  it('is settled by the sweep with nobody releasing, the current release unchanged', async () => {
    const web = await repo();
    const api = await repo('api');
    const serving = await deploy(web, SHA_A);
    const stuckWeb = await stoppedRelease(web, SHA_B);
    const stuckApi = await stoppedRelease(api, SHA_B);
    await pass(RELEASE_LEASE_MS);
    const before = await application(web);

    expect(await sweep()).toEqual({ settled: 2, failed: 0 });

    expect(await releaseRow(stuckWeb)).toMatchObject(INTERRUPTED);
    expect(await releaseRow(stuckApi)).toMatchObject(INTERRUPTED);
    expect((await releaseRow(serving.id)).state).toBe('live');
    expect(await application(web)).toMatchObject({
      currentReleaseId: before.currentReleaseId,
      previousReleaseId: before.previousReleaseId,
    });
    expect(await sweep()).toEqual({ settled: 0, failed: 0 });
    expect((await deploy(web, SHA_C)).state).toBe('live');
  });

  it('does not refuse a rollback', async () => {
    const id = await repo();
    const first = await deploy(id, SHA_A);
    await deploy(id, SHA_B);
    const stuck = await stoppedRelease(id, SHA_C);
    await expect(
      productionRollbackService.rollbackProduction({ projectRepositoryId: id, actor: fx.ctx }),
    ).rejects.toBeInstanceOf(ReleaseInProgressError);
    await pass(RELEASE_LEASE_MS);

    const app = await productionRollbackService.rollbackProduction({
      projectRepositoryId: id,
      actor: fx.ctx,
    });

    expect(app.currentRelease?.id).toBe(first.id);
    expect(await releaseRow(stuck)).toMatchObject(INTERRUPTED);
  });

  it('does not refuse an idle-policy change', async () => {
    const id = await repo();
    await deploy(id, SHA_A);
    const stuck = await stoppedRelease(id, SHA_B);
    const change = () =>
      hostedIdlePolicyService.setIdlePolicy({
        projectRepositoryId: id,
        policy: { mode: 'always_on' },
        actor: fx.ctx,
      });
    await expect(change()).rejects.toBeInstanceOf(ReleaseInProgressError);
    await pass(RELEASE_LEASE_MS);

    expect((await change()).policy).toMatchObject({ mode: 'always_on' });
    expect(await releaseRow(stuck)).toMatchObject(INTERRUPTED);
  });

  it('is left to the next sweep when settling it fails, without holding up the others', async () => {
    const web = await repo();
    const api = await repo('api');
    const stuck = [await stoppedRelease(web, SHA_A), await stoppedRelease(api, SHA_A)];
    await pass(RELEASE_LEASE_MS);
    vi.spyOn(hostedApplicationService, 'transitionRelease').mockRejectedValueOnce(
      new Error('connection lost'),
    );

    expect(await sweep()).toEqual({ settled: 1, failed: 1 });
    expect(await sweep()).toEqual({ settled: 1, failed: 0 });
    for (const id of stuck) expect(await releaseRow(id)).toMatchObject(INTERRUPTED);
  });
});

describe('a job run again after its worker stopped mid-release', () => {
  /** Drive a job's handler, its sleeps letting the leases run down. */
  async function run(job: { handler: unknown }, data: Record<string, unknown>) {
    const slept: number[] = [];
    const ctx = {
      event: { name: 'test', data },
      attempt: 0,
      runId: 'run_test',
      step: {
        run: async <T>(_id: string, fn: () => T | Promise<T>): Promise<T> => fn(),
        sleep: async (_id: string, ms: number) => {
          slept.push(ms);
          await pass(ms);
        },
      },
    };
    const handler = job.handler as (c: typeof ctx, s: typeof jobServices) => Promise<unknown>;
    return { result: await handler(ctx, jobServices), slept };
  }

  // The worst case for both: the job comes back at once, as after a worker
  // deploy, so the whole lease is still to run.
  it('a merge release gets its turn', async () => {
    const id = await repo();
    const app = await hostedApplicationService.ensureApplication(id);
    await adminDb.hostedApplication.update({
      where: { id: app.id },
      data: { productionAppName: `mh-${id}`, productionEnabledAt: new Date() },
    });
    const own = await stoppedRelease(id, SHA_A);

    const { result, slept } = await run(productionMergeRelease, {
      workspaceId: fx.workspaceId,
      projectRepositoryId: id,
      headSha: SHA_A,
      conclusion: 'success',
      runId: '1',
      runAttempt: 1,
      idempotencyKey: `1:1:${id}`,
    });

    expect(result).toMatchObject({ outcome: 'released', state: 'live' });
    expect(slept).toHaveLength(1);
    expect(await releaseRow(own)).toMatchObject(INTERRUPTED);
  });

  it('a configuration redeploy gets its turn before it gives up', async () => {
    const id = await repo();
    await deploy(id, SHA_A);
    const own = await stoppedRelease(id, SHA_A);

    const { result } = await run(productionConfigRedeploy, {
      workspaceId: fx.workspaceId,
      projectRepositoryId: id,
      environment: 'production',
    });

    expect(result).toMatchObject({ outcome: 'redeployed' });
    expect(await releaseRow(own)).toMatchObject(INTERRUPTED);
  });
});

describe('a release that is still running', () => {
  it.each(['runReleaseCommand', 'deploy'] as const)(
    'is never settled while its %s outlasts the lease many times over',
    async (operation) => {
      const id = await repo();
      const serving = await deploy(id, SHA_A);
      const port = hosting();
      const real = port[operation].bind(port) as (input: never) => Promise<never>;
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => (finish = resolve));
      let started!: () => void;
      const running = new Promise<void>((resolve) => (started = resolve));
      vi.spyOn(port, operation).mockImplementationOnce((async (input: never) => {
        started();
        await finished;
        return real(input);
      }) as never);

      const slow = deploy(id, SHA_B, { lease: { leaseMs: 1_000, renewMs: 50, deadlineMs: 500 } });
      await running;
      for (let i = 0; i < 4; i++) {
        await wait(750);
        expect(await sweep()).toEqual({ settled: 0, failed: 0 });
        await expect(deploy(id, SHA_C)).rejects.toBeInstanceOf(ReleaseInProgressError);
      }
      expect((await application(id)).currentReleaseId).toBe(serving.id);
      finish();

      const done = await slow;
      expect(done).toMatchObject({ state: 'live', commitSha: SHA_B });
      expect((await application(id)).currentReleaseId).toBe(done.id);
    },
  );

  it('survives a renewal that fails, and beats one at a time', async () => {
    const id = await repo();
    const release = await stoppedRelease(id, SHA_A);
    const renew = vi
      .spyOn(hostedReleaseRepository, 'renewLease')
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockRejectedValueOnce('not an error');
    const held = leases.holdRelease(
      { id: release, workspaceId: fx.workspaceId },
      { leaseMs: 60_000, renewMs: 20, deadlineMs: 5_000 },
    );
    const before = (await releaseRow(release)).leaseExpiresAt!;
    await vi.waitFor(() => expect(renew.mock.calls.length).toBeGreaterThan(3));

    // A renewal still on the wire is waited for, not joined by a second.
    let release1!: () => void;
    renew.mockImplementationOnce(() => new Promise((r) => (release1 = () => r(1))));
    await vi.waitFor(() => expect(release1).toBeDefined());
    const calls = renew.mock.calls.length;
    await wait(100);
    expect(renew.mock.calls.length).toBe(calls);
    const stopping = held.stop();
    release1();
    await stopping;

    expect(renew.mock.calls.length).toBe(calls);
    expect((await releaseRow(release)).leaseExpiresAt).not.toEqual(before);
    expect(console.warn).toHaveBeenCalledWith('[hostedReleaseLease] renewing a release failed', {
      releaseId: release,
      error: 'UNKNOWN',
    });
  });

  // A connection that dropped without a reset: the renewal never answers.
  it('is still held when one renewal never answers', async () => {
    const id = await repo();
    const port = hosting();
    const real = port.runReleaseCommand.bind(port);
    const renew = vi.spyOn(hostedReleaseRepository, 'renewLease');
    const hung = hangingRenewal();
    vi.spyOn(port, 'runReleaseCommand').mockImplementationOnce(async (input) => {
      renew.mockImplementationOnce(hung.renew);
      for (let i = 0; i < 4; i++) {
        await wait(750);
        expect(await sweep()).toEqual({ settled: 0, failed: 0 });
      }
      return real(input);
    });

    const release = await deploy(id, SHA_A, {
      lease: { leaseMs: 1_500, renewMs: 300, deadlineMs: 250 },
    });
    hung.end();

    expect(release.state).toBe('live');
    expect(console.warn).toHaveBeenCalledWith('[hostedReleaseLease] renewing a release failed', {
      releaseId: release.id,
      error: 'LeaseRenewalTimeoutError',
    });
  });

  it('is not held up by a renewal that never answers when it stops or asks', async () => {
    const id = await repo();
    const release = await stoppedRelease(id, SHA_A);
    const hung = hangingRenewal();
    const renew = vi.spyOn(hostedReleaseRepository, 'renewLease').mockImplementation(hung.renew);
    const held = leases.holdRelease(
      { id: release, workspaceId: fx.workspaceId },
      { leaseMs: 60_000, renewMs: 20, deadlineMs: 200 },
    );
    await vi.waitFor(() => expect(renew).toHaveBeenCalled());
    await expect(held.assertHeld()).rejects.toMatchObject({ name: 'LeaseRenewalTimeoutError' });
    await held.stop();
    hung.end();
  });

  // The server ends what a dropped client left open, so its row lock goes too.
  it('is not left locked by a renewal whose client went away', async () => {
    const id = await repo();
    const release = await stoppedRelease(id, SHA_A);
    const abandoned = withSystemContext(async (tx) => {
      await hostedReleaseRepository.boundLeaseRenewal({ statementMs: 5_000, idleMs: 200 }, tx);
      await hostedReleaseRepository.renewLease(release, 60_000, tx);
      await wait(1_500);
    });
    const ended = expect(abandoned).rejects.toThrow();
    await wait(100);
    const started = Date.now();
    await hostedApplicationService.transitionRelease(release, 'releasing', 'failed');
    expect(Date.now() - started).toBeLessThan(1_200);
    await ended;
  });

  it.each([
    ['the migration', MANIFEST],
    ['the deploy', { ...MANIFEST, database: { kind: 'none' as const } }],
  ])('that lost its hold stops before %s', async (_label, manifest) => {
    const id = await repo();
    const serving = await deploy(id, SHA_A);
    const migrations = portCalls('runReleaseCommand');

    const cutOff = deploy(id, SHA_B, {
      // It opens the release, then renews nothing until long after the lease.
      lease: { leaseMs: 50, renewMs: 60_000, deadlineMs: 5_000 },
      readManifest: async () => {
        await wait(150);
        expect(await sweep()).toEqual({ settled: 1, failed: 0 });
        return manifest;
      },
    });

    await expect(cutOff).rejects.toBeInstanceOf(ReleaseLeaseLostError);
    expect(portCalls('runReleaseCommand')).toBe(migrations);
    expect(portCalls('deploy')).toBe(1);
    expect(await adminDb.hostedRelease.findFirst({ where: { commitSha: SHA_B } })).toMatchObject(
      INTERRUPTED,
    );
    expect((await application(id)).currentReleaseId).toBe(serving.id);
  });

  it('that lost its hold during a deploy that then fails answers the real failure', async () => {
    const id = await repo();
    const port = hosting();
    vi.spyOn(port, 'deploy').mockImplementationOnce(async () => {
      await pass(RELEASE_LEASE_MS);
      expect(await sweep()).toEqual({ settled: 1, failed: 0 });
      throw Object.assign(new Error('refused'), { code: 'BAD_IMAGE' });
    });

    const release = await deploy(id, SHA_A);

    expect(release).toMatchObject({ state: 'failed', failureReason: 'deploy: BAD_IMAGE' });
    expect(await releaseRow(release.id)).toMatchObject(INTERRUPTED);
  });

  // A process on the version before leases opens a row that holds none.
  it('and holds no lease is left alone for an hour, then settled', async () => {
    const id = await repo();
    const release = await stoppedRelease(id, SHA_A);
    const age = (minutes: number) =>
      adminDb.hostedRelease.update({
        where: { id: release },
        data: { leaseExpiresAt: null, createdAt: new Date(Date.now() - minutes * 60_000) },
      });

    await age(59);
    expect(await sweep()).toEqual({ settled: 0, failed: 0 });
    await expect(deploy(id, SHA_B)).rejects.toBeInstanceOf(ReleaseInProgressError);

    await age(61);
    expect((await deploy(id, SHA_B)).state).toBe('live');
    expect(await releaseRow(release)).toMatchObject(INTERRUPTED);
  });
});

describe('an unexpected error after the release opened', () => {
  it('leaves it failed with the error’s code, the current release unchanged', async () => {
    const id = await repo();
    const serving = await deploy(id, SHA_A);
    vi.spyOn(hostedApplicationService, 'swapCurrentRelease').mockRejectedValueOnce(
      Object.assign(new Error('postgresql://app:hunter2@db/app'), { code: 'P1001' }),
    );

    await expect(deploy(id, SHA_B)).rejects.toMatchObject({ code: 'P1001' });

    const failed = await adminDb.hostedRelease.findFirstOrThrow({ where: { commitSha: SHA_B } });
    expect(failed).toMatchObject({ state: 'failed', failureReason: 'finish: P1001' });
    expect((await application(id)).currentReleaseId).toBe(serving.id);
    expect((await releaseRow(serving.id)).state).toBe('live');
    expect((await deploy(id, SHA_C)).state).toBe('live');
  });

  it.each([new Error('still down'), 'still down'])(
    'reports the first error when settling fails too, and the lease settles it',
    async (settleError) => {
      const id = await repo();
      vi.spyOn(hostedApplicationService, 'swapCurrentRelease').mockRejectedValueOnce(
        new Error('connection lost'),
      );
      const real = hostedApplicationService.transitionRelease;
      vi.spyOn(hostedApplicationService, 'transitionRelease').mockImplementation(
        async (...args) => {
          if (args[2] === 'failed') throw settleError;
          return real(...args);
        },
      );

      await expect(deploy(id, SHA_A)).rejects.toThrow('connection lost');
      vi.mocked(hostedApplicationService.transitionRelease).mockRestore();
      const row = await adminDb.hostedRelease.findFirstOrThrow({ where: { commitSha: SHA_A } });
      expect(row.state).toBe('releasing');

      await pass(RELEASE_LEASE_MS);
      expect((await deploy(id, SHA_D)).state).toBe('live');
      expect(await releaseRow(row.id)).toMatchObject(INTERRUPTED);
    },
  );
});
