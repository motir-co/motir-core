// MOTIR-13582 — the retry of a change whose job failed, through the real POST handler
// against real Postgres: the new record and job of a retry, and each refusal with what it
// leaves behind. The session, the credit read, GitHub, the container boot and the queue
// send are the only stubs.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ userId: '' }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: async () => ({ user: { id: session.userId, email: 'r@example.com', name: 'R' } }),
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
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
  mintRepositoryCredential: async () => ({
    repository: 'acme/app',
    token: 'ghs_write',
    expiresAt: new Date(Date.now() + 3600_000),
    author: { name: 'bot', email: 'bot@example.test' },
  }),
  readDefaultBranchHeadSha: async () => 'a'.repeat(40),
  revokeRepositoryCredential: async () => true,
}));
vi.mock('@/lib/orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestrator')>()),
  hostedAgentFleetConfig: () => ({ image: 'img@sha256:abc', region: 'iad' }),
}));
vi.mock('@/lib/gateway/runKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/runKeyClient')>()),
  gatewayRunUrl: () => 'https://gateway.test',
}));

import { POST } from '@/app/api/apps/change/retry/route';
import { db } from '@/lib/db';
import type { DirectChangeStartedDto } from '@/lib/dto/directChangeThread';
import { ENVIRONMENT_CONFIG_KEY_ENV } from '@/lib/environmentConfig/crypto';
import { billingService } from '@/lib/services/billingService';
import { projectsService } from '@/lib/services/projectsService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { installServiceSpies, resetSeams, seen } from '../generationJob/jobFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { seedBuildProject, type BuildOwner } from './buildProgressFixtures';
import {
  addMember,
  buildApp,
  countWrites,
  seedChange,
  TAKEN_DOWN,
  type BuiltApp,
} from './changeStartFixtures';

const access = { applicable: true, balance: 10, hasPaidAiPlan: true };
const savedKey = process.env[ENVIRONMENT_CONFIG_KEY_ENV];
let plain: BuildOwner;
let owner: BuildOwner;
let app: BuiltApp;

const signIn = async (userId: string, projectId = owner.projectId) => {
  session.userId = userId;
  await projectsService.setActiveProject({ userId, workspaceId: owner.workspaceId, projectId });
};
const retry = (body: unknown) =>
  POST(
    new Request('http://x/api/apps/change/retry', { method: 'POST', body: JSON.stringify(body) }),
  );
const changes = () => adminDb.directChange.findMany({ orderBy: { createdAt: 'asc' } });

beforeEach(async () => {
  await truncateAuthTables();
  vi.restoreAllMocks();
  process.env[ENVIRONMENT_CONFIG_KEY_ENV] = 'd'.repeat(64);
  resetSeams();
  installServiceSpies();
  plain = await makeWorkItemFixture({ name: 'Acme', identifier: 'REG' });
  owner = await seedBuildProject(plain, 'BLD');
  await signIn(owner.ownerId);
  Object.assign(access, { applicable: true, balance: 10, hasPaidAiPlan: true });
  vi.spyOn(billingService, 'getAiAccessForContext').mockImplementation(
    async () => ({ ...access }) as never,
  );
});
afterEach(() => {
  if (savedKey === undefined) delete process.env[ENVIRONMENT_CONFIG_KEY_ENV];
  else process.env[ENVIRONMENT_CONFIG_KEY_ENV] = savedKey;
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('the retry of a failed change', () => {
  it.each(TAKEN_DOWN)('refuses an app that %s, before the credit read', async (_name, data) => {
    app = await buildApp(owner);
    const failed = await seedChange(app, 'failed', 'Add a fee to every invoice.');
    await adminDb.buildRecord.updateMany({ data });
    const before = await countWrites();
    const res = await retry({ changeJobId: failed.jobId });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'change_app_expired' });
    expect(await countWrites()).toEqual(before);
    expect(billingService.getAiAccessForContext).not.toHaveBeenCalled();
    expect(seen.boots).toHaveLength(0);
  });

  it('writes a NEW record with the failed change’s text and starts ONE new job', async () => {
    app = await buildApp(owner);
    const failed = await seedChange(app, 'failed', 'Add a fee to every invoice.');
    const retrier = await addMember(owner);
    await adminDb.workspaceMembership.updateMany({
      where: { userId: retrier },
      data: { workspaceRole: 'manager' },
    });
    await signIn(retrier);
    const before = await countWrites();

    const res = await retry({ changeJobId: failed.jobId, projectId: app.projectId });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const body = (await res.json()) as DirectChangeStartedDto;
    expect(body.changeId).not.toBe(failed.changeRecordId);
    expect(body.jobId).not.toBe(failed.jobId);

    const [old, fresh] = await changes();
    expect(old).toMatchObject({ id: failed.changeRecordId, outcome: 'failed' });
    expect(fresh).toMatchObject({
      id: body.changeId,
      generationJobId: body.jobId,
      changeText: 'Add a fee to every invoice.',
      requestedByUserId: retrier,
      outcome: null,
    });
    expect(await countWrites()).toEqual({
      ...before,
      changes: before.changes + 1,
      changeJobs: before.changeJobs + 1,
    });
    expect(seen.boots).toHaveLength(1);
  });

  it('retries against the active project when the body carries only the job', async () => {
    app = await buildApp(owner);
    const failed = await seedChange(app, 'failed');
    expect((await retry({ changeJobId: failed.jobId })).status).toBe(200);
  });

  it('starts one job for two retries that race', async () => {
    app = await buildApp(owner);
    const failed = await seedChange(app, 'failed');
    const answers = await Promise.all([
      retry({ changeJobId: failed.jobId }),
      retry({ changeJobId: failed.jobId }),
    ]);
    expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(await adminDb.generationJob.count({ where: { mode: 'change' } })).toBe(2);
    expect((await changes()).filter((record) => record.outcome === null)).toHaveLength(1);
  });
});

