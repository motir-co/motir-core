// MOTIR-13487 — a deploy carried online, against real Postgres with the hosting,
// database and release-command fakes and an injected image build: the release and its
// address recorded, every failure's code, one release for two runs, and the live
// release adopted when an earlier run was not recorded.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeHostingControls } from '@motir/orchestrator';
import {
  directBuildArtifactRef,
  defaultBuildAndPushImage,
} from '@/lib/hosting/directBuildArtifact';
import { buildAndPushImage } from '@/lib/hosting/directBuildImageBuilder';
import { db } from '@/lib/db';
import { DirectBuildImageFailedError, DirectBuildImageNoRoomError } from '@/lib/hosting/errors';
import type { HostingManifest } from '@/lib/hosting/manifest';
import { resetDatabaseFakes } from '@/lib/orchestrator/database';
import { getHostingDeployPort, resetHostingFakes } from '@/lib/orchestrator/hosting';
import {
  resetServerlessReleaseCommandFake,
  serverlessReleaseCommandFake,
} from '@/lib/orchestrator/releaseCommand';
import { directBuildDeployService } from '@/lib/services/directBuildDeployService';
import {
  directBuildReleaseService as service,
  type DirectBuildReleaseDeps,
} from '@/lib/services/directBuildReleaseService';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import { workspaceNameClaimService } from '@/lib/services/workspaceNameClaimService';
import { makeBuiltApp, type BuiltApp } from '../buildDirectly/directDeployFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

const SHA = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const MANIFEST: HostingManifest = {
  schemaVersion: 1,
  targets: ['serverless'],
  port: 3000,
  healthCheck: { path: '/api/health' },
  startCommand: 'node server.js',
  buildCommand: 'pnpm build',
  requires: { websockets: false, backgroundWork: false },
  database: { kind: 'postgres', migrateCommand: 'node migrate.js deploy' },
};

let app: BuiltApp;
let errors: ReturnType<typeof vi.spyOn>;

