import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { DirectDeployState } from '@/generated/prisma/client';
import { DirectDeployTransitionError } from '@/lib/buildDirectly/errors';
import { db } from '@/lib/db';
import { directBuildDeployService } from '@/lib/services/directBuildDeployService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { WorkspacePermissionDeniedError } from '@/lib/workspaces/errors';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { addPerson, makeBuiltApp, type BuiltApp } from './directDeployFixtures';

// The direct deploy's states (MOTIR-13486) against the real Postgres, nothing mocked.

let a: BuiltApp;
let b: BuiltApp;

beforeEach(async () => {
  await truncateAuthTables();
  a = await makeBuiltApp('AAA');
  b = await makeBuiltApp('BBB');
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const request = (app: BuiltApp, commit = 'c1', userId = app.ownerId) =>
  directBuildDeployService.requestDeploy(app.repository, commit, userId);
const stored = (id: string) => adminDb.directDeploy.findUniqueOrThrow({ where: { id } });
const manager = (app: BuiltApp) => ({ userId: app.ownerId, workspaceId: app.workspaceId });

/** A deploy of `a` already in the given state. */
async function deployIn(state: DirectDeployState) {
  const { id } = await request(a);
  await adminDb.directDeploy.update({
    where: { id },
    data: {
      state,
      ...(state === 'failed' ? { failureCode: 'release_failed', failureDetail: 'exit 1' } : {}),
    },
  });
  return id;
}

describe('requestDeploy', () => {
  it('records one deploy going online, naming the person, the commit and the build', async () => {
    const dto = await request(a);
    expect(dto).toMatchObject({
      projectRepositoryId: a.repository.id,
      commitSha: 'c1',
      state: 'going_online',
      requestedByUserId: a.ownerId,
      buildRecordId: a.buildRecordId,
      failureReason: null,
    });
    expect(dto.updatedAt).toBeInstanceOf(Date);
    expect(dto).not.toHaveProperty('workspaceId');
    expect(await adminDb.directDeploy.count()).toBe(1);
  });

  it.each(['member', 'viewer'] as const)(
    'refuses a workspace %s by the permission and records nothing',
    async (role) => {
      const person = await addPerson(a, role);
      await expect(request(a, 'c1', person)).rejects.toMatchObject({
        code: 'WORKSPACE_PERMISSION_DENIED',
        permission: 'app:deploy',
      });
      expect(await adminDb.directDeploy.count()).toBe(0);
    },
  );

  it('answers a repeat with the deploy as it stands', async () => {
    const id = await deployIn('failed');
    const before = await stored(id);
    expect(await request(a)).toMatchObject({ id, state: 'failed' });
    expect(await stored(id)).toEqual(before);
    expect(await adminDb.directDeploy.count()).toBe(1);
  });

  it('leaves one deploy when two requests for one commit race', async () => {
    const both = await Promise.all([request(a), request(a), request(a)]);
    expect(new Set(both.map((d) => d.id)).size).toBe(1);
    expect(both.every((d) => d.state === 'going_online')).toBe(true);
    expect(await adminDb.directDeploy.count()).toBe(1);
  });

  it('refuses a project that was not built directly', async () => {
    await adminDb.buildRecord.deleteMany({ where: { projectId: a.projectId } });
    await expect(request(a)).rejects.toMatchObject({
      code: 'direct_deploy_no_build_record',
      state: null,
    });
    expect(await adminDb.directDeploy.count()).toBe(0);
  });

  it('runs inside the transaction it is handed, and goes with it', async () => {
    await expect(
      withWorkspaceServiceContext(a.workspaceId, async (tx) => {
        await directBuildDeployService.requestDeploy(a.repository, 'c1', a.ownerId, tx);
        throw new Error('the caller gave up');
      }),
    ).rejects.toThrow('the caller gave up');
    expect(await adminDb.directDeploy.count()).toBe(0);
  });
});

describe('retryDeploy', () => {
  it('starts a failed deploy again and clears why it failed', async () => {
    const id = await deployIn('failed');
    const before = await stored(id);
    const dto = await directBuildDeployService.retryDeploy(id, manager(a));
    expect(dto).toMatchObject({ id, state: 'going_online', failureReason: null });
    expect(dto.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(await stored(id)).toMatchObject({ failureCode: null, failureDetail: null });
  });

  it.each(['going_online', 'online'] as const)('refuses a deploy that is %s', async (state) => {
    const id = await deployIn(state);
    const before = await stored(id);
    await expect(directBuildDeployService.retryDeploy(id, manager(a))).rejects.toMatchObject({
      code: 'direct_deploy_not_failed',
      state,
    });
    expect(await stored(id)).toEqual(before);
  });

  it('refuses a person who may not deploy, whether or not the deploy exists', async () => {
    const id = await deployIn('failed');
    const before = await stored(id);
    const actor = { userId: await addPerson(a, 'member'), workspaceId: a.workspaceId };
    for (const deployId of [id, 'no-such-deploy']) {
      await expect(directBuildDeployService.retryDeploy(deployId, actor)).rejects.toBeInstanceOf(
        WorkspacePermissionDeniedError,
      );
    }
    expect(await stored(id)).toEqual(before);
  });

  it('starts one move when two people press at once', async () => {
    const id = await deployIn('failed');
    const settled = await Promise.allSettled([
      directBuildDeployService.retryDeploy(id, manager(a)),
      directBuildDeployService.retryDeploy(id, manager(a)),
    ]);
    const lost = settled.filter((r) => r.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toBeInstanceOf(DirectDeployTransitionError);
    expect(lost[0]!.reason).toMatchObject({ state: 'going_online' });
    expect(await stored(id)).toMatchObject({ state: 'going_online' });
  });

  it('does not find another workspace’s deploy, and leaves it alone', async () => {
    const id = await deployIn('failed');
    await expect(directBuildDeployService.retryDeploy(id, manager(b))).rejects.toMatchObject({
      code: 'direct_deploy_not_found',
      state: null,
    });
    expect(await stored(id)).toMatchObject({ state: 'failed' });
  });
});

describe('the two ends', () => {
  it('completes a deploy going online once', async () => {
    const id = await deployIn('going_online');
    expect(await directBuildDeployService.completeDeploy(a.workspaceId, id)).toMatchObject({
      id,
      state: 'online',
    });
    await expect(directBuildDeployService.completeDeploy(a.workspaceId, id)).rejects.toMatchObject({
      code: 'direct_deploy_not_going_online',
      state: 'online',
    });
  });

  it('fails a deploy going online with its code, keeping the detail out of the DTO', async () => {
    const id = await deployIn('going_online');
    const dto = await directBuildDeployService.failDeploy(a.workspaceId, id, {
      reason: 'image_build_failed',
      detail: 'exit 1',
    });
    expect(dto).toMatchObject({ state: 'failed', failureReason: 'image_build_failed' });
    expect(JSON.stringify(dto)).not.toContain('exit 1');
    expect(await stored(id)).toMatchObject({ failureDetail: 'exit 1' });
  });

  it('never lets a failed deploy read as online, or an online one as failed', async () => {
    const id = await deployIn('failed');
    await expect(directBuildDeployService.completeDeploy(a.workspaceId, id)).rejects.toMatchObject({
      code: 'direct_deploy_not_going_online',
      state: 'failed',
    });
    await adminDb.directDeploy.update({ where: { id }, data: { state: 'online' } });
    await expect(
      directBuildDeployService.failDeploy(a.workspaceId, id, { reason: 'unknown' }),
    ).rejects.toMatchObject({ code: 'direct_deploy_not_going_online', state: 'online' });
  });
});

describe('the reads', () => {
  it('answers the project’s newest deploy, and null for none or another workspace’s', async () => {
    const read = (app: BuiltApp, scope = app) =>
      directBuildDeployService.getProjectDeploy(app.projectId, { workspaceId: scope.workspaceId });
    expect(await read(a)).toBeNull();
    const old = await request(a, 'old');
    await adminDb.directDeploy.update({
      where: { id: old.id },
      data: { createdAt: new Date('2026-01-01T00:00:00.000Z') },
    });
    const newest = await request(a, 'new');
    await request(b, 'other');
    expect(await read(a)).toEqual(newest);
    expect(await read(a, b)).toBeNull();
  });

  it('answers the first build’s own deploy even after a change has a deploy of its own', async () => {
    const read = (app: BuiltApp, scope = app) =>
      directBuildDeployService.getFirstBuildDeploy(app.projectId, {
        workspaceId: scope.workspaceId,
      });
    // No job named yet, then a job with no commit: the first build led to no deploy.
    expect(await read(a)).toBeNull();
    const job = await adminDb.generationJob.create({
      data: {
        workspaceId: a.workspaceId,
        projectId: a.projectId,
        projectRepositoryId: a.repository.id,
        hostingUseCase: 'mvp',
        reportTokenHash: 'hash',
        status: 'succeeded',
      },
    });
    await adminDb.buildRecord.update({
      where: { id: a.buildRecordId },
      data: { generationJobId: job.id },
    });
    expect(await read(a)).toBeNull();
    // A commit with no deploy record: still none.
    await adminDb.generationJob.update({ where: { id: job.id }, data: { commitSha: 'first' } });
    expect(await read(a)).toBeNull();

    const first = await request(a, 'first');
    await adminDb.directDeploy.update({
      where: { id: first.id },
      data: { state: 'online', createdAt: new Date('2026-01-01T00:00:00.000Z') },
    });
    const change = await request(a, 'change');
    await adminDb.directDeploy.update({ where: { id: change.id }, data: { state: 'failed' } });

    expect(await read(a)).toMatchObject({
      deploy: { id: first.id, commitSha: 'first', state: 'online' },
    });
    // The newest deploy is the change's, which the first-build read never answers.
    expect(
      await directBuildDeployService.getProjectDeploy(a.projectId, { workspaceId: a.workspaceId }),
    ).toMatchObject({ id: change.id });
    expect(await read(a, b)).toBeNull();
  });

  it('says what came after the first build’s deploy: nothing, one not online, one online', async () => {
    const job = await adminDb.generationJob.create({
      data: {
        workspaceId: a.workspaceId,
        projectId: a.projectId,
        projectRepositoryId: a.repository.id,
        hostingUseCase: 'mvp',
        reportTokenHash: 'hash',
        status: 'succeeded',
        commitSha: 'c1',
      },
    });
    await adminDb.buildRecord.update({
      where: { id: a.buildRecordId },
      data: { generationJobId: job.id },
    });
    const later = async () =>
      (await directBuildDeployService.getFirstBuildDeploy(a.projectId, a))?.later;
    /** Ask for a commit's deploy, `minute` minutes on, already in `state`. */
    const ask = async (commit: string, minute: number, state: DirectDeployState) => {
      const { id } = await request(a, commit);
      const createdAt = new Date(Date.UTC(2026, 0, 1, 0, minute));
      await adminDb.directDeploy.update({ where: { id }, data: { state, createdAt } });
      return id;
    };
    await ask('c1', 0, 'failed');
    // Another workspace's deploy is not this project's.
    await request(b, 'other');
    expect(await later()).toBeNull();

    const change = await ask('change', 1, 'going_online');
    expect(await later()).toBe('not_online');
    await adminDb.directDeploy.update({ where: { id: change }, data: { state: 'online' } });
    expect(await later()).toBe('online');
    // The app stays online through a newer change that fails.
    await ask('next', 2, 'failed');
    expect(await later()).toBe('online');
  });

  it('answers one deploy by id inside its own workspace only', async () => {
    const dto = await request(a);
    expect(await directBuildDeployService.getDeploy(a.workspaceId, dto.id)).toEqual(dto);
    expect(await directBuildDeployService.getDeploy(b.workspaceId, dto.id)).toBeNull();
  });
});
