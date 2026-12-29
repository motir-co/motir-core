// MOTIR-13587 — a change to a directly built app over the assembled server side, on real
// Postgres: the record and the two reads over it, the one thread, the manifest written in
// place, the one running change, the confirm, the job with the container's own runtime
// posting its reports, the settle and its deploy, the run reading, and the copy the
// surfaces read. The session, the credit read, GitHub, the container boot, the queue send
// and the motir-ai client are the only stubs.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
vi.mock('@/lib/ai/motirAiClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/motirAiClient')>()),
  submitJob: vi.fn(),
  getJob: vi.fn(),
}));
vi.mock('@/lib/services/codeContextService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/codeContextService')>()),
  resolveCodeContextState: vi.fn(),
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
  readDefaultBranchHeadSha: async () => (await import('../generationJob/jobFixtures')).mode.head,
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

import { POST as confirmRoute } from '@/app/api/apps/change/confirm/route';
import { GET as threadRoute, POST as sendRoute } from '@/app/api/apps/change/route';
import { GET as progressRoute } from '@/app/api/generation-jobs/[id]/progress/route';
import { POST as reportRoute } from '@/app/api/generation-jobs/[id]/report/route';
import { GenerationStage, type DirectDeployState } from '@/generated/prisma/client';
import { getJob, submitJob } from '@/lib/ai/motirAiClient';
import { JOB_KINDS } from '@/lib/ai/types';
import { db } from '@/lib/db';
import type { ChangeRunReadingDto } from '@/lib/dto/changeRun';
import type {
  DirectChangeStartedDto,
  DirectChangeThreadReadDto,
} from '@/lib/dto/directChangeThread';
import { ENVIRONMENT_CONFIG_KEY_ENV } from '@/lib/environmentConfig/crypto';
import { CHANGE_STAGES, stageEventText } from '@/lib/hosting/changeStageEvents';
import { assertPlainStageText, GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import type { PermissionKey } from '@/lib/permissions/catalog';
import { getActiveProject } from '@/lib/projects';
import { billingService } from '@/lib/services/billingService';
import { buildProgressService } from '@/lib/services/buildProgressService';
import { resolveCodeContextState } from '@/lib/services/codeContextService';
import { directBuildDeployTriggerService } from '@/lib/services/directBuildDeployTriggerService';
import { directChangeConversationService } from '@/lib/services/directChangeConversationService';
import {
  CHANGE_HISTORY_DEFAULT_PAGE,
  directChangeService,
} from '@/lib/services/directChangeService';
import { generationJobService } from '@/lib/services/generationJobService';
import { generationManifestService } from '@/lib/services/generationManifestService';
import { createGenerationStageEventRecorder } from '@/lib/services/generationStageEventService';
import {
  hostedAgentContainerService,
  type HostedAgentContainerOutcome,
} from '@/lib/services/hostedAgentContainerService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectsService } from '@/lib/services/projectsService';
import { repoFileReadService } from '@/lib/services/repoFileReadService';
import de from '@/messages/de.json';
import en from '@/messages/en.json';
import es from '@/messages/es.json';
import fr from '@/messages/fr.json';
import itIT from '@/messages/it.json';
import ja from '@/messages/ja.json';
import ko from '@/messages/ko.json';
import nl from '@/messages/nl.json';
import pl from '@/messages/pl.json';
import pt from '@/messages/pt.json';
import zh from '@/messages/zh.json';
import deSource from '@/messages/sources/de.json';
import esSource from '@/messages/sources/es.json';
import frSource from '@/messages/sources/fr.json';
import itSource from '@/messages/sources/it.json';
import jaSource from '@/messages/sources/ja.json';
import koSource from '@/messages/sources/ko.json';
import nlSource from '@/messages/sources/nl.json';
import plSource from '@/messages/sources/pl.json';
import ptSource from '@/messages/sources/pt.json';
import zhSource from '@/messages/sources/zh.json';
import {
  isChangeLaunch,
  missingChangeInputs,
  readChangeInputs,
} from '../../packages/cli/src/generation/generatorInputs.js';
import { parseChangePlan } from '../../packages/cli/src/generation/change/changePlan.js';
import type { RenderedChange } from '../../packages/cli/src/generation/change/changePlanFiles.js';
import { createGeneratorReporter } from '../../packages/cli/src/generation/generatorReporter.js';
import { runChangeJob, type ChangeDeps } from '../../packages/cli/src/generation/runChangeJob.js';
import {
  DOMAIN_SCHEMA_PATH,
  screenPagePath,
} from '../../packages/cli/src/generation/write/domainPlanFiles.js';
import { asText, validReply } from '../fixtures/hosting/generatorReplies/domainReplies';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import {
  GATEWAY_TOKEN,
  installServiceSpies,
  memoSteps,
  MOVED_SHA,
  resetSeams,
  seen,
} from '../generationJob/jobFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { createCustomRoleAs, setWorkspaceRoleFor } from '../helpers/workspaceRoleFixtures';
import { seedBuildProject, seedRunCredit, type BuildOwner } from './buildProgressFixtures';
import {
  addMember,
  APP_KEY,
  buildApp,
  countWrites,
  seedChange,
  writeSummary,
  type BuiltApp,
} from './changeStartFixtures';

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
const SHA = { online: 'c'.repeat(40), failed: 'd'.repeat(40), going_online: 'e'.repeat(40) };
const SETTLED: HostedAgentContainerOutcome = {
  outcome: 'settled',
  reason: 'job_completed',
  containerId: 'c1',
  exitCode: 0,
  billableSeconds: 1,
  costUsd: '0',
  usage: {} as never,
  failureDetail: null,
};

let owner: BuildOwner;
let app: BuiltApp;
const directories: string[] = [];

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubEnv(ENVIRONMENT_CONFIG_KEY_ENV, 'd'.repeat(64));
  resetSeams();
  installServiceSpies();
  owner = await seedBuildProject(
    await makeWorkItemFixture({ name: 'Acme', identifier: 'REG' }),
    'BLD',
  );
  app = await buildApp(owner);
  await signIn(owner.ownerId);
  vi.spyOn(billingService, 'getAiAccessForContext').mockResolvedValue({
    applicable: true,
    balance: 10,
    hasPaidAiPlan: true,
  } as never);
  let jobs = 0;
  vi.mocked(submitJob)
    .mockReset()
    .mockImplementation(async () => ({ jobId: `ai_job_${++jobs}` }) as never);
  vi.mocked(getJob).mockReset();
  vi.mocked(resolveCodeContextState)
    .mockReset()
    .mockResolvedValue({ repos: [{ repoRef: 'acme/app' }] } as never);
  vi.spyOn(repoFileReadService, 'readFile').mockResolvedValue({
    outcome: 'found',
    text: CONTRACT,
  } as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── The person, the routes and the rows ─────────────────────────────────────

async function signIn(userId: string, projectId = owner.projectId) {
  session.userId = userId;
  await projectsService.setActiveProject({ userId, workspaceId: owner.workspaceId, projectId });
}
const context = async () => (await getActiveProject())!;
const scope = () => ({ workspaceId: owner.workspaceId });
const reader = () => ({ userId: owner.ownerId, workspaceId: owner.workspaceId });

const post = (route: (request: Request) => Promise<Response>, body: unknown) =>
  route(new Request('http://x/api/apps/change', { method: 'POST', body: JSON.stringify(body) }));
const confirm = (summaryTurnId: string) => post(confirmRoute, { summaryTurnId });
const send = (text: string) => post(sendRoute, { projectId: owner.projectId, text });
const readThread = () =>
  threadRoute(new Request(`http://x/api/apps/change?projectId=${owner.projectId}`));

const changes = () =>
  adminDb.directChange.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const changeRow = (id: string) => adminDb.directChange.findUniqueOrThrow({ where: { id } });
const changeJobs = () =>
  adminDb.generationJob.findMany({ where: { mode: 'change' }, orderBy: { createdAt: 'asc' } });
const requestOf = (changeText: string, of: BuildOwner & { repositoryId: string } = app) => ({
  workspaceId: of.workspaceId,
  projectId: of.projectId,
  projectRepositoryId: of.repositoryId,
  requestedByUserId: of.ownerId,
  changeText,
});
const startOf = async (changeText: string) => {
  const { changeRecordId } = await directChangeService.recordConfirmedChange(requestOf(changeText));
  const start = () =>
    generationJobService.startChangeGeneration({
      workspaceId: app.workspaceId,
      projectId: app.projectId,
      projectRepositoryId: app.repositoryId,
      changeRecordId,
      gatewayToken: GATEWAY_TOKEN,
    });
  return { changeRecordId, start };
};
const seedDeploy = (commitSha: string, state: DirectDeployState) =>
  adminDb.directDeploy.create({
    data: {
      workspaceId: app.workspaceId,
      projectRepositoryId: app.repositoryId,
      commitSha,
      state,
      ...(state === 'failed' ? { failureCode: 'release_failed' as const } : {}),
    },
  });

/** A change whose job succeeded at a commit, settled by the record's own settle. */
async function succeededChange(commitSha: string, changeText: string, creditsSpent = 4) {
  const { changeRecordId, jobId } = await seedChange(app, 'succeeded', changeText);
  await adminDb.generationJob.update({ where: { id: jobId }, data: { commitSha } });
  await directChangeService.recordChangeOutcome(
    jobId,
    { outcome: 'live', commitSha, creditsSpent },
    scope(),
  );
  return { changeRecordId, jobId };
}

// ── The change record and the reads over it ─────────────────────────────────

describe('the change record', () => {
  it('holds one confirmed and settled change, and is the app’s current change', async () => {
    const asked = Date.now();
    const { changeRecordId, jobId } = await succeededChange(SHA.online, 'Add a due date.', 7);

    const rows = await changes();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: changeRecordId,
      workspaceId: app.workspaceId,
      projectId: app.projectId,
      projectRepositoryId: app.repositoryId,
      requestedByUserId: app.ownerId,
      changeText: 'Add a due date.',
      hostingUseCase: 'internal_tool',
      generationJobId: jobId,
      outcome: 'live',
      commitSha: SHA.online,
      creditsSpent: 7,
      refusalCode: null,
    });
    expect(Math.abs(rows[0]!.createdAt.getTime() - asked)).toBeLessThan(60_000);
    expect(await directChangeService.readCurrentChange(app.projectId, scope())).toMatchObject({
      change: { id: changeRecordId, generationJobId: jobId, commitSha: SHA.online },
      jobStatus: 'succeeded',
      deploy: null,
    });
  });

  it.each(['change_scope_refusal', 'no_credit'] as const)(
    'holds one request refused for %s, with no commit and no job, and the history lists it',
    async (refusalCode) => {
      const refused = await directChangeService.recordRefusedChange({
        ...requestOf('Charge a card.'),
        refusalCode,
      });
      expect(await changes()).toMatchObject([
        { id: refused.id, outcome: 'refused', refusalCode, commitSha: null, generationJobId: null },
      ]);
      const { entries } = await directChangeService.listChangeHistory(app.projectId, scope());
      expect(entries.filter(({ kind }) => kind === 'change')).toMatchObject([
        { id: refused.id, changeText: 'Charge a card.', outcome: 'refused' },
      ]);
    },
  );

  it('stores a refusal met while a change runs, and the running change stays the current one', async () => {
    const running = await seedChange(app, 'running');
    await directChangeService.recordRefusedChange({
      ...requestOf('Charge a card.'),
      refusalCode: 'budget_exhausted',
    });
    expect(await changes()).toMatchObject([
      { id: running.changeRecordId, outcome: null },
      { outcome: 'refused', refusalCode: 'budget_exhausted' },
    ]);
    expect(await directChangeService.readCurrentChange(app.projectId, scope())).toMatchObject({
      change: { id: running.changeRecordId },
      jobStatus: 'running',
    });
  });
});

