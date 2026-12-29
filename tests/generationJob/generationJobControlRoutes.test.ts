// MOTIR-13750 — `POST /api/generation-jobs/[id]/stop` and `/check-in` through the real
// handlers and real Postgres. The session is stubbed, and so is the resume itself: it boots
// a container, which `generationJobControl.test.ts` covers.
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

import { POST as checkIn } from '@/app/api/generation-jobs/[id]/check-in/route';
import { POST as stop } from '@/app/api/generation-jobs/[id]/stop/route';
import { db } from '@/lib/db';
import { BuildControlError } from '@/lib/generationJob/errors';
import { ProjectAccessDeniedError, ProjectNotFoundError } from '@/lib/projects/errors';
import { generationJobService } from '@/lib/services/generationJobService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { seedJob } from '../buildDirectly/buildProgressFixtures';
import { addMember } from '../buildDirectly/changeStartFixtures';
import { createTestProject } from '../fixtures/projectFixtures';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { projectAccessData } from '../helpers/projectAccess';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

let fx: WorkItemFixture;

const signIn = (id: string) => {
  session.current = { user: { id, email: 'reader@example.com', name: 'Reader' } };
};
const request = (body?: string) => new Request('https://motir.test/x', { method: 'POST', body });
const at = (id: string) => ({ params: Promise.resolve({ id }) });

/** Both doors, each with a body it takes. */
const DOORS = [
  ['stop', (id: string) => stop(request(), at(id))],
  ['check-in', (id: string) => checkIn(request('{"answer":"keep_building"}'), at(id))],
] as const;

