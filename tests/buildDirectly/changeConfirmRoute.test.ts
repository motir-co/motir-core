// MOTIR-13582 — the confirm of a Change summary, through the real POST handler against
// real Postgres: each refusal's status and body and what it leaves behind, the one change
// record and the one change job of a success, and the race two confirms run. The session,
// the credit read, GitHub, the container boot and the queue send are the only stubs.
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
    const { seen, mode } = await import('../generationJob/jobFixtures');
    if (mode.sendFails) throw new Error('the queue is down');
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
  readDefaultBranchHeadSha: async () => {
    const { mode } = await import('../generationJob/jobFixtures');
    if (mode.head instanceof Error) throw mode.head;
    return mode.head;
  },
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

import { POST } from '@/app/api/apps/change/confirm/route';
import { POST as RETRY } from '@/app/api/apps/change/retry/route';
import { GET as readThread } from '@/app/api/apps/change/route';
import { db } from '@/lib/db';
import type {
  DirectChangeStartedDto,
  DirectChangeThreadReadDto,
} from '@/lib/dto/directChangeThread';
import { ENVIRONMENT_CONFIG_KEY_ENV } from '@/lib/environmentConfig/crypto';
import { GENERATION_ENV } from '@/lib/generationJob/vocabulary';
import { ProjectAccessDeniedError } from '@/lib/projects/errors';
import { billingService } from '@/lib/services/billingService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectsService } from '@/lib/services/projectsService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { installServiceSpies, mode, resetSeams, seen } from '../generationJob/jobFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { seedBuildProject, type BuildOwner } from './buildProgressFixtures';
import {
  addMember,
  APP_KEY,
  buildApp,
  countWrites,
  seedChange,
  TAKEN_DOWN,
  writeSummary,
  writeTurns,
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
const confirm = (body: unknown, raw = false) =>
  POST(
    new Request('http://x/api/apps/change/confirm', {
      method: 'POST',
      body: raw ? (body as string) : JSON.stringify(body),
    }),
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

describe('a confirmed Change summary', () => {
  it('writes ONE change record and starts ONE change job, and answers both ids', async () => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app, 'Add a due date to every invoice.');
    const before = await countWrites();

    const res = await confirm({ summaryTurnId, projectId: app.projectId });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const body = (await res.json()) as DirectChangeStartedDto;

    const [record] = await changes();
    expect(await changes()).toHaveLength(1);
    expect(record).toMatchObject({
      id: body.changeId,
      generationJobId: body.jobId,
      requestedByUserId: app.ownerId,
      changeText: 'Add a due date to every invoice.',
      hostingUseCase: 'internal_tool',
      projectRepositoryId: app.repositoryId,
      outcome: null,
      creditsSpent: null,
    });
    const job = await adminDb.generationJob.findUniqueOrThrow({ where: { id: body.jobId } });
    expect(job).toMatchObject({ mode: 'change', projectRepositoryId: app.repositoryId });
    expect(await countWrites()).toEqual({
      ...before,
      changes: before.changes + 1,
      changeJobs: before.changeJobs + 1,
    });
    // One container boot, handed the app's own stored key at admission and nowhere else.
    expect(seen.boots).toHaveLength(1);
    expect(seen.boots[0]!.admissionEnv?.[GENERATION_ENV.gatewayToken]).toBe(APP_KEY);
    expect(JSON.stringify(body)).not.toContain(APP_KEY);
    expect(JSON.stringify(record)).not.toContain(APP_KEY);
    expect(JSON.stringify(job)).not.toContain(APP_KEY);
  });

  it('confirms against the active project when the body carries only the summary turn', async () => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app);
    const res = await confirm({ summaryTurnId });
    expect(res.status).toBe(200);
    expect(await adminDb.directChange.count()).toBe(1);
  });

  it('refuses a second confirm while the change runs, returning the running one', async () => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app);
    const first = (await (await confirm({ summaryTurnId })).json()) as DirectChangeStartedDto;

    const second = await confirm({ summaryTurnId });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      code: 'change_already_running',
      runningChange: { changeId: first.changeId, jobId: first.jobId },
    });
    expect(await adminDb.directChange.count()).toBe(1);
    expect(seen.boots).toHaveLength(1);
  });

  it('starts one job for two confirms that race, and leaves the loser’s record refused', async () => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app);
    const answers = await Promise.all([confirm({ summaryTurnId }), confirm({ summaryTurnId })]);
    const statuses = answers.map((res) => res.status).sort();
    expect(statuses).toEqual([200, 409]);
    const won = (await answers.find((res) => res.status === 200)!.json()) as DirectChangeStartedDto;
    const lost = (await answers.find((res) => res.status === 409)!.json()) as {
      code: string;
      runningChange: { changeId: string; jobId: string };
    };
    expect(lost.code).toBe('change_already_running');
    expect(lost.runningChange).toMatchObject({ changeId: won.changeId, jobId: won.jobId });
    expect(await adminDb.generationJob.count({ where: { mode: 'change' } })).toBe(1);
    // No confirmed record is left with no job: any second record is a refused one.
    for (const record of await changes()) {
      if (record.id === won.changeId) continue;
      expect(record).toMatchObject({
        outcome: 'refused',
        refusalCode: 'change_already_running',
        generationJobId: null,
      });
    }
  });

  it('leaves the record failed, never confirmed with no job, when the start cannot run', async () => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app);
    mode.head = new Error('GitHub is down');
    await expect(confirm({ summaryTurnId })).rejects.toThrow('GitHub is down');
    expect(await changes()).toMatchObject([
      { outcome: 'failed', generationJobId: null, creditsSpent: 0 },
    ]);
    expect(seen.boots).toHaveLength(0);
  });
});