describe('the change history', () => {
  it('holds the first build once, from its own record, before any change', async () => {
    const build = await adminDb.buildRecord.findFirstOrThrow({
      where: { projectId: app.projectId },
    });
    const person = await adminDb.user.findUniqueOrThrow({ where: { id: app.ownerId } });
    expect(await directChangeService.listChangeHistory(app.projectId, scope())).toEqual({
      entries: [
        expect.objectContaining({
          kind: 'build',
          id: build.id,
          requestedByUserId: app.ownerId,
          requestedByName: person.name,
          at: build.claimedAt,
        }),
      ],
      hasMore: false,
      nextCursor: null,
    });
  });

  it('lists every request newest first, a succeeded one by its deploy, and no other project’s', async () => {
    const other = await buildApp(await seedBuildProject(owner, 'OTH'));
    await seedChange(other, 'failed', 'Another app’s change.');
    for (const state of ['online', 'failed', 'going_online'] as const) {
      await succeededChange(SHA[state], `deploy ${state}`);
      await seedDeploy(SHA[state], state);
    }
    await seedChange(app, 'failed', 'job failed');
    await seedChange(app, 'stopped_for_no_credit', 'job stopped');
    await directChangeService.recordRefusedChange({
      ...requestOf('refused'),
      refusalCode: 'change_scope_refusal',
    });

    const page = await directChangeService.listChangeHistory(app.projectId, scope());
    expect(page).toMatchObject({ hasMore: false, nextCursor: null });
    expect(page.entries.map((e) => [e.kind, e.changeText, e.outcome, e.creditsSpent])).toEqual([
      ['change', 'refused', 'refused', 0],
      ['change', 'job stopped', 'stopped_for_no_credit', null],
      ['change', 'job failed', 'failed', null],
      ['change', 'deploy going_online', null, 4],
      ['change', 'deploy failed', 'failed', 4],
      ['change', 'deploy online', 'live', 4],
      ['build', null, null, null],
    ]);
    const person = await adminDb.user.findUniqueOrThrow({ where: { id: app.ownerId } });
    for (const entry of page.entries) {
      expect(entry).toMatchObject({
        requestedByUserId: person.id,
        requestedByName: person.name,
        at: expect.any(Date),
      });
    }
    const times = page.entries.map(({ at }) => at.getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it('pages by cursor, each request once, with the build on the last page', async () => {
    const asked = Array.from({ length: CHANGE_HISTORY_DEFAULT_PAGE + 3 }, (_, i) => `ask ${i}`);
    for (const text of asked) {
      await directChangeService.recordRefusedChange({
        ...requestOf(text),
        refusalCode: 'no_credit',
      });
    }
    const first = await directChangeService.listChangeHistory(app.projectId, scope());
    expect(first.entries).toHaveLength(CHANGE_HISTORY_DEFAULT_PAGE);
    expect(first).toMatchObject({ hasMore: true, nextCursor: expect.any(String) });
    const last = await directChangeService.listChangeHistory(app.projectId, scope(), {
      cursor: first.nextCursor,
    });
    expect(last).toMatchObject({ hasMore: false, nextCursor: null });
    const all = [...first.entries, ...last.entries];
    expect(all.at(-1)!.kind).toBe('build');
    expect(all.slice(0, -1).map((e) => e.changeText)).toEqual([...asked].reverse());
    expect(new Set(all.map(({ id }) => id)).size).toBe(asked.length + 1);
  });
});

// ── The thread ──────────────────────────────────────────────────────────────

describe('the app’s one thread', () => {
  const sendTurn = async (text: string) =>
    directChangeConversationService.sendTurn(await context(), { text });

  it('is opened once by two first turns sent at once, and again by a later one', async () => {
    await Promise.all([sendTurn('One.'), sendTurn('Two.')]);
    const threads = await adminDb.directChangeThread.findMany();
    expect(threads).toMatchObject([{ projectRepositoryId: app.repositoryId }]);

    vi.mocked(getJob).mockResolvedValue({
      status: 'succeeded',
      result: { appChangeTurn: { kind: 'change_summary', summary: 'Add a due date.' } },
    } as never);
    const later = await sendTurn('Three.');
    await directChangeConversationService.settleTurn(await context(), later.jobId);

    expect(await adminDb.directChangeThread.findMany()).toEqual(threads);
    const stored = await adminDb.directChangeTurn.findMany({ orderBy: { seq: 'asc' } });
    expect(stored.map(({ seq }) => seq)).toEqual([1, 2, 3, 4]);
    expect(new Set(stored.map(({ threadId }) => threadId))).toEqual(new Set([threads[0]!.id]));
    expect(stored.slice(2)).toMatchObject([
      { role: 'user', text: 'Three.' },
      { role: 'assistant', kind: 'change_summary', text: 'Add a due date.' },
    ]);
    const read = await directChangeConversationService.readThread(await context());
    expect(read.thread.turns.map(({ id }) => id)).toEqual(stored.map(({ id }) => id));
  });

  it('is another thread for another app of the workspace', async () => {
    await sendTurn('One.');
    const other = await buildApp(await seedBuildProject(owner, 'OTH'));
    await signIn(owner.ownerId, other.projectId);
    await sendTurn('Elsewhere.');
    const threads = await adminDb.directChangeThread.findMany({ include: { turns: true } });
    expect(
      Object.fromEntries(threads.map((t) => [t.projectRepositoryId, t.turns.map((x) => x.text)])),
    ).toEqual({ [app.repositoryId]: ['One.'], [other.repositoryId]: ['Elsewhere.'] });
  });
});

// ── The manifest and the one running change ─────────────────────────────────

it('writes a change’s manifest over the repository’s one row, keeping the kept ids', async () => {
  const where = { projectRepositoryId: app.repositoryId };
  const schema = DOMAIN_SCHEMA_PATH;
  const page = (name: string) => `app/(authed)/(domain)/${name}/page.tsx`;
  const before = await adminDb.generationManifest.update({
    where,
    data: {
      entities: [
        { id: 'ent_invoice', name: 'Invoice', filePath: schema },
        { id: 'ent_fee', name: 'Fee', filePath: schema },
      ],
      screens: [
        { id: 'scr_list', name: 'Invoices', filePath: page('invoices') },
        { id: 'scr_fees', name: 'Fees', filePath: page('fees') },
      ],
    },
  });
  await generationManifestService.updateManifestInPlace({
    workspaceId: app.workspaceId,
    projectRepositoryId: app.repositoryId,
    entities: [{ id: 'reported-1', name: 'Invoice', filePath: schema }],
    screens: [{ id: 'reported-2', name: 'Invoices', filePath: page('invoices') }],
  });
  const after = await adminDb.generationManifest.findMany({ where });
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({
    id: before.id,
    entities: [{ id: 'ent_invoice', name: 'Invoice' }],
    screens: [{ id: 'scr_list', name: 'Invoices' }],
  });
});

it('runs one change at a time for an app, started in turn or at once, and the next after it', async () => {
  const [one, two] = [await startOf('One.'), await startOf('Two.')];
  const raced = await Promise.allSettled([one.start(), two.start()]);
  const won = raced.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const lost = raced.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  expect(won).toHaveLength(1);
  expect(lost).toMatchObject([{ code: 'change_already_running' }]);

  const third = await startOf('Three.');
  await expect(third.start()).rejects.toMatchObject({ code: 'change_already_running' });
  expect(await changeJobs()).toMatchObject([
    { id: won[0]!.generationJobId, status: 'running', projectRepositoryId: app.repositoryId },
  ]);

  await generationJobService.settleJob(app.workspaceId, won[0]!.generationJobId, 'ended');
  const { generationJobId } = await third.start();
  expect(await changeRow(third.changeRecordId)).toMatchObject({ generationJobId });
  expect((await changeJobs()).filter(({ status }) => status === 'running')).toMatchObject([
    { id: generationJobId },
  ]);
});

// ── The stages and the job kind ─────────────────────────────────────────────

describe('the change vocabulary', () => {
  it('round-trips every change stage through a change job’s stored events', async () => {
    const { start } = await startOf('Add a due date.');
    const { generationJobId } = await start();
    const recorder = createGenerationStageEventRecorder(app.workspaceId, generationJobId);
    for (const stage of CHANGE_STAGES) await recorder.append(stage);

    expect(
      await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } }),
    ).toMatchObject({ mode: 'change' });
    const stored = await adminDb.generationStageEvent.findMany({
      where: { generationJobId },
      orderBy: { sequenceNumber: 'asc' },
    });
    expect(stored.map(({ stage, text }) => [stage, text])).toEqual(
      CHANGE_STAGES.map((stage) => [stage, stageEventText(stage)]),
    );
    for (const { text } of stored) expect(() => assertPlainStageText(text)).not.toThrow();
    const reading = await buildProgressService.readChangeRun(
      generationJobId,
      app.projectId,
      reader(),
    );
    expect(reading).toMatchObject({ mode: 'change', state: 'running' });
    expect(reading!.events.map(({ stage }) => stage)).toEqual([...CHANGE_STAGES]);
  });

  it('shares no stage with the first build, and the two are the stored enum', () => {
    expect([...GENERATION_STAGES]).toEqual([
      'reading_idea',
      'designing_domain',
      'writing_schema',
      'writing_screens',
      'finishing',
    ]);
    const both = [...GENERATION_STAGES, ...CHANGE_STAGES];
    expect(new Set(both).size).toBe(both.length);
    expect([...both].sort()).toEqual(Object.values(GenerationStage).sort());
  });

  it('names the conversation’s job kind once', () => {
    expect(JOB_KINDS.filter((kind) => kind === 'app_change_turn')).toHaveLength(1);
    expect(new Set(JOB_KINDS).size).toBe(JOB_KINDS.length);
  });
});

