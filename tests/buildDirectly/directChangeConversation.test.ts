// MOTIR-13579 — the Change conversation's service and its two routes over real Postgres:
// the app's one thread, a person's turn sent as ONE `app_change_turn` job, Motir's reply
// landed once, and every refusal with what it leaves behind. The motir-ai client, the
// repository-file read, the credit read and the session are the only stubs.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ userId: '' }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: async () => ({ user: { id: session.userId, email: 'r@example.com', name: 'R' } }),
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('@/lib/ai/motirAiClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/motirAiClient')>()),
  submitJob: vi.fn(),
  getJob: vi.fn(),
}));
vi.mock('@/lib/services/codeContextService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/codeContextService')>()),
  resolveCodeContextState: vi.fn(),
}));

import { GET, POST } from '@/app/api/apps/change/route';
import { POST as SETTLE } from '@/app/api/apps/change/settle/route';
import { MotirAiOutOfCreditsError, MotirAiUnavailableError } from '@/lib/ai/errors';
import { getJob, submitJob } from '@/lib/ai/motirAiClient';
import { db } from '@/lib/db';
import type {
  DirectChangeSendDto,
  DirectChangeSettleDto,
  DirectChangeThreadReadDto,
} from '@/lib/dto/directChangeThread';
import { getActiveProject, type ProjectContext } from '@/lib/projects';
import { billingService } from '@/lib/services/billingService';
import { resolveCodeContextState } from '@/lib/services/codeContextService';
import { directChangeConversationService } from '@/lib/services/directChangeConversationService';
import { directChangeService } from '@/lib/services/directChangeService';
import { generationManifestService } from '@/lib/services/generationManifestService';
import { projectsService } from '@/lib/services/projectsService';
import { repoFileReadService } from '@/lib/services/repoFileReadService';
import { createTestUser } from '../fixtures/userFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { seedBuildProject, seedJob, writeLaunch, type BuildOwner } from './buildProgressFixtures';
import { TAKEN_DOWN } from './changeStartFixtures';

const CONTRACT = [
  '## Allowed',
  '```text',
  'features/**',
  '```',
  '## Off limits',
  '```text',
  'lib/auth/**',
  '```',
].join('\n');

const submit = vi.mocked(submitJob);
const job = vi.mocked(getJob);
const codeContext = vi.mocked(resolveCodeContextState);
const access = { applicable: true, balance: 10, hasPaidAiPlan: true };
let file: { outcome: string; text?: string };
let app: BuildOwner;
let plain: BuildOwner;
let repositoryId: string;
let jobs = 0;

const signIn = async (userId: string, projectId = app.projectId) => {
  session.userId = userId;
  await projectsService.setActiveProject({ userId, workspaceId: app.workspaceId, projectId });
};
const context = async (): Promise<ProjectContext> => (await getActiveProject())!;
const turns = () => adminDb.directChangeTurn.findMany({ orderBy: { seq: 'asc' } });
const changes = () => adminDb.directChange.findMany({ orderBy: { createdAt: 'asc' } });
const jobView = (status: string, appChangeTurn?: unknown) =>
  ({ status, result: appChangeTurn === undefined ? null : { appChangeTurn } }) as never;

async function addMember(workspaceRole: 'member' | 'manager' = 'member'): Promise<string> {
  const user = await createTestUser();
  await adminDb.workspaceMembership.create({
    data: { userId: user.id, workspaceId: app.workspaceId, workspaceRole },
  });
  return user.id;
}

/** A first build of the app, with its manifest when it succeeded. */
async function build(status: 'succeeded' | 'running' | 'failed' = 'succeeded', manifest = true) {
  const launch = await writeLaunch(app, { job: { status } });
  repositoryId = launch.repositoryId;
  if (manifest) {
    await generationManifestService.recordManifest({
      workspaceId: app.workspaceId,
      projectId: app.projectId,
      projectRepositoryId: repositoryId,
      hostingUseCase: 'internal_tool',
      entities: [{ id: 'ent_invoice', name: 'Invoice', filePath: 'features/invoices/model.ts' }],
      screens: [{ id: 'scr_list', name: 'Invoices', filePath: 'app/(authed)/(domain)/page.tsx' }],
    });
  }
}