describe('a retry that is refused', () => {
  const refusedWith = async (changeJobId: unknown, status: number, code?: string) => {
    const before = await countWrites();
    const res = await retry({ changeJobId });
    expect(res.status).toBe(status);
    if (code) expect(await res.json()).toMatchObject({ code });
    expect(await countWrites()).toEqual(before);
    expect(seen.boots).toHaveLength(0);
  };

  it('answers 400 for a missing or non-string job', async () => {
    await refusedWith(undefined, 400);
    await refusedWith(7, 400);
  });

  it.each([
    ['succeeded', 'succeeded' as const],
    ['was stopped for no credit', 'stopped_for_no_credit' as const],
  ])('answers 409 for a change whose job %s', async (_name, status) => {
    app = await buildApp(owner);
    const change = await seedChange(app, status);
    await refusedWith(change.jobId, 409, 'change_not_retryable');
  });

  it('answers 409 for a job that is not the app’s current change’s job', async () => {
    app = await buildApp(owner);
    const older = await seedChange(app, 'failed');
    await adminDb.directChange.update({
      where: { id: older.changeRecordId },
      data: { createdAt: new Date(Date.now() - 60_000) },
    });
    await seedChange(app, 'failed');
    await refusedWith(older.jobId, 409, 'change_not_retryable');
    await refusedWith(app.firstBuildJobId, 409, 'change_not_retryable');
    await refusedWith('no-such-job', 409, 'change_not_retryable');
  });

  it('answers 409 for an app that has never had a change', async () => {
    app = await buildApp(owner);
    await refusedWith('job', 409, 'change_not_retryable');
  });

  it('answers 409 with the running change while one is being written', async () => {
    app = await buildApp(owner);
    const failed = await seedChange(app, 'failed');
    await adminDb.directChange.update({
      where: { id: failed.changeRecordId },
      data: { createdAt: new Date(Date.now() - 60_000) },
    });
    await seedChange(app, 'running');
    await refusedWith(failed.jobId, 409, 'change_already_running');
  });

  it('refuses a caller without the deploy permission and a project of another kind', async () => {
    app = await buildApp(owner);
    const failed = await seedChange(app, 'failed');
    await signIn(await addMember(owner));
    await refusedWith(failed.jobId, 403);
    await signIn(plain.ownerId, plain.projectId);
    await refusedWith(failed.jobId, 409, 'change_not_build_directly');
  });

  it('answers 404 for a project id that is not the active project', async () => {
    app = await buildApp(owner);
    const failed = await seedChange(app, 'failed');
    const res = await retry({ changeJobId: failed.jobId, projectId: plain.projectId });
    expect(res.status).toBe(404);
  });

  it('answers 402 and records ONE refused request when there is no credit', async () => {
    app = await buildApp(owner);
    const failed = await seedChange(app, 'failed', 'Add a fee.');
    Object.assign(access, { balance: 0, hasPaidAiPlan: false });
    const res = await retry({ changeJobId: failed.jobId });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: 'no_credit' });
    expect((await changes()).at(-1)).toMatchObject({
      outcome: 'refused',
      refusalCode: 'no_credit',
      changeText: 'Add a fee.',
    });
    Object.assign(access, { hasPaidAiPlan: true });
    expect(await (await retry({ changeJobId: failed.jobId })).json()).toMatchObject({
      code: 'budget_exhausted',
    });
    expect(seen.boots).toHaveLength(0);
  });

  it('answers 503 for an unreadable standing and 409 for a missing key', async () => {
    app = await buildApp(owner, { key: false });
    const failed = await seedChange(app, 'failed');
    await refusedWith(failed.jobId, 409, 'gateway_key_unavailable');
    vi.mocked(billingService.getAiAccessForContext).mockRejectedValue(new Error('down'));
    await refusedWith(failed.jobId, 503, 'credit_standing_unreadable');
  });
});