// ── Who may ask ─────────────────────────────────────────────────────────────

describe('the conversation and confirm routes', () => {
  async function onRole(permissions: PermissionKey[]): Promise<string> {
    const role = await createCustomRoleAs({
      ctx: owner.ctx,
      name: `Role ${permissions.join(' ')}`,
      permissions,
    });
    const userId = await addMember(owner);
    await setWorkspaceRoleFor(userId, owner.workspaceId, role.id);
    return userId;
  }
  const viewer = async () => {
    const userId = await addMember(owner);
    await setWorkspaceRoleFor(userId, owner.workspaceId, 'viewer');
    return userId;
  };

  it.each([
    ['a member', () => addMember(owner)],
    ['a viewer', viewer],
    [
      'a custom role that may edit work items and not deploy',
      () => onRole(['project:browse', 'work_item:edit']),
    ],
  ] as const)(
    'refuse %s on app:deploy, write nothing, and still show the thread',
    async (_n, who) => {
      const summaryTurnId = await writeSummary(app);
      const before = await countWrites();
      await signIn(await who());
      const gate = vi.spyOn(projectAccessService, 'assertCanDeployApp');
      for (const refused of [await send('Add a fee.'), await confirm(summaryTurnId)]) {
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ permission: 'app:deploy' });
      }
      expect(gate).toHaveBeenCalledTimes(2);
      expect(await countWrites()).toEqual(before);
      expect([submitJob, seen.boots].map((x) => (Array.isArray(x) ? x.length : 0))).toEqual([0, 0]);
      expect(submitJob).not.toHaveBeenCalled();

      const shown = await readThread();
      expect(shown.status).toBe(200);
      expect(((await shown.json()) as DirectChangeThreadReadDto).thread.turns.at(-1)!.id).toBe(
        summaryTurnId,
      );
    },
  );

  it('answer a custom role that may deploy: its turn is sent, and its confirm starts the job', async () => {
    const userId = await onRole(['project:browse', 'app:deploy']);
    await signIn(userId);
    expect((await send('Add a fee.')).status).toBe(200);
    expect(submitJob).toHaveBeenCalledTimes(1);

    const answer = await confirm(await writeSummary(app, 'Add a fee to every invoice.'));
    expect(answer.status).toBe(200);
    const { changeId, jobId } = (await answer.json()) as DirectChangeStartedDto;
    expect(await changes()).toMatchObject([
      { id: changeId, generationJobId: jobId, requestedByUserId: userId, outcome: null },
    ]);
    expect(await changeJobs()).toMatchObject([{ id: jobId, status: 'running' }]);
  });

  it('start one job for two confirms at once, and refuse the loser’s own record', async () => {
    await signIn(await onRole(['project:browse', 'app:deploy']));
    const summaryTurnId = await writeSummary(app);
    // Both confirms pass the pre-check before either starts, so the start's own guard decides.
    const record = directChangeService.recordConfirmedChange;
    let waiting = 0;
    const both = Promise.withResolvers<void>();
    vi.spyOn(directChangeService, 'recordConfirmedChange').mockImplementation(async (...args) => {
      const written = await record(...args);
      if (++waiting === 2) both.resolve();
      await both.promise;
      return written;
    });
    const answers = await Promise.all([confirm(summaryTurnId), confirm(summaryTurnId)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    const won = (await answers.find((r) => r.ok)!.json()) as DirectChangeStartedDto;
    expect(await answers.find((r) => !r.ok)!.json()).toMatchObject({
      code: 'change_already_running',
      runningChange: won,
    });
    expect(await changeJobs()).toMatchObject([{ id: won.jobId }]);
    const rows = await changes();
    expect(rows).toHaveLength(2);
    expect(rows.find(({ id }) => id !== won.changeId)).toMatchObject({
      outcome: 'refused',
      refusalCode: 'change_already_running',
      generationJobId: null,
    });
  });
});