/** A confirmed change of the app whose job has the given stored status. */
async function startChange(status: 'queued' | 'running' | 'succeeded') {
  const { changeRecordId } = await directChangeService.recordConfirmedChange({
    workspaceId: app.workspaceId,
    projectId: app.projectId,
    projectRepositoryId: repositoryId,
    requestedByUserId: app.ownerId,
    changeText: 'Add a due date.',
  });
  const jobId = await seedJob(app, { status, repositoryId, startedAt: new Date() });
  await directChangeService.attachChangeJob(changeRecordId, jobId, {
    workspaceId: app.workspaceId,
  });
  return { changeRecordId, jobId };
}

beforeEach(async () => {
  await truncateAuthTables();
  vi.restoreAllMocks();
  const base = await makeWorkItemFixture({ name: 'Acme', identifier: 'REG' });
  plain = base;
  app = await seedBuildProject(base, 'BLD');
  await signIn(app.ownerId);
  Object.assign(access, { applicable: true, balance: 10, hasPaidAiPlan: true });
  file = { outcome: 'found', text: CONTRACT };
  jobs = 0;
  submit.mockReset().mockImplementation(async () => ({ jobId: `job_${++jobs}` }) as never);
  job.mockReset().mockResolvedValue(jobView('running'));
  codeContext.mockReset().mockResolvedValue({ repos: [{ repoRef: 'acme/app' }] } as never);
  vi.spyOn(billingService, 'getAiAccessForContext').mockImplementation(
    async () => ({ ...access }) as never,
  );
  vi.spyOn(repoFileReadService, 'readFile').mockImplementation(async () => file as never);
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const send = async (input: { text?: string; turnId?: string }) =>
  directChangeConversationService.sendTurn(await context(), input);
const settle = async (jobId: string) =>
  directChangeConversationService.settleTurn(await context(), jobId);
const read = async () => directChangeConversationService.readThread(await context());

describe('sending a turn', () => {
  it('appends the person’s turn, submits ONE job with the app’s context and keeps the job id', async () => {
    await build();
    const sent = await send({ text: '  Add a due date to invoices.  ' });

    expect(sent.jobId).toBe('job_1');
    expect(sent.turn).toMatchObject({
      sequenceNumber: 1,
      role: 'user',
      kind: 'message',
      text: 'Add a due date to invoices.',
      jobId: 'job_1',
    });
    expect(await turns()).toMatchObject([{ id: sent.turn.id, seq: 1, jobId: 'job_1' }]);
    expect(await adminDb.directChangeThread.count()).toBe(1);

    expect(submit).toHaveBeenCalledTimes(1);
    const [kind, tenant, bag, actor, options] = submit.mock.calls[0]!;
    expect(kind).toBe('app_change_turn');
    expect(tenant).toMatchObject({
      workspaceId: app.workspaceId,
      projectId: app.projectId,
      projectKey: 'BLD',
    });
    expect(bag).toEqual({
      appChange: {
        hostingUseCase: 'internal_tool',
        manifest: {
          entities: [{ id: 'ent_invoice', name: 'Invoice', path: 'features/invoices/model.ts' }],
          screens: [{ id: 'scr_list', name: 'Invoices', path: 'app/(authed)/(domain)/page.tsx' }],
        },
        extensionPoints: { allowed: ['features/**'], offLimits: ['lib/auth/**'] },
        turns: [{ role: 'person', text: 'Add a due date to invoices.' }],
      },
    });
    expect(actor).toEqual({ userId: app.ownerId });
    expect(options?.idempotencyKey).toEqual(expect.any(String));
    expect(vi.mocked(repoFileReadService.readFile).mock.calls[0]!.slice(1)).toEqual([
      'acme/app',
      'EXTENSION_POINTS.md',
    ]);
    // Nothing is written toward the app's repository: no change, no job of its own.
    expect(await changes()).toEqual([]);
  });

  it('keeps one thread per app and sends the whole thread with a later turn', async () => {
    await build();
    const first = await send({ text: 'Add a due date.' });
    job.mockResolvedValue(
      jobView('succeeded', {
        kind: 'clarifying_question',
        questions: [{ text: 'Required?', suggestedAnswers: ['Yes', 'No'] }],
      }),
    );
    await settle(first.jobId);
    const second = await send({ text: 'Yes.' });

    expect(await adminDb.directChangeThread.count()).toBe(1);
    expect((await turns()).map((t) => [t.seq, t.role])).toEqual([
      [1, 'user'],
      [2, 'assistant'],
      [3, 'user'],
    ]);
    expect(second.turn.sequenceNumber).toBe(3);
    const bag = submit.mock.calls[1]![2] as { appChange: { turns: unknown[] } };
    expect(bag.appChange.turns).toEqual([
      { role: 'person', text: 'Add a due date.' },
      { role: 'motir', text: 'Required?' },
      { role: 'person', text: 'Yes.' },
    ]);
    expect(submit.mock.calls[1]![4]!.idempotencyKey).not.toBe(
      submit.mock.calls[0]![4]!.idempotencyKey,
    );
  });

  it('refuses a caller without app:deploy and writes nothing', async () => {
    await build();
    await signIn(await addMember());
    await expect(send({ text: 'Add a due date.' })).rejects.toMatchObject({
      permission: 'app:deploy',
    });
    expect(await turns()).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
  });

  it('refuses a project that is not build-directly', async () => {
    await signIn(app.ownerId, plain.projectId);
    await expect(send({ text: 'Add a due date.' })).rejects.toMatchObject({
      code: 'direct_change_not_build_directly',
    });
    await expect(read()).rejects.toMatchObject({ code: 'direct_change_not_build_directly' });
    await expect(settle('job_1')).rejects.toMatchObject({
      code: 'direct_change_not_build_directly',
    });
  });

  it.each([
    ['an empty turn', '   ', 'direct_change_empty_turn'],
    ['no text at all', undefined, 'direct_change_empty_turn'],
    ['a turn over the bound', 'x'.repeat(4001), 'direct_change_turn_too_long'],
  ])('refuses %s', async (_name, text, code) => {
    await build();
    await expect(send({ text })).rejects.toMatchObject({ code });
    expect(await turns()).toEqual([]);
  });

  it('refuses while the first build has not succeeded, or left no manifest', async () => {
    await expect(send({ text: 'Add.' })).rejects.toMatchObject({
      code: 'direct_change_first_build_pending',
    });
    await build('running');
    await expect(send({ text: 'Add.' })).rejects.toMatchObject({
      code: 'direct_change_first_build_pending',
    });
    await adminDb.generationJob.updateMany({ data: { status: 'failed' } });
    await expect(send({ text: 'Add.' })).rejects.toMatchObject({
      code: 'direct_change_first_build_pending',
    });
    await adminDb.generationJob.updateMany({ data: { status: 'succeeded' } });
    await adminDb.generationManifest.deleteMany();
    await expect(send({ text: 'Add.' })).rejects.toMatchObject({
      code: 'direct_change_first_build_pending',
    });
    expect(await adminDb.directChangeThread.count()).toBe(0);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(TAKEN_DOWN)(
    'refuses an app that %s before any AI call, and its thread can still be read',
    async (_name, data) => {
      await build();
      const { turn, jobId } = await send({ text: 'Add a due date.' });
      job.mockResolvedValue(jobView('succeeded', { kind: 'change_summary', summary: 'A date.' }));
      const landed = await settle(jobId);
      expect(landed).toMatchObject({ canSend: true, appExpired: false });
      expect(landed.confirmableSummaryTurnId).not.toBeNull();
      submit.mockClear();
      vi.mocked(billingService.getAiAccessForContext).mockClear();

      await adminDb.buildRecord.updateMany({ data });
      for (const input of [{ text: 'And a fee.' }, { turnId: turn.id }]) {
        await expect(send(input)).rejects.toMatchObject({ code: 'direct_change_app_expired' });
      }
      expect(submit).not.toHaveBeenCalled();
      expect(billingService.getAiAccessForContext).not.toHaveBeenCalled();
      expect(await changes()).toEqual([]);
      const view = await read();
      expect(view).toMatchObject({
        canSend: false,
        appExpired: true,
        confirmableSummaryTurnId: null,
      });
      expect(view.thread.turns).toHaveLength(2);
    },
  );

  it.each(['queued', 'running'] as const)(
    'refuses while a change is %s, naming it, and sends again once it has ended',
    async (status) => {
      await build();
      const { changeRecordId, jobId } = await startChange(status);
      await expect(send({ text: 'Another one.' })).rejects.toMatchObject({
        code: 'direct_change_already_running',
        running: {
          changeId: changeRecordId,
          jobId,
          jobStatus: status,
          changeText: 'Add a due date.',
        },
      });
      expect(await turns()).toEqual([]);
      expect((await read()).runningChange).toMatchObject({ jobId });

      await adminDb.generationJob.update({ where: { id: jobId }, data: { status: 'succeeded' } });
      expect((await read()).runningChange).toBeNull();
      expect((await send({ text: 'Another one.' })).jobId).toBe('job_1');
    },
  );

  it.each([
    ['a paid plan with nothing left', true, 0, 'budget_exhausted'],
    ['no paid plan and no credit', false, -2, 'no_credit'],
  ])('refuses %s, and records the refused request', async (_name, hasPaidAiPlan, balance, code) => {
    await build();
    Object.assign(access, { hasPaidAiPlan, balance });
    await expect(send({ text: 'Add a due date.' })).rejects.toMatchObject({ code });
    expect(await turns()).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
    expect(await changes()).toMatchObject([
      { changeText: 'Add a due date.', refusalCode: code, requestedByUserId: app.ownerId },
    ]);
  });

  it('does not meter where the paywall does not apply, and fails the send when the credit read fails', async () => {
    await build();
    Object.assign(access, { applicable: false, balance: 0 });
    expect((await send({ text: 'Add a due date.' })).jobId).toBe('job_1');

    vi.mocked(billingService.getAiAccessForContext).mockRejectedValueOnce(
      new Error('billing down'),
    );
    await expect(send({ text: 'And another.' })).rejects.toThrow('billing down');
    expect(await turns()).toHaveLength(1);
    expect(await changes()).toEqual([]);
  });

  it.each([
    ['no repository is connected', () => codeContext.mockResolvedValue({ repos: [] } as never)],
    [
      'two repositories are connected',
      () =>
        codeContext.mockResolvedValue({ repos: [{ repoRef: 'a/b' }, { repoRef: 'c/d' }] } as never),
    ],
    ['the file is missing', () => (file = { outcome: 'not_found' })],
    ['the file has no path lists', () => (file = { outcome: 'found', text: '# Nothing here' })],
  ])('refuses when the extension contract cannot be read: %s', async (_name, arrange) => {
    await build();
    arrange();
    await expect(send({ text: 'Add a due date.' })).rejects.toMatchObject({
      code: 'direct_change_boundary_unreadable',
    });
    expect(await turns()).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
  });

  it('withdraws the appended turn and records the refusal when the submit finds no credit', async () => {
    await build();
    submit.mockRejectedValueOnce(new MotirAiOutOfCreditsError('empty'));
    await expect(send({ text: 'Add a due date.' })).rejects.toMatchObject({ code: 'no_credit' });
    expect(await turns()).toEqual([]);
    expect(await changes()).toMatchObject([{ refusalCode: 'no_credit' }]);
  });

  it('leaves the turn standing, with no job id, when the submit fails another way', async () => {
    await build();
    submit.mockRejectedValueOnce(new MotirAiUnavailableError('down'));
    await expect(send({ text: 'Add a due date.' })).rejects.toBeInstanceOf(MotirAiUnavailableError);
    expect(await turns()).toMatchObject([{ seq: 1, jobId: null }]);
    expect(await changes()).toEqual([]);
  });
});

describe('re-running a turn', () => {
  it('submits a turn that never got a job, and appends nothing', async () => {
    await build();
    submit.mockRejectedValueOnce(new MotirAiUnavailableError('down'));
    await send({ text: 'Add a due date.' }).catch(() => undefined);
    const [standing] = await turns();

    const sent = await send({ turnId: standing!.id });
    expect(sent).toMatchObject({ jobId: 'job_1', turn: { id: standing!.id, jobId: 'job_1' } });
    expect(await turns()).toMatchObject([{ id: standing!.id, jobId: 'job_1' }]);
    expect(job).not.toHaveBeenCalled();
  });

  it.each(['queued', 'running', 'succeeded'])(
    'answers the standing job while it is %s',
    async (status) => {
      await build();
      const first = await send({ text: 'Add a due date.' });
      job.mockResolvedValue(jobView(status));
      expect(await send({ turnId: first.turn.id })).toMatchObject({ jobId: 'job_1' });
      expect(submit).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['failed', 'canceled'])('submits a new job once the old one %s', async (status) => {
    await build();
    const first = await send({ text: 'Add a due date.' });
    await send({ text: 'A later turn.' });
    job.mockResolvedValue(jobView(status));

    const again = await send({ turnId: first.turn.id });
    expect(again.jobId).toBe('job_3');
    expect((await turns()).map((t) => t.jobId)).toEqual(['job_3', 'job_2']);
    // The thread up to that turn, under a key that differs from the first submit's.
    const [, , bag, , options] = submit.mock.calls[2]!;
    expect((bag as { appChange: { turns: unknown[] } }).appChange.turns).toEqual([
      { role: 'person', text: 'Add a due date.' },
    ]);
    expect(options!.idempotencyKey).not.toBe(submit.mock.calls[0]![4]!.idempotencyKey);
  });

  it('keeps the standing turn when the re-run finds no credit', async () => {
    await build();
    const first = await send({ text: 'Add a due date.' });
    job.mockResolvedValue(jobView('failed'));
    submit.mockRejectedValueOnce(new MotirAiOutOfCreditsError('empty'));
    await expect(send({ turnId: first.turn.id })).rejects.toMatchObject({ code: 'no_credit' });
    expect(await turns()).toMatchObject([{ id: first.turn.id, jobId: 'job_1' }]);
    expect(await changes()).toMatchObject([{ refusalCode: 'no_credit' }]);
  });

  it('does not find a turn that is not a person turn of this app', async () => {
    await build();
    await expect(send({ turnId: 'nope' })).rejects.toMatchObject({
      code: 'direct_change_turn_not_found',
    });
    const first = await send({ text: 'Add a due date.' });
    job.mockResolvedValue(jobView('succeeded', { kind: 'change_summary', summary: 'A date.' }));
    await settle(first.jobId);
    const reply = (await turns())[1]!;
    await expect(send({ turnId: reply.id })).rejects.toMatchObject({
      code: 'direct_change_turn_not_found',
    });
  });
});

describe('settling a turn', () => {
  it('lands a clarifying question with its suggested answers', async () => {
    await build();
    const { jobId } = await send({ text: 'Add a due date.' });
    job.mockResolvedValue(
      jobView('succeeded', {
        kind: 'clarifying_question',
        questions: [
          { text: 'Required?', suggestedAnswers: ['Yes', 'No'] },
          { text: 'Where?', suggestedAnswers: [] },
        ],
      }),
    );
    const settled = await settle(jobId);
    expect(settled.outcome).toBe('landed');
    expect(settled.thread.turns[1]).toMatchObject({
      sequenceNumber: 2,
      role: 'assistant',
      kind: 'clarifying_question',
      text: 'Required?\nWhere?',
      questions: [
        { text: 'Required?', suggestedAnswers: ['Yes', 'No'] },
        { text: 'Where?', suggestedAnswers: [] },
      ],
      jobId,
    });
    expect(settled.canSend).toBe(true);
    expect(await changes()).toEqual([]);
  });

  it('lands a change summary and writes nothing else', async () => {
    await build();
    const { jobId } = await send({ text: 'Add a due date.' });
    job.mockResolvedValue(jobView('succeeded', { kind: 'change_summary', summary: 'A date.' }));
    expect((await settle(jobId)).thread.turns[1]).toMatchObject({
      kind: 'change_summary',
      text: 'A date.',
      questions: [],
      outOfScope: [],
    });
    expect(await changes()).toEqual([]);
    expect(await adminDb.generationJob.count()).toBe(1);
  });

  it('lands a scope refusal with its parts and records the refused request', async () => {
    await build();
    const { jobId } = await send({ text: 'Let people sign in with a passkey.' });
    job.mockResolvedValue(
      jobView('succeeded', {
        kind: 'change_scope_refusal',
        outOfScope: ['sign-in'],
        refusal: 'That changes sign-in.',
      }),
    );
    expect((await settle(jobId)).thread.turns[1]).toMatchObject({
      kind: 'change_scope_refusal',
      text: 'That changes sign-in.',
      outOfScope: ['sign-in'],
    });
    expect(await changes()).toMatchObject([
      {
        changeText: 'Let people sign in with a passkey.',
        refusalCode: 'change_scope_refusal',
        generationJobId: null,
      },
    ]);
  });

  it('records a refusal under the person who sent the turn, whoever’s page settles it', async () => {
    await build();
    const { jobId } = await send({ text: 'Let people sign in with a passkey.' });
    const second = await addMember('manager');
    await signIn(second);
    job.mockResolvedValue(
      jobView('succeeded', {
        kind: 'change_scope_refusal',
        outOfScope: ['sign-in'],
        refusal: 'That changes sign-in.',
      }),
    );
    expect((await settle(jobId)).outcome).toBe('landed');
    expect((await turns()).map((turn) => turn.authorUserId)).toEqual([app.ownerId, null]);
    expect(await changes()).toMatchObject([
      { requestedByUserId: app.ownerId, refusalCode: 'change_scope_refusal' },
    ]);
  });

  it('records a refused re-run of another person’s turn under that person', async () => {
    await build();
    const { jobId, turn } = await send({ text: 'Add a due date.' });
    job.mockResolvedValue(jobView('failed'));
    await signIn(await addMember('manager'));
    Object.assign(access, { balance: 0 });
    await expect(send({ turnId: turn.id })).rejects.toMatchObject({ code: 'budget_exhausted' });
    expect(jobId).toBe('job_1');
    expect(await changes()).toMatchObject([
      { requestedByUserId: app.ownerId, changeText: 'Add a due date.' },
    ]);
  });

  it('writes one reply however often, and from however many callers, it is settled', async () => {
    await build();
    const { jobId } = await send({ text: 'Let people sign in with a passkey.' });
    job.mockResolvedValue(
      jobView('succeeded', {
        kind: 'change_scope_refusal',
        outOfScope: ['sign-in'],
        refusal: 'That changes sign-in.',
      }),
    );
    const outcomes = (await Promise.all([settle(jobId), settle(jobId), settle(jobId)])).map(
      (s) => s.outcome,
    );
    expect(outcomes.filter((o) => o === 'landed')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'already_landed')).toHaveLength(2);
    expect((await settle(jobId)).outcome).toBe('already_landed');
    expect(await turns()).toHaveLength(2);
    expect(await changes()).toHaveLength(1);
  });

  it.each([
    ['queued', undefined, 'pending'],
    ['running', undefined, 'pending'],
    ['failed', undefined, 'failed'],
    ['canceled', undefined, 'failed'],
    ['succeeded', { kind: 'apology' }, 'failed'],
    ['succeeded', undefined, 'failed'],
  ])('appends nothing while the job is %s (%o): %s', async (status, result, outcome) => {
    await build();
    const { jobId } = await send({ text: 'Add a due date.' });
    job.mockResolvedValue(jobView(status, result));
    const settled = await settle(jobId);
    expect(settled.outcome).toBe(outcome);
    expect(settled.thread.turns).toHaveLength(1);
  });

  it('answers the thread as it stands for a job it never submitted, without reading the job', async () => {
    expect((await settle('job_x')).outcome).toBe('unknown_job');
    await build();
    expect((await settle('job_x')).outcome).toBe('unknown_job');
    await send({ text: 'Add a due date.' });
    const settled = await settle('job_x');
    expect([settled.outcome, settled.thread.turns.length]).toEqual(['unknown_job', 1]);
    expect(job).not.toHaveBeenCalled();
  });

  it('refuses a caller without app:deploy', async () => {
    await build();
    const { jobId } = await send({ text: 'Add a due date.' });
    await signIn(await addMember());
    await expect(settle(jobId)).rejects.toMatchObject({ permission: 'app:deploy' });
  });
});

describe('reading the thread', () => {
  it('answers no thread and no turns before anything was sent, and before the launch', async () => {
    expect(await read()).toEqual({
      thread: { id: null, turns: [] },
      runningChange: null,
      canSend: true,
      appExpired: false,
      confirmableSummaryTurnId: null,
    });
    await build();
    expect((await read()).thread).toEqual({ id: null, turns: [] });
  });

  it('is open to a member who may not send, and says so', async () => {
    await build();
    await send({ text: 'Add a due date.' });
    await signIn(await addMember());
    const view = await read();
    expect(view.canSend).toBe(false);
    expect(view.thread.turns.map((t) => t.text)).toEqual(['Add a due date.']);
  });

  it('never shows another app’s thread', async () => {
    await build();
    await send({ text: 'Add a due date.' });
    const second = await seedBuildProject(plain, 'OTH');
    await signIn(app.ownerId, second.projectId);
    expect((await read()).thread).toEqual({ id: null, turns: [] });
  });
});

describe('the routes', () => {
  const url = 'https://motir.test/api/apps/change';
  const get = (projectId: string | null = app.projectId) =>
    GET(new Request(projectId === null ? url : `${url}?projectId=${projectId}`));
  const post = (body: unknown, raw = false) =>
    POST(new Request(url, { method: 'POST', body: raw ? (body as string) : JSON.stringify(body) }));
  const postSettle = (body: unknown, raw = false) =>
    SETTLE(
      new Request(`${url}/settle`, {
        method: 'POST',
        body: raw ? (body as string) : JSON.stringify(body),
      }),
    );

  it('GET answers the thread, uncached', async () => {
    await build();
    await send({ text: 'Add a due date.' });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const body = (await res.json()) as DirectChangeThreadReadDto;
    expect(body.thread.turns).toHaveLength(1);
    expect(body.canSend).toBe(true);
    expect(JSON.stringify(body)).not.toContain(app.workspaceId);
  });

  it('GET refuses a missing or foreign project id, and a project that is not build-directly', async () => {
    expect((await get(null)).status).toBe(400);
    const foreign = await get(plain.projectId);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ code: 'direct_change_not_build_directly' });
    await signIn(app.ownerId, plain.projectId);
    expect((await get(plain.projectId)).status).toBe(404);
  });

  it('POST sends a turn and answers its job', async () => {
    await build();
    const res = await post({ projectId: app.projectId, text: 'Add a due date.' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DirectChangeSendDto;
    expect(body).toMatchObject({ jobId: 'job_1', turn: { text: 'Add a due date.' } });

    job.mockResolvedValue(jobView('failed'));
    const again = await post({ projectId: app.projectId, turnId: body.turn.id });
    expect(((await again.json()) as DirectChangeSendDto).jobId).toBe('job_2');
  });

  it.each([
    ['a body that is not JSON', '{', true],
    ['no project id', { text: 'x' }, false],
    ['a text that is not a string', { projectId: 'p', text: 4 }, false],
    ['a turn id that is not a string', { projectId: 'p', turnId: 4 }, false],
    ['a null body', null, false],
  ])('POST answers 400 for %s', async (_name, body, raw) => {
    expect((await post(body, raw)).status).toBe(400);
  });

  it('POST maps every refusal to its status and body', async () => {
    expect((await post({ projectId: plain.projectId, text: 'x' })).status).toBe(404);
    expect((await post({ projectId: app.projectId, text: ' ' })).status).toBe(400);
    const pending = await post({ projectId: app.projectId, text: 'Add.' });
    expect([pending.status, ((await pending.json()) as { code: string }).code]).toEqual([
      409,
      'direct_change_first_build_pending',
    ]);

    await build();
    expect((await post({ projectId: app.projectId, turnId: 'nope' })).status).toBe(404);

    file = { outcome: 'not_found' };
    expect((await post({ projectId: app.projectId, text: 'Add.' })).status).toBe(503);
    file = { outcome: 'found', text: CONTRACT };

    Object.assign(access, { balance: 0 });
    const credit = await post({ projectId: app.projectId, text: 'Add.' });
    expect([credit.status, ((await credit.json()) as { code: string }).code]).toEqual([
      402,
      'budget_exhausted',
    ]);
    Object.assign(access, { balance: 10 });

    submit.mockRejectedValueOnce(new MotirAiUnavailableError('down'));
    expect((await post({ projectId: app.projectId, text: 'Add.' })).status).toBe(502);

    const { jobId } = await startChange('running');
    const running = await post({ projectId: app.projectId, text: 'Add.' });
    expect(running.status).toBe(409);
    expect(await running.json()).toMatchObject({
      code: 'direct_change_already_running',
      runningChange: { jobId },
    });

    await signIn(await addMember());
    const denied = await post({ projectId: app.projectId, text: 'Add.' });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ permission: 'app:deploy' });
  });

  it('POST rethrows what it does not recognise, so it stays a 5xx', async () => {
    await build();
    submit.mockRejectedValueOnce(new Error('boom'));
    await expect(post({ projectId: app.projectId, text: 'Add.' })).rejects.toThrow('boom');
    codeContext.mockRejectedValueOnce(new Error('read failed'));
    await expect(post({ projectId: app.projectId, text: 'Add.' })).rejects.toThrow('read failed');
    vi.spyOn(directChangeService, 'readCurrentChange').mockRejectedValue(new Error('db down'));
    await expect(get()).rejects.toThrow('db down');
    await expect(postSettle({ projectId: app.projectId, jobId: 'job_1' })).rejects.toThrow(
      'db down',
    );
  });

  it('the settle route lands a reply, and validates its body', async () => {
    await build();
    const { jobId } = await send({ text: 'Add a due date.' });
    job.mockResolvedValue(jobView('succeeded', { kind: 'change_summary', summary: 'A date.' }));
    const res = await postSettle({ projectId: app.projectId, jobId });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const body = (await res.json()) as DirectChangeSettleDto;
    expect([body.outcome, body.thread.turns.length]).toEqual(['landed', 2]);

    expect((await postSettle('{', true)).status).toBe(400);
    expect((await postSettle(null)).status).toBe(400);
    expect((await postSettle({ projectId: app.projectId })).status).toBe(400);
    expect((await postSettle({ jobId })).status).toBe(400);
    expect((await postSettle({ projectId: plain.projectId, jobId })).status).toBe(404);
    await signIn(await addMember());
    expect((await postSettle({ projectId: app.projectId, jobId })).status).toBe(403);
  });

  it('answers 404 with no active project', async () => {
    vi.spyOn(projectsService, 'getActiveProject').mockResolvedValue(null);
    for (const res of [
      await get(),
      await post({ projectId: app.projectId, text: 'Add.' }),
      await postSettle({ projectId: app.projectId, jobId: 'job_1' }),
    ]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'NO_ACTIVE_PROJECT' });
    }
  });
});