describe('a confirm that is refused', () => {
  const expectNothingWritten = async (before: Awaited<ReturnType<typeof countWrites>>) => {
    expect(await countWrites()).toEqual(before);
    expect(seen.boots).toHaveLength(0);
  };

  it('answers 403 to a member without the deploy permission, before the thread is read', async () => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app);
    const before = await countWrites();
    await signIn(await addMember(owner));
    const res = await confirm({ summaryTurnId });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ permission: 'app:deploy' });
    await expectNothingWritten(before);
  });

  it('answers 404 with no active project, for a foreign project id and for a project the caller cannot browse', async () => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app);
    const before = await countWrites();

    expect((await confirm({ summaryTurnId, projectId: plain.projectId })).status).toBe(404);

    const browse = vi
      .spyOn(projectAccessService, 'assertCanBrowse')
      .mockRejectedValue(new ProjectAccessDeniedError(app.projectId, 'browse'));
    expect((await confirm({ summaryTurnId })).status).toBe(404);
    browse.mockRestore();

    vi.spyOn(projectsService, 'getActiveProject').mockResolvedValue(null);
    const none = await confirm({ summaryTurnId });
    expect(none.status).toBe(404);
    expect(await none.json()).toMatchObject({ code: 'NO_ACTIVE_PROJECT' });
    await expectNothingWritten(before);
  });

  it.each([
    ['a body that is not JSON', '{', true],
    ['no summary turn', { projectId: 'p' }, false],
    ['a summary turn that is not a string', { summaryTurnId: 4 }, false],
    ['a project id that is not a string', { summaryTurnId: 't', projectId: 4 }, false],
    ['a null body', null, false],
  ])('answers 400 for %s', async (_name, body, raw) => {
    expect((await confirm(body, raw)).status).toBe(400);
  });

  it('answers 409 for a project that was not built directly', async () => {
    await signIn(plain.ownerId, plain.projectId);
    const before = await countWrites();
    const res = await confirm({ summaryTurnId: 'turn' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'change_not_build_directly' });
    await expectNothingWritten(before);
  });

  it.each([
    ['names no first-build job', { job: false }],
    ['has a first build still running', { status: 'running' as const }],
    ['has a first build that failed', { status: 'failed' as const }],
  ])('answers 409 for an app whose build record %s', async (_name, options) => {
    app = await buildApp(owner, options);
    const summaryTurnId = await writeSummary(app);
    const before = await countWrites();
    const res = await confirm({ summaryTurnId });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'change_first_build_not_succeeded' });
    await expectNothingWritten(before);
  });

  it('answers 409 with the running change while one is being written', async () => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app);
    const running = await seedChange(app, 'running');
    const before = await countWrites();
    const res = await confirm({ summaryTurnId });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'change_already_running',
      runningChange: {
        changeId: running.changeRecordId,
        jobId: running.jobId,
        jobStatus: 'running',
      },
    });
    await expectNothingWritten(before);
  });

  it.each(TAKEN_DOWN)('answers 409 for an app that %s', async (_name, data) => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app);
    await adminDb.buildRecord.updateMany({ data });
    const before = await countWrites();
    const res = await confirm({ summaryTurnId });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'change_app_expired' });
    await expectNothingWritten(before);
    expect(billingService.getAiAccessForContext).not.toHaveBeenCalled();
  });

  it('answers 409 for a summary the thread has moved past, and for a turn that is no summary', async () => {
    app = await buildApp(owner);
    const stale = await writeSummary(app);
    const [question] = await writeTurns(app, [
      { role: 'assistant', kind: 'clarifying_question', text: 'Which date?' },
    ]);
    const before = await countWrites();
    for (const summaryTurnId of [stale, question!, 'no-such-turn']) {
      const res = await confirm({ summaryTurnId });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'change_summary_not_current' });
    }
    const [refusal] = await writeTurns(app, [
      { role: 'assistant', kind: 'change_scope_refusal', text: 'That is outside the app.' },
    ]);
    expect((await confirm({ summaryTurnId: refusal })).status).toBe(409);
    // A newer summary is the one that can be confirmed; the person's later message ends that.
    const current = await writeSummary(app, 'Add a due date and a fee.');
    const [later] = await writeTurns(app, [{ role: 'user', kind: 'message', text: 'Wait.' }]);
    expect((await confirm({ summaryTurnId: current })).status).toBe(409);
    expect((await confirm({ summaryTurnId: later })).status).toBe(409);
    expect(await countWrites()).toEqual({ ...before, turns: before.turns + 4 });
    expect(seen.boots).toHaveLength(0);
  });

  it('refuses a summary whose change was already written, and confirms one whose change failed', async () => {
    app = await buildApp(owner);
    // An older change that succeeded does not end a summary written after it.
    await seedChange(app, 'succeeded', 'An earlier change.');
    const summaryTurnId = await writeSummary(app);
    const readable = async () => {
      const res = await readThread(
        new Request(`http://x/api/apps/change?projectId=${app.projectId}`),
      );
      return ((await res.json()) as DirectChangeThreadReadDto).confirmableSummaryTurnId;
    };
    expect(await readable()).toBe(summaryTurnId);
    await signIn(await addMember(owner));
    expect(await readable()).toBeNull();
    await signIn(owner.ownerId);

    await seedChange(app, 'failed');
    expect(await readable()).toBe(summaryTurnId);
    const again = await confirm({ summaryTurnId });
    expect(again.status).toBe(200);
    const { jobId } = (await again.json()) as DirectChangeStartedDto;
    expect(await readable()).toBeNull();

    await adminDb.generationJob.update({
      where: { id: jobId },
      data: { status: 'succeeded', endedAt: new Date() },
    });
    expect(await readable()).toBeNull();
    const before = await countWrites();
    const res = await confirm({ summaryTurnId });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'change_summary_not_current' });
    expect(await countWrites()).toEqual(before);
    expect(seen.boots).toHaveLength(1);
  });

  it('keeps a summary confirmable when the retry of an older change succeeded after it', async () => {
    app = await buildApp(owner);
    const older = await seedChange(app, 'failed', 'Add a fee.');
    const summaryTurnId = await writeSummary(app, 'Add a due date to every invoice.');
    const retried = await RETRY(
      new Request('http://x/api/apps/change/retry', {
        method: 'POST',
        body: JSON.stringify({ changeJobId: older.jobId, projectId: app.projectId }),
      }),
    );
    expect(retried.status).toBe(200);
    const { jobId } = (await retried.json()) as DirectChangeStartedDto;
    await adminDb.generationJob.update({
      where: { id: jobId },
      data: { status: 'succeeded', endedAt: new Date() },
    });

    const thread = await readThread(
      new Request(`http://x/api/apps/change?projectId=${app.projectId}`),
    );
    expect(await thread.json()).toMatchObject({ confirmableSummaryTurnId: summaryTurnId });
    expect((await confirm({ summaryTurnId })).status).toBe(200);
    expect((await changes()).map((record) => record.changeText)).toEqual([
      'Add a fee.',
      'Add a fee.',
      'Add a due date to every invoice.',
    ]);
  });

  it('answers 409 for an app with no thread at all', async () => {
    app = await buildApp(owner);
    const res = await confirm({ summaryTurnId: 'turn' });
    expect(await res.json()).toMatchObject({ code: 'change_summary_not_current' });
  });

  it.each([
    ['budget_exhausted', true],
    ['no_credit', false],
  ])('answers 402 %s and records ONE refused request', async (code, hasPaidAiPlan) => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app, 'Add a due date to every invoice.');
    Object.assign(access, { balance: 0, hasPaidAiPlan });
    const before = await countWrites();
    const res = await confirm({ summaryTurnId });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code });
    expect(await changes()).toMatchObject([
      {
        outcome: 'refused',
        refusalCode: code,
        generationJobId: null,
        changeText: 'Add a due date to every invoice.',
        requestedByUserId: app.ownerId,
      },
    ]);
    expect(await countWrites()).toEqual({ ...before, changes: before.changes + 1 });
    expect(seen.boots).toHaveLength(0);
  });

  it('starts a change for a workspace the credit rule does not apply to', async () => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app);
    Object.assign(access, { applicable: false, balance: 0 });
    expect((await confirm({ summaryTurnId })).status).toBe(200);
  });

  it('answers 503 and starts nothing when the credit standing cannot be read', async () => {
    app = await buildApp(owner);
    const summaryTurnId = await writeSummary(app);
    vi.mocked(billingService.getAiAccessForContext).mockRejectedValue(new Error('billing down'));
    const before = await countWrites();
    const res = await confirm({ summaryTurnId });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'credit_standing_unreadable' });
    await expectNothingWritten(before);
  });

  it('answers 409 and writes nothing for an app that holds no stored key', async () => {
    app = await buildApp(owner, { key: false });
    const summaryTurnId = await writeSummary(app);
    const before = await countWrites();
    const res = await confirm({ summaryTurnId });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'gateway_key_unavailable' });
    await expectNothingWritten(before);
  });
});