// ── The run reading ─────────────────────────────────────────────────────────

describe('the change run reading', () => {
  const current = () => buildProgressService.readCurrentChangeRun(app.projectId, reader());

  it('reads each deploy state of the current change’s own commit apart', async () => {
    const { jobId } = await succeededChange(SHA.online, 'Add a due date.');
    await seedRunCredit(app, jobId, 9);
    // Another commit's deploy says nothing about this change.
    await seedDeploy(SHA.failed, 'online');
    expect(await current()).toMatchObject({ jobId, state: 'running', deploy: null });

    const deploy = await seedDeploy(SHA.online, 'going_online');
    const states: string[] = [];
    for (const [state, expected] of [
      ['going_online', { state: 'running', failingStage: null, failureReason: null }],
      ['online', { state: 'live', failingStage: null, failureReason: null }],
      ['failed', { state: 'failed', failingStage: 'deploy', failureReason: 'release_failed' }],
    ] as const) {
      await adminDb.directDeploy.update({
        where: { id: deploy.id },
        data: { state, failureCode: state === 'failed' ? 'release_failed' : null },
      });
      const reading = (await current())!;
      expect(reading).toMatchObject({
        mode: 'change',
        jobId,
        state: expected.state,
        failingStage: expected.failingStage,
        deploy: { id: deploy.id, state, failureReason: expected.failureReason },
        creditsSpent: 9,
      });
      const shown = await progressRoute(new Request('http://x'), {
        params: Promise.resolve({ id: jobId }),
      });
      expect((await shown.json()) as ChangeRunReadingDto).toMatchObject({
        mode: 'change',
        state: expected.state,
        creditsSpent: 9,
      });
      states.push(reading.state);
    }
    expect(new Set(states).size).toBe(3);
  });

  it('reads a failed change and its retry each by its own record', async () => {
    const failed = await seedChange(app, 'failed', 'Add a fee.');
    await seedRunCredit(app, failed.jobId, 3);
    const retried = await directChangeConversationService.retryFailedChange(
      await context(),
      failed.jobId,
    );
    await seedRunCredit(app, retried.jobId, 5);

    expect(await changes()).toMatchObject([
      { id: failed.changeRecordId, changeText: 'Add a fee.', outcome: 'failed' },
      { id: retried.changeId, changeText: 'Add a fee.', generationJobId: retried.jobId },
    ]);
    expect(retried.jobId).not.toBe(failed.jobId);
    const read = (jobId: string) =>
      buildProgressService.readChangeRun(jobId, app.projectId, reader());
    expect(await read(failed.jobId)).toMatchObject({ state: 'failed', creditsSpent: 3 });
    expect(await read(retried.jobId)).toMatchObject({ state: 'running', creditsSpent: 5 });
  });
});

