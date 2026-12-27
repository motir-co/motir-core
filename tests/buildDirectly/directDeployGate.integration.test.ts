// MOTIR-13491 — a directly built app going online, over the assembled server seam: the
// build's settle, the deploy record, the release path and the permission, on real Postgres
// with the hosting fakes. The session and Next's request calls are the only stubs, and any
// network call fails the test.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';

vi.mock('@/lib/auth', async (original) => (await import('./requestScope')).authModule(original));
vi.mock('next/headers', async () => (await import('./requestScope')).headersModule());
vi.mock('next/navigation', async () => (await import('./requestScope')).navigationModule());
vi.mock('next-intl/server', async () => (await import('./requestScope')).intlModule());

import { retryDeployAction } from '@/app/(authed)/apps/_actions';
import { db } from '@/lib/db';
import { directDeployFailureLabel } from '@/lib/hosting/directDeployFailure';
import { DirectBuildImageFailedError } from '@/lib/hosting/errors';
import type { HostingManifest } from '@/lib/hosting/manifest';
import { resetDatabaseFakes } from '@/lib/orchestrator/database';
import { resetHostingFakes } from '@/lib/orchestrator/hosting';
import {
  resetServerlessReleaseCommandFake,
  serverlessReleaseCommandFake,
} from '@/lib/orchestrator/releaseCommand';
import { directBuildDeployService } from '@/lib/services/directBuildDeployService';
import {
  DIRECT_DEPLOY_JOB_ID,
  directBuildDeployTriggerService,
  type DirectDeployRequestedData,
} from '@/lib/services/directBuildDeployTriggerService';
import {
  directBuildReleaseService,
  type DirectBuildReleaseDeps,
} from '@/lib/services/directBuildReleaseService';
import { generationJobService } from '@/lib/services/generationJobService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectsService } from '@/lib/services/projectsService';
import { publicAddressesService } from '@/lib/services/publicAddressesService';
import { workspaceNameClaimService } from '@/lib/services/workspaceNameClaimService';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { RLS_DENIAL, isRlsDenial } from '../helpers/sqlstate';
import { createCustomRoleAs, setWorkspaceRoleFor } from '../helpers/workspaceRoleFixtures';
import { addPerson, addToOrganisation, makeBuiltApp, type BuiltApp } from './directDeployFixtures';
import { session } from './requestScope';
import { seedBuildProject } from './buildProgressFixtures';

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
const DEPS: DirectBuildReleaseDeps = { readManifest: async () => MANIFEST };

