// MOTIR-13488 — who asks for a deploy, against real Postgres and the job engine's real
// queue: a succeeded build and a finished change ask by themselves, a retry is a person's,
// each transition queues one run, and a run that dies leaves no app going online.
import { afterAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { GenerationJobStatus } from '@/generated/prisma/client';
import { retryDeployAction } from '@/app/(authed)/apps/_actions';
import { db } from '@/lib/db';
import { directDeploy } from '@/lib/jobs/definitions/directDeploy';
import * as sendEventModule from '@/lib/jobs/sendEvent';
import { jobServices } from '@/lib/jobs/services';
import * as projects from '@/lib/projects';
import { directBuildDeployService } from '@/lib/services/directBuildDeployService';
import {
  DIRECT_DEPLOY_JOB_ID,
  DIRECT_DEPLOY_MAX_ATTEMPTS,
  DIRECT_DEPLOY_ROOM_MAX_ATTEMPTS,
  DIRECT_DEPLOY_WAIT_MS,
  directBuildDeployTriggerService as trigger,
} from '@/lib/services/directBuildDeployTriggerService';
import {
  directBuildReleaseService,
  type CarriedDeploy,
} from '@/lib/services/directBuildReleaseService';
import { generationJobService } from '@/lib/services/generationJobService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { withSavepoint } from '@/lib/workspaces/savepoint';
import { addPerson, makeBuiltApp, type BuiltApp } from '../buildDirectly/directDeployFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

const SHA = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
let app: BuiltApp;
let errors: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  await truncateAuthTables();
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  app = await makeBuiltApp('ACME');
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** The app's first build: a running job, and the record naming it unless told otherwise. */
async function build(
  over: { commitSha?: string | null; status?: GenerationJobStatus } = {},
  named = true,
) {
  const job = await adminDb.generationJob.create({
    data: {
      workspaceId: app.workspaceId,
      projectId: app.projectId,
      projectRepositoryId: app.repository.id,
      hostingUseCase: 'mvp',
      reportTokenHash: 'hash',
      status: 'running',
      commitSha: SHA,
      ...over,
    },
  });
  if (named) {
    await adminDb.buildRecord.update({
      where: { id: app.buildRecordId },
      data: { generationJobId: job.id },
    });
  }
  return job.id;
}

const settle = (jobId: string) => generationJobService.settleJob(app.workspaceId, jobId, 'done');
const deploys = () => adminDb.directDeploy.findMany({ orderBy: { createdAt: 'asc' } });
const runs = () => adminDb.jobQueueRun.findMany({ where: { jobId: DIRECT_DEPLOY_JOB_ID } });
const events = () => adminDb.jobEvent.findMany({ where: { name: DIRECT_DEPLOY_JOB_ID } });
const actor = (userId = app.ownerId) => ({ userId, workspaceId: app.workspaceId });
const change = (over = {}) =>
  trigger.requestDeployForFinishedChange({
    workspaceId: app.workspaceId,
    projectRepositoryId: app.repository.id,
    commitSha: NEXT,
    requestedByUserId: app.ownerId,
    ...over,
  });
const failed = async (sha = SHA) => {
  const deploy = await directBuildDeployService.requestDeploy(app.repository, sha, app.ownerId);
  return directBuildDeployService.failDeploy(app.workspaceId, deploy.id, { reason: 'unknown' });
};

describe('a build that succeeded', () => {
  it('asks once for its own commit, for the person who started it, with one run', async () => {
    const jobId = await build();
    expect(await settle(jobId)).toBe('succeeded');
    // A second settle finds the job ended and asks for nothing.
    expect(await settle(jobId)).toBe('succeeded');

    const [deploy, ...rest] = await deploys();
    expect(rest).toEqual([]);
    expect(deploy).toMatchObject({
      commitSha: SHA,
      projectRepositoryId: app.repository.id,
      requestedByUserId: app.ownerId,
      state: 'going_online',
    });
    expect(await runs()).toHaveLength(1);
    expect((await events()).map((e) => e.data)).toEqual([
      {
        workspaceId: app.workspaceId,
        deployId: deploy!.id,
        idempotencyKey: `${deploy!.id}:${deploy!.updatedAt.toISOString()}`,
      },
    ]);
  });

  it.each([
    ['the build failed', () => build({ commitSha: null })],
    ['no record names the build', () => build({}, false)],
    [
      'the project was not built directly',
      async () => {
        await adminDb.project.update({ where: { id: app.projectId }, data: { kind: 'regular' } });
        return build();
      },
    ],
  ])('asks for nothing when %s', async (_why, arrange) => {
    vi.spyOn(
      await import('@/lib/github/runGitCredential'),
      'readDefaultBranchHeadSha',
    ).mockResolvedValue(SHA);
    await settle(await arrange());
    expect(await deploys()).toEqual([]);
    expect(await runs()).toEqual([]);
  });

  it('settles succeeded with no deploy when the person may no longer deploy', async () => {
    const member = await addPerson(app, 'member');
    await adminDb.buildRecord.update({
      where: { id: app.buildRecordId },
      data: { userId: member },
    });
    const jobId = await build();

    expect(await settle(jobId)).toBe('succeeded');
    expect(await deploys()).toEqual([]);
    expect(errors.mock.calls.at(-1)?.[1]).toEqual({
      generationJobId: jobId,
      projectRepositoryId: app.repository.id,
      code: 'WORKSPACE_PERMISSION_DENIED',
    });
  });

  it('settles succeeded, keeping neither row nor event, when a statement of the ask fails', async () => {
    const jobId = await build();
    vi.spyOn(sendEventModule, 'dispatchEventInTransaction').mockImplementation(async (tx) => {
      await tx.$executeRawUnsafe('SELECT 1 / 0');
    });

    expect(await settle(jobId)).toBe('succeeded');
    expect((await adminDb.generationJob.findUniqueOrThrow({ where: { id: jobId } })).status).toBe(
      'succeeded',
    );
    expect(await deploys()).toEqual([]);
    expect(await events()).toEqual([]);
    expect(errors).toHaveBeenCalled();
  });

  it('settles succeeded when the event cannot be prepared', async () => {
    const jobId = await build();
    vi.spyOn(sendEventModule, 'prepareEventInTransaction').mockRejectedValue('no manifest');
    expect(await settle(jobId)).toBe('succeeded');
    expect(await deploys()).toEqual([]);
    expect(errors.mock.calls.at(-1)?.[1]).toEqual({ code: 'unknown' });
  });
});

describe('a finished change', () => {
  it('goes online by itself, and asking again starts nothing more', async () => {
    const [first, second] = [await change(), await change()];
    expect(first).toMatchObject({ commitSha: NEXT, state: 'going_online' });
    expect(second?.id).toBe(first?.id);
    expect(await runs()).toHaveLength(1);
  });

  it('starts one deploy and one run when asked twice at once', async () => {
    const [a, b] = await Promise.all([change(), change()]);
    expect(a?.id).toBe(b?.id);
    expect(await deploys()).toHaveLength(1);
    expect(await runs()).toHaveLength(1);
  });

  it('is refused, with nothing written, for a person who may not deploy', async () => {
    const requestedByUserId = await addPerson(app, 'member');
    await expect(change({ requestedByUserId })).rejects.toMatchObject({
      code: 'WORKSPACE_PERMISSION_DENIED',
      permission: 'app:deploy',
    });
    expect(await deploys()).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it('asks for nothing outside the workspace, or for a deploy already online', async () => {
    const other = await makeBuiltApp('OTHER');
    expect(await change({ projectRepositoryId: other.repository.id })).toBeNull();
    expect(await change({ projectRepositoryId: 'nobody' })).toBeNull();

    const deploy = await change();
    await directBuildDeployService.completeDeploy(app.workspaceId, deploy!.id);
    expect(await change()).toMatchObject({ state: 'online' });
    expect(await runs()).toHaveLength(1);
  });

  it('writes no deploy when its run cannot be queued', async () => {
    vi.spyOn(sendEventModule, 'dispatchEventInTransaction').mockRejectedValue(new Error('down'));
    await expect(change()).rejects.toThrow('down');
    expect(await deploys()).toEqual([]);
  });
});

describe('retryDeployAction', () => {
  const signedIn = (userId = app.ownerId, projectId = app.projectId) =>
    vi
      .spyOn(projects, 'getActiveProject')
      .mockResolvedValue({ userId, workspaceId: app.workspaceId, projectId } as never);

  it('moves the failed deploy and queues a NEW run', async () => {
    signedIn();
    const first = await change();
    await directBuildDeployService.failDeploy(app.workspaceId, first!.id, { reason: 'unknown' });

    expect(await retryDeployAction(first!.id)).toEqual({ ok: true, state: 'going_online' });
    expect(await runs()).toHaveLength(2);
    // A second press finds it going online already.
    expect(await retryDeployAction(first!.id)).toEqual({ ok: false, code: 'NOT_MOVABLE' });
    expect(await runs()).toHaveLength(2);
  });

  it('refuses by the permission, leaving the deploy failed and queuing nothing', async () => {
    const deploy = await failed();
    signedIn(await addPerson(app, 'member'));
    const asked = vi.spyOn(directBuildDeployService, 'retryDeploy');
    expect(await retryDeployAction(deploy.id)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(asked).not.toHaveBeenCalled();
    expect((await deploys())[0]).toMatchObject({ state: 'failed' });
    expect(await runs()).toEqual([]);
  });

  it('answers not found for another project’s deploy, an older one, and no project', async () => {
    const older = await failed();
    const newest = await failed(NEXT);
    signedIn();
    expect(await retryDeployAction(older.id)).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await retryDeployAction(newest.id)).toEqual({ ok: true, state: 'going_online' });
    const other = await makeBuiltApp('OTHER');
    signedIn(app.ownerId, other.projectId);
    expect(await retryDeployAction(newest.id)).toEqual({ ok: false, code: 'NOT_FOUND' });
    vi.spyOn(projects, 'getActiveProject').mockResolvedValue(null);
    expect(await retryDeployAction(newest.id)).toEqual({ ok: false, code: 'NOT_FOUND' });
  });

  it('starts the deploy a succeeded build was never given', async () => {
    signedIn();
    expect(await retryDeployAction(null)).toEqual({ ok: false, code: 'NOT_FOUND' });
    await build({ status: 'running' });
    expect(await retryDeployAction(null)).toEqual({ ok: false, code: 'NOT_FOUND' });
    await adminDb.generationJob.updateMany({ data: { status: 'succeeded' } });

    expect(await retryDeployAction(null)).toEqual({ ok: true, state: 'going_online' });
    expect(await deploys()).toMatchObject([{ commitSha: SHA, requestedByUserId: app.ownerId }]);
    expect(await runs()).toHaveLength(1);
    expect(await retryDeployAction(null)).toEqual({ ok: false, code: 'NOT_MOVABLE' });
  });

  it('answers failed, the deploy where it was, when the run cannot be queued', async () => {
    const deploy = await failed();
    signedIn();
    vi.spyOn(sendEventModule, 'dispatchEventInTransaction').mockRejectedValue(new Error('down'));
    expect(await retryDeployAction(deploy.id)).toEqual({ ok: false, code: 'FAILED' });
    expect((await deploys())[0]).toMatchObject({ state: 'failed', failureCode: 'unknown' });
  });
});

describe('the run', () => {
  const going = () => directBuildDeployService.requestDeploy(app.repository, SHA, app.ownerId);

  async function run(deployId: string) {
    const slept: unknown[] = [];
    const ctx = {
      event: { data: { workspaceId: app.workspaceId, deployId, idempotencyKey: 'k' } },
      step: {
        run: (_id: string, fn: () => unknown) => fn(),
        sleep: async (_id: string, ms: number) => void slept.push(ms),
      },
    };
    const handler = directDeploy.handler as unknown as (
      c: typeof ctx,
      s: typeof jobServices,
    ) => Promise<CarriedDeploy>;
    return { result: await handler(ctx, jobServices), slept };
  }

  it('is declared to start once per transition and never by itself again', () => {
    expect(directDeploy).toMatchObject({
      id: DIRECT_DEPLOY_JOB_ID,
      retryPolicy: 'none',
      idempotency: 'event.data.idempotencyKey',
    });
    expect(jobServices.directBuildDeployTrigger).toBe(trigger);
  });

  it('answers what carrying the deploy came to', async () => {
    const carried: CarriedDeploy = { outcome: 'online', reason: null, state: 'online' };
    const carry = vi
      .spyOn(directBuildReleaseService, 'carryDeployOnline')
      .mockResolvedValue(carried);
    expect(await run('deploy-1')).toEqual({ result: carried, slept: [] });
    expect(carry.mock.calls).toEqual([[{ workspaceId: app.workspaceId, deployId: 'deploy-1' }]]);
  });

  it('waits for a release that is not its own, then fails the deploy', async () => {
    const deploy = await going();
    vi.spyOn(directBuildReleaseService, 'carryDeployOnline').mockResolvedValue({
      outcome: 'in_progress',
      reason: null,
      state: 'going_online',
    });
    const { result, slept } = await run(deploy.id);
    expect(result).toEqual({ outcome: 'failed', reason: 'release_in_progress', state: 'failed' });
    expect(slept).toEqual(Array(DIRECT_DEPLOY_MAX_ATTEMPTS - 1).fill(DIRECT_DEPLOY_WAIT_MS));
    expect((await deploys())[0]).toMatchObject({ failureCode: 'release_in_progress' });
  });

  const noRoom: CarriedDeploy = { outcome: 'no_room', reason: null, state: 'going_online' };
  const held: CarriedDeploy = { outcome: 'in_progress', reason: null, state: 'going_online' };

  it('waits for room to build on a count of its own, then fails the deploy', async () => {
    const deploy = await going();
    const carry = vi.spyOn(directBuildReleaseService, 'carryDeployOnline');
    // Tries held up by a release in flight are not counted against the room.
    for (let i = 1; i < DIRECT_DEPLOY_MAX_ATTEMPTS; i += 1) carry.mockResolvedValueOnce(held);
    carry.mockResolvedValue(noRoom);
    const { result, slept } = await run(deploy.id);
    expect(result).toEqual({ outcome: 'failed', reason: 'image_build_failed', state: 'failed' });
    expect(slept).toHaveLength(
      DIRECT_DEPLOY_MAX_ATTEMPTS - 1 + DIRECT_DEPLOY_ROOM_MAX_ATTEMPTS - 1,
    );
    expect((await deploys())[0]).toMatchObject({ failureCode: 'image_build_failed' });
  });

  it('that waited for room gives way to a newer deploy of the app', async () => {
    const older = await going();
    const carry = vi
      .spyOn(directBuildReleaseService, 'carryDeployOnline')
      .mockImplementationOnce(async () => {
        await directBuildDeployService.requestDeploy(app.repository, 'f'.repeat(40), app.ownerId);
        return noRoom;
      });
    const { result } = await run(older.id);
    expect(result).toEqual({ outcome: 'failed', reason: 'release_in_progress', state: 'failed' });
    expect(carry).toHaveBeenCalledTimes(1);
  });

  it('that waited for room answers a deploy settled meanwhile as it stands', async () => {
    const deploy = await going();
    const online: CarriedDeploy = { outcome: 'online', reason: null, state: 'online' };
    vi.spyOn(directBuildReleaseService, 'carryDeployOnline')
      .mockImplementationOnce(async () => {
        await directBuildDeployService.completeDeploy(app.workspaceId, deploy.id);
        return noRoom;
      })
      .mockResolvedValue(online);
    expect((await run(deploy.id)).result).toEqual(online);
  });

  it('that died fails its deploy, and leaves a settled one and other jobs alone', async () => {
    const deploy = await going();
    const payload = { workspaceId: app.workspaceId, deployId: deploy.id, idempotencyKey: 'k' };
    await trigger.settleDeadRun({ jobId: 'some/other-job' }, {});
    expect((await deploys())[0]).toMatchObject({ state: 'going_online' });

    await trigger.settleDeadRun({ jobId: DIRECT_DEPLOY_JOB_ID }, payload);
    expect((await deploys())[0]).toMatchObject({ state: 'failed', failureCode: 'unknown' });
    await directBuildDeployService.retryDeploy(deploy.id, actor());
    await directBuildDeployService.completeDeploy(app.workspaceId, deploy.id);
    await trigger.settleDeadRun({ jobId: DIRECT_DEPLOY_JOB_ID }, payload);
    expect((await deploys())[0]).toMatchObject({ state: 'online' });

    vi.spyOn(directBuildDeployService, 'failDeploy').mockRejectedValue(new Error('down'));
    await expect(trigger.settleDeadRun({ jobId: DIRECT_DEPLOY_JOB_ID }, payload)).rejects.toThrow(
      'down',
    );
  });
});

describe('the in-transaction door', () => {
  it('refuses a payload that names no workspace', async () => {
    const prepared = await sendEventModule.prepareEventInTransaction(DIRECT_DEPLOY_JOB_ID);
    await expect(
      withWorkspaceServiceContext(app.workspaceId, (tx) =>
        sendEventModule.dispatchEventInTransaction(tx, prepared, { workspaceId: '' } as never),
      ),
    ).rejects.toThrow(/explicit workspaceId/);
  });

  it('takes only a literal savepoint name', async () => {
    await expect(
      withWorkspaceServiceContext(app.workspaceId, (tx) =>
        withSavepoint(tx, 'a; drop table x' as never, async () => 1),
      ),
    ).rejects.toThrow(/savepoint/);
  });
});