// ── A confirmed change, through the container's own runtime, to its deploy ──

describe('a confirmed change carried through', () => {
  /** What the change is written over: the built app, and one entity and screen it drops. */
  const dropped = {
    entities: [{ id: 'entity-old', name: 'Old', filePath: DOMAIN_SCHEMA_PATH }],
    screens: [{ id: 'screen-old', name: 'Old', filePath: 'app/(authed)/(domain)/old/page.tsx' }],
  };
  const design = parseChangePlan(asText(validReply), 'internal_tool');
  const kept = {
    entities: design.plan.entities.map(({ id, name }) => ({
      id,
      name,
      filePath: DOMAIN_SCHEMA_PATH,
    })),
    screens: design.plan.screens.map((screen) => ({
      id: screen.id,
      name: screen.name,
      filePath: screenPagePath(screen),
    })),
  };

  beforeEach(async () => {
    await adminDb.generationManifest.update({
      where: { projectRepositoryId: app.repositoryId },
      data: {
        entities: [...kept.entities, ...dropped.entities] as never,
        screens: [...kept.screens, ...dropped.screens] as never,
      },
    });
  });

  /**
   * The container of the job booted last: the runtime as it ships, launched with exactly
   * the environment the job gave it and reporting to the job's own route. Only the clone,
   * the rules and the two model calls are stood in for.
   */
  async function container(write: NonNullable<ChangeDeps['write']>) {
    const boot = seen.boots.at(-1)!;
    const env = { ...(boot.request.env as Record<string, string>), ...boot.admissionEnv };
    expect(isChangeLaunch(env)).toBe(true);
    expect(missingChangeInputs(env)).toEqual([]);
    expect(env).not.toHaveProperty('MOTIR_GENERATION_IDEA');

    const posted: { kind: string; stage?: string; outcome?: string }[] = [];
    const inputs = readChangeInputs(env);
    const workspace = mkdtempSync(join(tmpdir(), 'change-gate-'));
    directories.push(workspace);
    const exitCode = await runChangeJob({
      inputs,
      workspace,
      reporter: createGeneratorReporter({
        ...inputs,
        fetch: (async (url: string, init: RequestInit) => {
          posted.push(JSON.parse(String(init.body)));
          const id = /generation-jobs\/([^/]+)\/report$/.exec(url)![1]!;
          return reportRoute(new Request(url, init), { params: Promise.resolve({ id }) });
        }) as typeof fetch,
      }),
      clone: () => {},
      loadRules: async ({ hostingUseCase }) =>
        ({ hostingUseCase, packs: [], pathGuard: { allowedPaths: ['features/**'] } }) as never,
      design: async () => ({ outcome: 'designed', parsed: design }),
      write,
    });
    return { exitCode, posted };
  }
  /** What the change rendered, which this gate's write step leaves empty. */
  const RENDERED: RenderedChange = {
    schemaWrites: [],
    screenWrites: [],
    logicWrites: [],
    deletions: [],
    entities: [],
    screens: [],
  };
  /** Each later stage carries the finished stages' work; the first has none. */
  const STAGE_REPORTS = CHANGE_STAGES.map((stage, index) => ({
    kind: 'stage',
    stage,
    ...(index > 0 ? { snapshot: expect.any(String) } : {}),
  }));
  /** The write as it ships ends: the later two stages, then what the change left behind. */
  const written: NonNullable<ChangeDeps['write']> = async ({ change, onStage }) => {
    await onStage?.('change_screens', RENDERED);
    await onStage?.('change_domain_logic', RENDERED);
    const ids = (entries: readonly { id: string }[]) => new Set(entries.map(({ id }) => id));
    const [entities, screens] = [ids(change.plan.entities), ids(change.plan.screens)];
    return {
      outcome: 'written',
      commitSha: MOVED_SHA,
      entities: kept.entities.filter(({ id }) => entities.has(id)),
      screens: kept.screens.filter(({ id }) => screens.has(id)),
    } as never;
  };
  /** The job's own handler, its container already gone. */
  async function settle() {
    vi.spyOn(hostedAgentContainerService, 'advance').mockResolvedValue(SETTLED);
    const data = seen.events.at(-1)!.data as never;
    await generationJobService.runChangeGenerationJob('run', data, { steps: memoSteps() });
  }

  it('posts its three stages and one result, updates the manifest, and asks once for its deploy', async () => {
    const before = await countWrites();
    const manifest = await adminDb.generationManifest.findFirstOrThrow();
    const ask = vi.spyOn(directBuildDeployTriggerService, 'requestDeployForFinishedChange');
    const { changeId, jobId } = (await (
      await confirm(await writeSummary(app, 'Drop the old list.'))
    ).json()) as DirectChangeStartedDto;

    const { exitCode, posted } = await container(written);
    expect(exitCode).toBe(0);
    expect(posted).toEqual([
      ...STAGE_REPORTS,
      {
        kind: 'result',
        outcome: 'succeeded',
        useCase: 'internal_tool',
        commitSha: MOVED_SHA,
        ...kept,
        hasMultipleDestinations: expect.any(Boolean),
      },
    ]);
    expect(await adminDb.generationManifest.findMany()).toMatchObject([
      { id: manifest.id, ...kept },
    ]);

    await settle();
    expect(await changeRow(changeId)).toMatchObject({
      generationJobId: jobId,
      outcome: 'live',
      commitSha: MOVED_SHA,
    });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith({
      workspaceId: app.workspaceId,
      projectRepositoryId: app.repositoryId,
      commitSha: MOVED_SHA,
      requestedByUserId: app.ownerId,
    });
    const deploy = { projectRepositoryId: app.repositoryId, commitSha: MOVED_SHA };
    expect(await adminDb.directDeploy.findMany()).toMatchObject([
      { ...deploy, state: 'going_online' },
    ]);
    // Delivered again, and asked for again: still the commit's one deploy.
    await settle();
    await directBuildDeployTriggerService.requestDeployForFinishedChange({
      workspaceId: app.workspaceId,
      ...deploy,
      requestedByUserId: app.ownerId,
    });
    expect(await adminDb.directDeploy.count()).toBe(1);

    expect(await changeJobs()).toMatchObject([{ id: jobId, status: 'succeeded' }]);
    // One change record, one change job, one deploy; no plan and no work item.
    expect(await countWrites()).toEqual({
      ...before,
      turns: before.turns + 2,
      changes: before.changes + 1,
      changeJobs: before.changeJobs + 1,
      deploys: before.deploys + 1,
    });
    // The app's gateway key is in no record of the change and in nothing the container posts.
    const stored = JSON.stringify([await changes(), await changeJobs(), seen.events, posted]);
    expect(stored).not.toContain(APP_KEY);
  });

  it('reports the refused paths as its one last word, and the change ends failed', async () => {
    const { changeId } = (await (
      await confirm(await writeSummary(app))
    ).json()) as DirectChangeStartedDto;
    const { exitCode, posted } = await container(async ({ onStage }) => {
      await onStage?.('change_screens', RENDERED);
      await onStage?.('change_domain_logic', RENDERED);
      return { outcome: 'refused', refusedPaths: ['lib/db.ts'] } as never;
    });
    expect(exitCode).not.toBe(0);
    expect(posted).toEqual([...STAGE_REPORTS, { kind: 'refused_paths', paths: ['lib/db.ts'] }]);
    await settle();
    expect(await changeRow(changeId)).toMatchObject({ outcome: 'failed', commitSha: null });
    expect(await adminDb.directDeploy.count()).toBe(0);
  });

  it('is a change launch by its text alone, whatever idea is present', () => {
    const env = { MOTIR_GENERATION_CHANGE_TEXT: 'Add a fee.', MOTIR_GENERATION_IDEA: 'a tracker' };
    expect(isChangeLaunch(env)).toBe(true);
    expect(isChangeLaunch({ ...env, MOTIR_GENERATION_CHANGE_TEXT: '  ' })).toBe(false);
    expect(missingChangeInputs(env)).toContain('MOTIR_GENERATION_CHANGE_MANIFEST');
    expect(missingChangeInputs({})).not.toContain('MOTIR_GENERATION_IDEA');
    expect(() => readChangeInputs(env)).toThrow(/MOTIR_GENERATION_CHANGE_MANIFEST/);
  });
});

