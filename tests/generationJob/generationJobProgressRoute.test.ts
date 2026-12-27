// MOTIR-13275 — `GET /api/generation-jobs/[id]/progress` through the real handler and
// real Postgres. Only the session read is stubbed; `next/headers` has no request here, so
// it answers an empty one and the active project resolves for real.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({
  current: null as { user: { id: string; email: string; name: string } } | null,
}));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: async () => session.current,
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

import { GET } from '@/app/api/generation-jobs/[id]/progress/route';
import { db } from '@/lib/db';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectAccessData } from '@/tests/helpers/projectAccess';
import { countRows, seedBuild, seedEvents, seedJob } from '../buildDirectly/buildProgressFixtures';
import { createTestProject } from '../fixtures/projectFixtures';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

let fx: WorkItemFixture;

beforeEach(async () => {
  await truncateAuthTables();
  fx = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId: fx.ownerId, workspaceId: fx.workspaceId } },
    data: { activeProjectId: fx.projectId },
  });
  signIn(fx.ownerId);
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

function signIn(id: string) {
  session.current = { user: { id, email: 'reader@example.com', name: 'Reader' } };
}

const get = (id: string) =>
  GET(new Request(`https://motir.test/api/generation-jobs/${id}/progress`), {
    params: Promise.resolve({ id }),
  });

describe('GET /api/generation-jobs/[id]/progress', () => {
  it("answers the reading for the active project's job, uncached, and writes nothing", async () => {
    const jobId = await seedJob(fx, { status: 'running', startedAt: new Date() });
    const buildRecordId = await seedBuild(fx, { generationJobId: jobId });
    await seedEvents(fx, jobId, [{ stage: 'reading_idea' }, { stage: 'designing_domain' }]);
    const before = await countRows();

    const response = await get(jobId);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toMatchObject({
      jobId,
      status: 'running',
      state: 'running',
      currentStage: 'designing_domain',
      events: [{ stage: 'reading_idea' }, { stage: 'designing_domain' }],
      buildRecordId,
    });
    expect(await countRows()).toEqual(before);
  });

  it('answers the change run reading for a change-mode job, and writes nothing', async () => {
    const jobId = await seedJob(fx, { status: 'running', startedAt: new Date(), mode: 'change' });
    await seedEvents(fx, jobId, [{ stage: 'change_entities_schema' }, { stage: 'change_screens' }]);
    const before = await countRows();

    const response = await get(jobId);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const body = await response.json();
    expect(body).toMatchObject({
      mode: 'change',
      jobId,
      status: 'running',
      state: 'running',
      currentStage: 'change_screens',
      failingStage: null,
      events: [{ stage: 'change_entities_schema' }, { stage: 'change_screens' }],
      deploy: null,
      creditsSpent: null,
      canRetryDeploy: false,
      canRetryChange: false,
    });
    expect(body).not.toHaveProperty('buildRecordId');
    expect(await countRows()).toEqual(before);
  });

  it('keeps the first build reading free of the change discriminator', async () => {
    const jobId = await seedJob(fx, { status: 'running', startedAt: new Date() });
    const body = await (await get(jobId)).json();
    expect(body).not.toHaveProperty('mode');
    expect(body).toHaveProperty('buildRecordId');
  });

  it('answers one 404 for a job of another project and a job that does not exist', async () => {
    const other = await createTestProject({
      workspaceId: fx.workspaceId,
      actorUserId: fx.ownerId,
      identifier: 'SIB',
    });
    const foreignJob = await seedJob({ ...fx, projectId: other.id });
    const bodies = [];
    for (const id of [foreignJob, 'no-such-job']) {
      const response = await get(id);
      expect(response.status).toBe(404);
      bodies.push(await response.json());
    }
    expect(bodies[0]).toMatchObject({ code: 'GENERATION_JOB_NOT_FOUND' });
    expect(bodies[1]).toEqual(bodies[0]);
  });

  it('answers 404 for a caller with no active project', async () => {
    const jobId = await seedJob(fx);
    await adminDb.project.update({
      where: { id: fx.projectId },
      data: projectAccessData('members'),
    });
    const outsider = await usersService.createUser({
      email: 'outsider@example.com',
      password: 'hunter2hunter2',
      name: 'Outsider',
    });
    await workspacesService.addMember({ userId: outsider.id, workspaceId: fx.workspaceId });
    signIn(outsider.id);

    const response = await get(jobId);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'NO_ACTIVE_PROJECT' });
  });

  it('answers the same 404 when access is lost after the project resolved, and rethrows the rest', async () => {
    const jobId = await seedJob(fx);
    const gate = vi.spyOn(projectAccessService, 'assertCanBrowse');
    gate.mockRejectedValueOnce(new ProjectNotFoundError(fx.projectId));
    const response = await get(jobId);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'NO_ACTIVE_PROJECT' });
    gate.mockRejectedValueOnce(new Error('db down'));
    await expect(get(jobId)).rejects.toThrow('db down');
    gate.mockRestore();
  });

  it('answers the shipped unauthenticated response with no session', async () => {
    const jobId = await seedJob(fx);
    session.current = null;
    expect((await get(jobId)).status).toBe(401);
  });
});