const hosting = () =>
  getHostingDeployPort('serverless') as ReturnType<typeof getHostingDeployPort> &
    FakeHostingControls;

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv('ENVIRONMENT_CONFIG_ENCRYPTION_KEY', 'cd'.repeat(32));
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', 'motir.site');
  resetHostingFakes();
  resetDatabaseFakes();
  resetServerlessReleaseCommandFake();
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  app = await makeBuiltApp('ACME');
  await adminDb.projectRepo.update({
    where: { id: app.repository.id },
    data: {
      seedSource: 'initialised',
      state: 'created',
      hostingTarget: 'serverless',
      hostingSize: 'small',
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** The fake build, counted; the manifest is the starter's. */
function deps(build = defaultBuildAndPushImage()) {
  return {
    buildAndPushImage: vi.fn(build),
    readManifest: async () => MANIFEST,
  } satisfies DirectBuildReleaseDeps;
}

const request = (sha = SHA) =>
  directBuildDeployService.requestDeploy(app.repository, sha, app.ownerId);
const at = (deployId: string) => ({ workspaceId: app.workspaceId, deployId });
const releases = () => adminDb.hostedRelease.findMany({ orderBy: { createdAt: 'asc' } });
const application = () =>
  adminDb.hostedApplication.findUniqueOrThrow({
    where: { projectRepositoryId: app.repository.id },
  });
const stored = (id: string) => adminDb.directDeploy.findUniqueOrThrow({ where: { id } });

describe('releaseDeploy', () => {
  it('builds the commit, releases it once as a direct build, and stores the address', async () => {
    await workspaceNameClaimService.claimForDirectBuildLaunch(app.workspaceId);
    const deploy = await request();
    const d = deps();

    const result = await service.releaseDeploy(at(deploy.id), d);

    expect(result).toMatchObject({ outcome: 'online', deploy: { state: 'online' } });
    expect(d.buildAndPushImage.mock.calls).toEqual([
      [{ projectRepositoryId: app.repository.id, commitSha: SHA }],
    ]);
    const { imageRepository } = await hosting().ensurePushNamespace({
      repositoryId: app.repository.id,
      kind: 'production',
    });
    expect(await releases()).toMatchObject([
      {
        state: 'live',
        cause: 'direct_build',
        commitSha: SHA,
        artifactRef: directBuildArtifactRef(imageRepository, SHA),
        requestedById: app.ownerId,
      },
    ]);
    expect(serverlessReleaseCommandFake().calls).toHaveLength(1);
    expect((await application()).productionAddress).toBe('acme-app--acme.motir.site');
  });

  it('leaves a deploy going online when the fleet has no room for its build', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deploy = await request();
    const full = deps(async () => {
      throw new DirectBuildImageNoRoomError('shard_capacity');
    });
    expect(await service.releaseDeploy(at(deploy.id), full)).toMatchObject({ outcome: 'no_room' });
    expect(await stored(deploy.id)).toMatchObject({ state: 'going_online', failureCode: null });
    expect(await releases()).toEqual([]);

    expect(await service.releaseDeploy(at(deploy.id), deps())).toMatchObject({ outcome: 'online' });
  });

  it('answers what another run settled while this one found no room', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deploy = await request();
    const full = deps(async () => {
      await directBuildDeployService.completeDeploy(app.workspaceId, deploy.id);
      throw new DirectBuildImageNoRoomError('shard_capacity');
    });
    expect(await service.releaseDeploy(at(deploy.id), full)).toMatchObject({ outcome: 'online' });
  });

  it('carries a later commit the same way, at the same address', async () => {
    await workspaceNameClaimService.claimForDirectBuildLaunch(app.workspaceId);
    await service.releaseDeploy(at((await request()).id), deps());
    const before = await application();

    const result = await service.releaseDeploy(at((await request(NEXT)).id), deps());

    expect(result.outcome).toBe('online');
    expect((await releases()).map((r) => [r.commitSha, r.state])).toEqual([
      [SHA, 'replaced'],
      [NEXT, 'live'],
    ]);
    expect((await application()).productionAddress).toBe(before.productionAddress);
  });

  it('goes online with no address when the workspace holds no name', async () => {
    const result = await service.releaseDeploy(at((await request()).id), deps());
    expect(result.outcome).toBe('online');
    expect((await application()).productionAddress).toBeNull();
  });

  it('makes no hosting call for a deploy that has settled, and answers what it says', async () => {
    const online = await request();
    await directBuildDeployService.completeDeploy(app.workspaceId, online.id);
    const failed = await request(NEXT);
    await directBuildDeployService.failDeploy(app.workspaceId, failed.id, {
      reason: 'image_build_failed',
    });
    const d = deps();

    expect(await service.releaseDeploy(at(online.id), d)).toMatchObject({ outcome: 'online' });
    expect(await service.releaseDeploy(at(failed.id), d)).toMatchObject({
      outcome: 'failed',
      reason: 'image_build_failed',
    });
    expect(d.buildAndPushImage).not.toHaveBeenCalled();
    expect(await adminDb.hostedApplication.count()).toBe(0);
  });

  it('adopts the live release when an earlier run landed and was not recorded', async () => {
    const deploy = await request();
    await service.releaseDeploy(at(deploy.id), deps());
    await adminDb.directDeploy.update({
      where: { id: deploy.id },
      data: { state: 'going_online' },
    });
    const d = deps();

    expect(await service.releaseDeploy(at(deploy.id), d)).toMatchObject({ outcome: 'online' });
    expect(d.buildAndPushImage).not.toHaveBeenCalled();
    expect(await releases()).toHaveLength(1);
  });

  it('refuses a deploy the workspace does not hold', async () => {
    await expect(service.releaseDeploy(at('nobody'), deps())).rejects.toMatchObject({
      code: 'direct_deploy_not_found',
    });
  });

  it('opens one release for two runs of one deploy, and neither reads failed', async () => {
    const deploy = await request();
    let waiting = 0;
    let open: () => void;
    const both = new Promise<void>((resolve) => (open = resolve));
    const build = defaultBuildAndPushImage();
    // Both have built before either asks for the release.
    const d = deps(async (input) => {
      if (++waiting === 2) open();
      await both;
      return build(input);
    });

    const outcomes = await Promise.all([
      service.releaseDeploy(at(deploy.id), d),
      service.releaseDeploy(at(deploy.id), d),
    ]);

    expect(outcomes.map((o) => o.outcome)).not.toContain('failed');
    expect(outcomes.map((o) => o.outcome)).toContain('online');
    expect((await stored(deploy.id)).state).toBe('online');
    expect((await releases()).filter((r) => r.state === 'live')).toHaveLength(1);
  });

  /** A release of the application standing in flight, at a commit. */
  async function inFlight(commitSha: string) {
    const created = await hostedApplicationService.ensureApplication(app.repository.id);
    await adminDb.hostedRelease.create({
      data: {
        workspaceId: app.workspaceId,
        applicationId: created.id,
        commitSha,
        cause: 'rollback',
        state: 'releasing',
      },
    });
  }

  it('leaves the deploy to the run whose release is in flight at its own commit', async () => {
    const deploy = await request();
    await inFlight(SHA);
    expect(await service.releaseDeploy(at(deploy.id), deps())).toMatchObject({
      outcome: 'in_progress',
      deploy: { state: 'going_online' },
    });
    expect(await releases()).toHaveLength(1);
  });

  it('fails as release_in_progress when the release in flight is another commit', async () => {
    const deploy = await request();
    await inFlight(NEXT);
    expect(await service.releaseDeploy(at(deploy.id), deps())).toMatchObject({
      outcome: 'failed',
      reason: 'release_in_progress',
    });
    expect(await releases()).toHaveLength(1);
  });

  it('fails as image_build_failed and never asks for a release', async () => {
    const deploy = await request();
    const result = await service.releaseDeploy(
      at(deploy.id),
      deps(async () => {
        throw new DirectBuildImageFailedError('push', 'exit 30');
      }),
    );
    expect(result).toMatchObject({ outcome: 'failed', reason: 'image_build_failed' });
    expect(await stored(deploy.id)).toMatchObject({ failureDetail: 'push: exit 30' });
    expect(await releases()).toEqual([]);
  });

  it('fails as release_failed and leaves the running release serving', async () => {
    await service.releaseDeploy(at((await request()).id), deps());
    serverlessReleaseCommandFake().setNextResult({ exitCode: 1, timedOut: false });

    const deploy = await request(NEXT);
    const result = await service.releaseDeploy(at(deploy.id), deps());

    expect(result).toMatchObject({ outcome: 'failed', reason: 'release_failed' });
    expect(await stored(deploy.id)).toMatchObject({ failureDetail: 'migrate: exit 1' });
    const [first] = await releases();
    expect(first).toMatchObject({ commitSha: SHA, state: 'live' });
    expect((await application()).currentReleaseId).toBe(first!.id);
  });

  it('ends anything unexpected as unknown, logged, before and after the release', async () => {
    const early = await request();
    expect(
      await service.releaseDeploy(
        at(early.id),
        deps(async () => {
          throw new Error('token ghs_secret refused');
        }),
      ),
    ).toMatchObject({ outcome: 'failed', reason: 'unknown' });
    expect((await stored(early.id)).failureDetail).toBe('Error');

    vi.spyOn(hostedApplicationService, 'assignProductionAddress').mockRejectedValue('no address');
    const late = await request(NEXT);
    expect(await service.releaseDeploy(at(late.id), deps())).toMatchObject({
      outcome: 'failed',
      reason: 'unknown',
    });
    expect((await stored(late.id)).failureDetail).toBeNull();
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it('ends a refused application as unknown, with nothing built', async () => {
    await adminDb.projectRepo.update({
      where: { id: app.repository.id },
      data: { hostingTarget: null },
    });
    const d = deps();
    expect(await service.releaseDeploy(at((await request()).id), d)).toMatchObject({
      reason: 'unknown',
    });
    expect(d.buildAndPushImage).not.toHaveBeenCalled();
  });

  it('answers what another run recorded when its own move comes second', async () => {
    const deploy = await request();
    const build = defaultBuildAndPushImage();
    const result = await service.releaseDeploy(
      at(deploy.id),
      deps(async (input) => {
        await directBuildDeployService.completeDeploy(app.workspaceId, deploy.id);
        return build(input);
      }),
    );
    expect(result).toMatchObject({ outcome: 'online', deploy: { state: 'online' } });
  });

  it('lets a database fault while recording reach the caller', async () => {
    const deploy = await request();
    vi.spyOn(directBuildDeployService, 'completeDeploy').mockRejectedValue(new Error('down'));
    await expect(service.releaseDeploy(at(deploy.id), deps())).rejects.toThrow('down');
  });
});

describe('carryDeployOnline', () => {
  it('answers the outcome and the state, with the fake build by default', async () => {
    const deploy = await request();
    const result = await service.carryDeployOnline(at(deploy.id), {
      readManifest: async () => MANIFEST,
    });
    expect(result).toEqual({ outcome: 'online', reason: null, state: 'online' });
    expect(await service.carryDeployOnline(at(deploy.id))).toMatchObject({ state: 'online' });
  });
});

describe('defaultBuildAndPushImage', () => {
  it('is the real builder outside the fake, and a digest pinned to the reference in it', async () => {
    const input = { projectRepositoryId: app.repository.id, commitSha: SHA };
    const pushed = await defaultBuildAndPushImage()(input);
    expect(pushed.ref.endsWith(`:${SHA}`)).toBe(true);
    expect(pushed.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await defaultBuildAndPushImage()(input)).toEqual(pushed);

    vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', '');
    expect(defaultBuildAndPushImage()).toBe(buildAndPushImage);
  });
});