// ── The copy the surfaces read ──────────────────────────────────────────────

const CHANGE_KEYS = [
  ...['title', 'help', 'opening', 'thinking', 'readOnly', 'loading'],
  ...['placeholder', 'helper', 'send', 'sendBusy'].map((k) => `composer.${k}`),
  ...['label', 'addField', 'addScreen', 'reword'].map((k) => `starters.${k}`),
  ...['lead', 'waiting', 'suggestedAnswer'].map((k) => `question.${k}`),
  ...['lead', 'confirm', 'confirmHelper'].map((k) => `summary.${k}`),
  ...[...CHANGE_STAGES, 'deploy'].map((k) => `stage.${k}`),
  ...['queued', 'running', 'stalled', 'live', 'liveBody'].map((k) => `run.${k}`),
  ...['failedHeading', 'failedBody', 'retry', 'stoppedBody', 'topUp'].map((k) => `run.${k}`),
  ...['noCreditBody', 'budgetBody', 'runningHeading', 'runningBody'].map((k) => `refusal.${k}`),
  ...['heading', 'body', 'wayOn'].map((k) => `scope.${k}`),
  ...['title', 'body'].map((k) => `loadError.${k}`),
].map((key) => `apps.change.${key}`);
const HISTORY_KEYS = [
  ...['nav', 'title', 'breadcrumb', 'description', 'backToBuild', 'empty', 'emptyChanges'],
  ...['showMore', 'endOfList', 'loading', 'loadError.title', 'loadError.body'],
  ...['buildLive', 'changeLive', 'failed', 'refused', 'stopped'].map((k) => `outcome.${k}`),
].map((key) => `apps.history.${key}`);
const KEYS = [...CHANGE_KEYS, ...HISTORY_KEYS];