beforeEach(async () => {
  vi.restoreAllMocks();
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

const row = (id: string) => adminDb.generationJob.findUniqueOrThrow({ where: { id } });
/** A refusal's status and body, held to the shape every refusal has. */
async function refusal(response: Response) {
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  const body = (await response.json()) as { code: string; error: string; permission?: string };
  expect(body.error).toBeTruthy();
  return { status: response.status, body };
}

describe('POST /api/generation-jobs/[id]/stop', () => {
  it.each(['first_build', 'change'] as const)(
    'records the stop of a running %s job, uncached, and says only that it was taken',
    async (mode) => {
      const operation = vi.spyOn(generationJobService, 'requestStop');
      const id = await seedJob(fx, { status: 'running', startedAt: new Date(), mode });
      const response = await stop(request(), at(id));
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toEqual({ accepted: true });
      expect(operation.mock.calls).toEqual([
        [
          { generationJobId: id, projectId: fx.projectId },
          { userId: fx.ownerId, workspaceId: fx.workspaceId },
        ],
      ]);
      expect(await row(id)).toMatchObject({
        status: 'running',
        stopRequestedByUserId: fx.ownerId,
      });
    },
  );

  it('answers a repeat the same and keeps the first request', async () => {
    const id = await seedJob(fx, { status: 'running', startedAt: new Date() });
    await stop(request(), at(id));
    const { stopRequestedAt } = await row(id);
    expect((await stop(request(), at(id))).status).toBe(200);
    expect((await row(id)).stopRequestedAt).toEqual(stopRequestedAt);
  });

  it.each(['succeeded', 'stopped', 'failed'] as const)('refuses a %s job', async (status) => {
    const id = await seedJob(fx, { status, startedAt: new Date(), endedAt: new Date() });
    expect(await refusal(await stop(request(), at(id)))).toMatchObject({
      status: 409,
      body: { code: 'job_not_running' },
    });
  });
});

describe('POST /api/generation-jobs/[id]/check-in', () => {
  it.each(['keep_building', 'finish_up'] as const)('hands %s to the job', async (answer) => {
    const operation = vi.spyOn(generationJobService, 'answerCheckIn').mockResolvedValue();
    const response = await checkIn(request(JSON.stringify({ answer })), at('job-1'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ accepted: true });
    expect(operation.mock.calls).toEqual([
      [
        { generationJobId: 'job-1', projectId: fx.projectId, answer },
        { userId: fx.ownerId, workspaceId: fx.workspaceId },
      ],
    ]);
  });

  it.each([
    ['no body', undefined],
    ['a body that is not JSON', 'keep_building'],
    ['null', 'null'],
    ['no answer', '{}'],
    ['another answer', '{"answer":"stop"}'],
    ['an answer that is not text', '{"answer":["keep_building"]}'],
  ])('refuses %s with 400 and reaches no job', async (_label, body) => {
    const operation = vi.spyOn(generationJobService, 'answerCheckIn');
    expect(await refusal(await checkIn(request(body), at('job-1')))).toMatchObject({
      status: 400,
      body: { code: 'BAD_REQUEST' },
    });
    expect(operation).not.toHaveBeenCalled();
  });

  it('refuses a job that has ended', async () => {
    const id = await seedJob(fx, { status: 'stopped', startedAt: new Date(), endedAt: new Date() });
    const [, answer] = DOORS[1];
    expect(await refusal(await answer(id))).toMatchObject({
      status: 409,
      body: { code: 'job_not_paused' },
    });
  });

  it('answers 409 when the build cannot start again', async () => {
    vi.spyOn(generationJobService, 'answerCheckIn').mockRejectedValue(
      new BuildControlError('check_in_unavailable', 'Not just now.'),
    );
    const [, answer] = DOORS[1];
    expect(await refusal(await answer('job-1'))).toEqual({
      status: 409,
      body: { code: 'check_in_unavailable', error: 'Not just now.' },
    });
  });
});

describe.each(DOORS)('the %s door', (_name, post) => {
  const operations = () => [
    vi.spyOn(generationJobService, 'requestStop'),
    vi.spyOn(generationJobService, 'answerCheckIn'),
  ];
  const untouched = (spies: ReturnType<typeof operations>) =>
    spies.forEach((spy) => expect(spy).not.toHaveBeenCalled());

  it('refuses a person who can only view the project, naming the key, and changes nothing', async () => {
    const id = await seedJob(fx, { status: 'running', startedAt: new Date() });
    signIn(await addMember(fx));
    const before = await row(id);
    expect(await refusal(await post(id))).toMatchObject({
      status: 403,
      body: { code: 'not_permitted', permission: 'app:deploy' },
    });
    expect(await row(id)).toEqual(before);
  });

  it("answers one 404 for another project's job, another workspace's and none", async () => {
    const sibling = await createTestProject({
      workspaceId: fx.workspaceId,
      actorUserId: fx.ownerId,
      identifier: 'SIB',
    });
    const elsewhere = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const answers = [];
    for (const id of [
      await seedJob({ ...fx, projectId: sibling.id }, { status: 'running' }),
      await seedJob(elsewhere, { status: 'running' }),
      'no-such-job',
    ]) {
      answers.push(await refusal(await post(id)));
    }
    expect(answers[0]).toMatchObject({ status: 404, body: { code: 'job_not_found' } });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it('turns a signed-out caller away before any project or job is read', async () => {
    session.current = null;
    const spies = operations();
    expect((await post('job-1')).status).toBe(401);
    untouched(spies);
  });

  it('answers 404 with no active project, or one the caller may not browse', async () => {
    const spies = operations();
    const none = { status: 404, body: { code: 'NO_ACTIVE_PROJECT' } };
    for (const denied of [
      new ProjectNotFoundError(fx.projectId),
      new ProjectAccessDeniedError(fx.projectId, 'browse'),
    ]) {
      vi.spyOn(projectAccessService, 'assertCanBrowse').mockRejectedValueOnce(denied);
      expect(await refusal(await post('job-1'))).toMatchObject(none);
    }
    // A member of the workspace whose only project is closed to them.
    await adminDb.project.update({
      where: { id: fx.projectId },
      data: projectAccessData('members'),
    });
    signIn(await addMember(fx));
    expect(await refusal(await post('job-1'))).toMatchObject(none);
    untouched(spies);
  });

  it('rethrows what the control did not refuse', async () => {
    operations().forEach((spy) => spy.mockRejectedValue(new Error('the database is down')));
    await expect(post('job-1')).rejects.toThrow('the database is down');
    vi.spyOn(projectAccessService, 'assertCanBrowse').mockRejectedValue(new Error('unreadable'));
    await expect(post('job-1')).rejects.toThrow('unreadable');
  });
});