let app: BuiltApp;
const network = vi.fn(async (input: unknown) => {
  throw new Error(`no network call is expected: ${String(input)}`);
});

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv('ENVIRONMENT_CONFIG_ENCRYPTION_KEY', 'cd'.repeat(32));
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', 'motir.site');
  vi.stubGlobal('fetch', network);
  resetHostingFakes();
  resetDatabaseFakes();
  resetServerlessReleaseCommandFake();
  vi.spyOn(console, 'error').mockImplementation(() => {});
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
  await workspaceNameClaimService.claimForDirectBuildLaunch(app.workspaceId);
});
afterEach(() => {
  expect(network).not.toHaveBeenCalled();
  network.mockClear();
  session.userId = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const request = (sha = SHA, userId = app.ownerId) =>
  directBuildDeployService.requestDeploy(app.repository, sha, userId);
const carry = (deployId: string, deps = DEPS) =>
  directBuildReleaseService.releaseDeploy({ workspaceId: app.workspaceId, deployId }, deps);
const actor = (userId: string) => ({ userId, workspaceId: app.workspaceId });
const deploys = () => adminDb.directDeploy.findMany({ orderBy: { createdAt: 'asc' } });
const releases = () => adminDb.hostedRelease.findMany({ orderBy: { createdAt: 'asc' } });
const application = () => adminDb.hostedApplication.findFirstOrThrow();
/** The deploy as the build page reads it. */
const shown = (projectId = app.projectId) =>
  directBuildDeployService.getProjectDeploy(projectId, { workspaceId: app.workspaceId });

/** Someone on a custom role of the workspace, by the permissions its row holds. */
async function onRole(permissions: string[]): Promise<string> {
  const role = await createCustomRoleAs({
    ctx: actor(app.ownerId),
    name: `Role ${permissions.join(' ')}`,
    permissions,
  });
  const userId = await addPerson(app, 'member');
  await setWorkspaceRoleFor(userId, app.workspaceId, role.id);
  return userId;
}
const MAY_NOT = [
  ['a member', () => addPerson(app, 'member')],
  ['a viewer', () => addPerson(app, 'viewer')],
  ['a custom role without app:deploy', () => onRole(['project:browse', 'work_item:edit'])],
] as const;
const MAY = [
  ['a manager', () => addPerson(app, 'manager')],
  [
    'an organisation owner outside the workspace',
    () => addToOrganisation(app.workspaceId, 'owner'),
  ],
  [
    'an organisation admin outside the workspace',
    () => addToOrganisation(app.workspaceId, 'admin'),
  ],
  ['a custom role listing app:deploy', () => onRole(['project:browse', 'app:deploy'])],
] as const;
const DENIED = { code: 'WORKSPACE_PERMISSION_DENIED', permission: 'app:deploy' };

/** A generation job of the app's first build, still running. */
async function firstBuild(): Promise<string> {
  const job = await adminDb.generationJob.create({
    data: {
      workspaceId: app.workspaceId,
      projectId: app.projectId,
      projectRepositoryId: app.repository.id,
      hostingUseCase: 'mvp',
      reportTokenHash: 'hash',
      status: 'running',
      commitSha: SHA,
    },
  });
  await adminDb.buildRecord.update({
    where: { id: app.buildRecordId },
    data: { generationJobId: job.id },
  });
  return job.id;
}

describe('an app that has just been built', () => {
  it('goes online by itself, for the person who started it, whatever is reported twice', async () => {
    const jobId = await firstBuild();
    const settle = () => generationJobService.settleJob(app.workspaceId, jobId, 'done');
    await Promise.all([settle(), settle()]);
    await settle();

    expect(await deploys()).toMatchObject([
      { commitSha: SHA, state: 'going_online', requestedByUserId: app.ownerId },
    ]);
    expect(await shown()).toMatchObject({ state: 'going_online' });

    // The one queued run is all that carries it on.
    const queued = await adminDb.jobEvent.findMany({ where: { name: DIRECT_DEPLOY_JOB_ID } });
    expect(queued).toHaveLength(1);
    const { workspaceId, deployId } = queued[0]!.data as unknown as DirectDeployRequestedData;
    expect(
      await directBuildReleaseService.carryDeployOnline({ workspaceId, deployId }, DEPS),
    ).toEqual({ outcome: 'online', reason: null, state: 'online' });

    expect(await shown()).toMatchObject({ state: 'online', failureReason: null });
    const [release, ...others] = await releases();
    expect(others).toEqual([]);
    expect(release).toMatchObject({ state: 'live', cause: 'direct_build', commitSha: SHA });
    expect(await application()).toMatchObject({
      projectRepositoryId: app.repository.id,
      currentReleaseId: release!.id,
      productionAddress: 'acme-app--acme.motir.site',
    });
  });

  it('goes online for an organisation admin with no place in the workspace', async () => {
    const jobId = await firstBuild();
    const userId = await addToOrganisation(app.workspaceId, 'admin');
    await adminDb.buildRecord.update({ where: { id: app.buildRecordId }, data: { userId } });
    await generationJobService.settleJob(app.workspaceId, jobId, 'done');
    expect(await deploys()).toMatchObject([{ state: 'going_online', requestedByUserId: userId }]);
  });

  it('is left as it is, with nothing started, when that person may no longer deploy', async () => {
    const jobId = await firstBuild();
    const userId = await addPerson(app, 'member');
    await adminDb.buildRecord.update({ where: { id: app.buildRecordId }, data: { userId } });
    expect(await generationJobService.settleJob(app.workspaceId, jobId, 'done')).toBe('succeeded');
    expect(await deploys()).toEqual([]);
    expect(await shown()).toBeNull();
  });

  it('is what its address forwards to, for the edge alone', async () => {
    await carry((await request()).id);
    const { productionAddress, productionAppName } = await application();
    await adminDb.hostedApplication.updateMany({ data: { access: 'public' } });

    const edge = await publicAddressesService.resolveHost(productionAddress!, {
      credentialed: true,
    });
    expect(edge).toMatchObject({
      upstream: { origin: expect.stringContaining('https://'), appRef: productionAppName },
    });
    expect(await publicAddressesService.resolveHost(productionAddress!)).not.toHaveProperty(
      'upstream',
    );
  });

  it('has one deploy per commit, however often and however close together it is asked', async () => {
    const first = await request();
    const again = await Promise.all([request(), request(), request()]);
    expect(again.map((d) => d.id)).toEqual(Array(3).fill(first.id));

    // The very first ask can be a race too.
    const raced = await Promise.all([request(NEXT), request(NEXT), request(NEXT)]);
    expect(new Set(raced.map((d) => d.id)).size).toBe(1);
    expect(await deploys()).toHaveLength(2);

    await carry(first.id);
    expect(await request()).toMatchObject({ id: first.id, state: 'online' });
    await carry(first.id);
    expect(await releases()).toHaveLength(1);
  });
});

describe('a deploy that fails', () => {
  const failing: [string, string, () => DirectBuildReleaseDeps][] = [
    [
      'its image cannot be built',
      'image_build_failed',
      () => ({
        ...DEPS,
        buildAndPushImage: async () => {
          throw new DirectBuildImageFailedError('container', 'exit 1');
        },
      }),
    ],
    [
      'its release cannot start',
      'release_failed',
      () => {
        serverlessReleaseCommandFake().setNextResult({ exitCode: 1, timedOut: false });
        return DEPS;
      },
    ],
  ];

  it('on a first deploy leaves the app the target made named, so a teardown finds it', async () => {
    serverlessReleaseCommandFake().setNextResult({ exitCode: 1, timedOut: false });
    expect(await carry((await request()).id)).toMatchObject({ outcome: 'failed' });

    const { currentReleaseId, productionAppName } = await application();
    expect(currentReleaseId).toBeNull();
    expect(productionAppName).toEqual(expect.any(String));
  });

  it.each(failing)('because %s keeps the version before it serving', async (_why, code, deps) => {
    await carry((await request()).id);
    const before = await application();

    const deploy = await request(NEXT);
    expect(await carry(deploy.id, deps())).toMatchObject({ outcome: 'failed', reason: code });

    expect(await shown()).toMatchObject({ id: deploy.id, state: 'failed', failureReason: code });
    const live = (await releases()).filter((r) => r.state === 'live');
    expect(live.map((r) => r.commitSha)).toEqual([SHA]);
    expect(await application()).toMatchObject({
      currentReleaseId: before.currentReleaseId,
      productionAddress: before.productionAddress,
    });
  });

  it('says why in words that name no repository, in both languages', () => {
    for (const code of ['image_build_failed', 'release_failed', 'release_in_progress', 'unknown']) {
      const [group, name] = directDeployFailureLabel(code).labelKey.split('.');
      for (const { apps } of [en, zh]) {
        const sentence = (apps.deploy as unknown as Record<string, Record<string, string>>)[
          group!
        ]![name!];
        expect(sentence, code).toBeTruthy();
        expect(sentence).not.toMatch(/acme-app|repositor|github|commit|仓库|\{/i);
      }
    }
  });

  it.each(MAY)('is started again by %s, and goes online', async (_who, person) => {
    const { id } = await request();
    await directBuildDeployService.failDeploy(app.workspaceId, id, { reason: 'release_failed' });
    const retried = await directBuildDeployTriggerService.retryDeploy(
      { projectId: app.projectId, deployId: id },
      actor(await person()),
    );
    expect(retried).toMatchObject({ id, state: 'going_online', failureReason: null });
    expect(await carry(id)).toMatchObject({ outcome: 'online' });
    expect(await shown()).toMatchObject({ state: 'online' });
  });

  it.each([
    ['is being taken down', { releaseStartedAt: new Date() }],
    ['has expired', { expiredAt: new Date() }],
  ])('is not started again once the app %s', async (_name, data) => {
    const { id } = await request();
    await directBuildDeployService.failDeploy(app.workspaceId, id, { reason: 'release_failed' });
    await adminDb.buildRecord.updateMany({ data });
    for (const deployId of [id, null]) {
      await expect(
        directBuildDeployTriggerService.retryDeploy(
          { projectId: app.projectId, deployId },
          actor(app.ownerId),
        ),
      ).rejects.toMatchObject({ code: 'direct_deploy_app_expired', state: null });
    }
    expect(await adminDb.directDeploy.findMany()).toMatchObject([{ id, state: 'failed' }]);
  });

  it.each(MAY_NOT)('is not started again by %s', async (_who, person) => {
    const { id } = await request();
    await directBuildDeployService.failDeploy(app.workspaceId, id, { reason: 'release_failed' });
    const userId = await person();
    await expect(
      directBuildDeployTriggerService.retryDeploy(
        { projectId: app.projectId, deployId: id },
        actor(userId),
      ),
    ).rejects.toMatchObject(DENIED);
    await expect(directBuildDeployService.retryDeploy(id, actor(userId))).rejects.toMatchObject(
      DENIED,
    );
    await expect(
      projectAccessService.assertCanDeployApp(app.workspaceId, actor(userId)),
    ).rejects.toMatchObject(DENIED);
    await signIn(userId);
    expect(await retryDeployAction(id)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await shown()).toMatchObject({ state: 'failed', failureReason: 'release_failed' });
    expect(await adminDb.jobQueueRun.count({ where: { jobId: DIRECT_DEPLOY_JOB_ID } })).toBe(0);
  });

  it('is started again from the build page by a custom role listing app:deploy', async () => {
    const { id } = await request();
    await directBuildDeployService.failDeploy(app.workspaceId, id, { reason: 'unknown' });
    await signIn(await onRole(['project:browse', 'app:deploy']));
    expect(await retryDeployAction(id)).toEqual({ ok: true, state: 'going_online' });
    expect(await shown()).toMatchObject({ state: 'going_online', failureReason: null });
  });
});

/** Sign a member of the workspace in, on the app's project. */
async function signIn(userId: string): Promise<void> {
  await projectsService.setActiveProject({
    userId,
    workspaceId: app.workspaceId,
    projectId: app.projectId,
  });
  session.userId = userId;
}

describe('a finished change', () => {
  const change = (requestedByUserId: string) =>
    directBuildDeployTriggerService.requestDeployForFinishedChange({
      workspaceId: app.workspaceId,
      projectRepositoryId: app.repository.id,
      commitSha: NEXT,
      requestedByUserId,
    });

  it.each(MAY)('asked for by %s goes online by itself, at the same address', async (_w, person) => {
    await carry((await request()).id);
    const { productionAddress } = await application();
    const userId = await person();

    const deploy = await change(userId);
    expect(deploy).toMatchObject({ state: 'going_online', requestedByUserId: userId });
    expect(await carry(deploy!.id)).toMatchObject({ outcome: 'online' });

    const live = (await releases()).find((r) => r.state === 'live');
    expect(live).toMatchObject({ commitSha: NEXT, requestedById: userId });
    expect(await application()).toMatchObject({ currentReleaseId: live!.id, productionAddress });
  });

  // Nothing waits for someone else to put it online: it is refused, and nothing is recorded.
  it.each(MAY_NOT)('asked for by %s is refused, and nothing is recorded', async (_w, person) => {
    await carry((await request()).id);
    const before = await application();
    const userId = await person();
    await expect(change(userId)).rejects.toMatchObject(DENIED);
    await expect(request(NEXT, userId)).rejects.toMatchObject(DENIED);
    expect(await deploys()).toMatchObject([{ commitSha: SHA, state: 'online' }]);
    expect(await application()).toMatchObject({ currentReleaseId: before.currentReleaseId });
  });
});

it('gives app:deploy no say over creating a project', async () => {
  const userId = await onRole(['project:browse', 'app:deploy']);
  await expect(
    projectAccessService.assertCanDeployApp(app.workspaceId, actor(userId)),
  ).resolves.toBeUndefined();
  const before = await adminDb.project.count();
  await expect(
    projectsService.createProject({
      workspaceId: app.workspaceId,
      actorUserId: userId,
      name: 'Mine',
    }),
  ).rejects.toMatchObject({ code: DENIED.code, permission: 'project:create' });
  expect(await adminDb.project.count()).toBe(before);
});

describe('who sees a deploy', () => {
  it('is its own project alone, in every state', async () => {
    const other = await seedBuildProject({ ...app, ctx: actor(app.ownerId) } as never, 'OTH');
    const seen = async (state: string, failureReason: string | null) => {
      expect(await shown()).toMatchObject({ state, failureReason });
      expect(await shown(other.projectId)).toBeNull();
    };
    const { id } = await request();
    await seen('going_online', null);
    await directBuildDeployService.failDeploy(app.workspaceId, id, { reason: 'release_failed' });
    await seen('failed', 'release_failed');
    await directBuildDeployService.retryDeploy(id, actor(app.ownerId));
    await seen('going_online', null);
    await directBuildDeployService.completeDeploy(app.workspaceId, id);
    await seen('online', null);
  });

  it('is never another workspace, which can neither read nor write it', async () => {
    const { id } = await request();
    const stranger = await makeBuiltApp('OTHER');
    /** The runtime role bound to one workspace: the test connection bypasses the policy. */
    const bound = <T>(workspaceId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
      db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.workspace_id', ${workspaceId}, true)`;
        await tx.$executeRawUnsafe('SET LOCAL ROLE motir_app');
        return fn(tx);
      });

    expect(
      await bound(stranger.workspaceId, async (tx) => ({
        read: await tx.directDeploy.findMany(),
        updated: (await tx.directDeploy.updateMany({ data: { state: 'online' } })).count,
        deleted: (await tx.directDeploy.deleteMany({ where: { id } })).count,
      })),
    ).toEqual({ read: [], updated: 0, deleted: 0 });
    const insert = bound(stranger.workspaceId, (tx) =>
      tx.directDeploy.create({
        data: {
          workspaceId: app.workspaceId,
          projectRepositoryId: app.repository.id,
          buildRecordId: app.buildRecordId,
          commitSha: NEXT,
        },
      }),
    );
    await expect(insert, RLS_DENIAL).rejects.toSatisfy(isRlsDenial);

    const own = await bound(app.workspaceId, (tx) => tx.directDeploy.findMany());
    expect(own).toMatchObject([{ id, state: 'going_online', commitSha: SHA }]);
  });
});