const valueOf = (catalogue: object, key: string) =>
  key
    .split('.')
    .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], catalogue);
/** The plain arguments of a message, and those that choose a plural. */
const argumentsOf = (message: string) => ({
  plain: [...message.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort(),
  plural: [...message.matchAll(/\{(\w+), plural,/g)].map((m) => m[1]).sort(),
});

describe('the copy of the change surfaces', () => {
  it('is sixty keys', () => {
    expect([CHANGE_KEYS.length, HISTORY_KEYS.length]).toEqual([43, 17]);
    expect(new Set(KEYS).size).toBe(60);
  });

  it('takes a plural count, and plain stages, credits and parts', () => {
    const taken = Object.fromEntries(
      KEYS.map((key) => [key, argumentsOf(valueOf(en, key) as string)] as const).filter(
        ([, { plain, plural }]) => plain.length + plural.length > 0,
      ),
    );
    expect(taken).toEqual({
      'apps.change.question.lead': { plain: [], plural: ['count'] },
      'apps.change.run.stalled': { plain: ['stage'], plural: [] },
      'apps.change.run.liveBody': { plain: ['credits'], plural: [] },
      'apps.change.run.failedHeading': { plain: ['stage'], plural: [] },
      'apps.change.run.failedBody': { plain: ['credits'], plural: [] },
      'apps.change.run.stoppedBody': { plain: ['credits', 'stage'], plural: [] },
      'apps.change.scope.body': { plain: ['parts'], plural: [] },
    });
  });

  it.each(Object.entries({ en, de, es, fr, it: itIT, ja, ko, nl, pl, pt, zh }))(
    'says something under every key in %s, with the same arguments',
    (_locale, catalogue) => {
      const said = KEYS.map((key) => [key, valueOf(catalogue, key)] as const);
      expect(said.filter(([, v]) => typeof v !== 'string' || v.trim() === '')).toEqual([]);
      const wrong = said.filter(
        ([key, value]) =>
          JSON.stringify(argumentsOf(value as string)) !==
          JSON.stringify(argumentsOf(valueOf(en, key) as string)),
      );
      expect(wrong).toEqual([]);
    },
  );

  it.each(
    Object.entries({
      de: deSource,
      es: esSource,
      fr: frSource,
      it: itSource,
      ja: jaSource,
      ko: koSource,
      nl: nlSource,
      pl: plSource,
      pt: ptSource,
      zh: zhSource,
    }),
  )('records the English each %s string was translated from', (_locale, source) => {
    const records = source as Record<string, string>;
    expect(KEYS.filter((key) => records[key] !== valueOf(en, key))).toEqual([]);
  });
});
