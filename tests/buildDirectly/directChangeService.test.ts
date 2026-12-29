// MOTIR-13578 — the change record service against real Postgres: the record written at
// confirm and the job attached to it, the refused record, the outcome and credits
// writes with their races, the current-change read and the Change history with its
// paging.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectChangeOutcome, DirectDeployState } from '@/generated/prisma/client';
import { DirectChangeError } from '@/lib/buildDirectly/errors';
import { db } from '@/lib/db';
import { directChangeThreadRepository } from '@/lib/repositories/directChangeThreadRepository';
import { directChangeTurnRepository } from '@/lib/repositories/directChangeTurnRepository';
import { directDeployRepository } from '@/lib/repositories/directDeployRepository';
import { directChangeService } from '@/lib/services/directChangeService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { createTestUser } from '../fixtures/userFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  seedBuild,
  seedBuildProject,
  seedJob,
  seedRepository,
  type BuildOwner,
} from './buildProgressFixtures';

interface App extends BuildOwner {
  repositoryId: string;
  buildId: string;
}

let app: App;

/** A workspace with a directly built app: its repository row and its launch record. */
async function makeApp(identifier: string, at = new Date('2026-01-01T00:00:00Z')): Promise<App> {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  const repositoryId = await seedRepository(fx);
  const buildId = await seedBuild(fx, { repositoryId, createdAt: at });
  return { ...fx, repositoryId, buildId };
}

beforeEach(async () => {
  await truncateAuthTables();
  app = await makeApp('AAA');
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const scopeOf = (a: BuildOwner) => ({ workspaceId: a.workspaceId });

const request = (a: App, changeText = 'Add a due date to every task', userId = a.ownerId) => ({
  workspaceId: a.workspaceId,
  projectId: a.projectId,
  projectRepositoryId: a.repositoryId,
  requestedByUserId: userId,
  changeText,
});

const changeJob = (a: App, input: Parameters<typeof seedJob>[1] = {}) =>
  seedJob(a, { status: 'running', startedAt: new Date(), ...input, repositoryId: a.repositoryId });

/** A confirmed change with its job attached. */
async function running(a: App, changeText?: string) {
  const { changeRecordId } = await directChangeService.recordConfirmedChange(
    request(a, changeText),
  );
  const jobId = await changeJob(a);
  await directChangeService.attachChangeJob(changeRecordId, jobId, scopeOf(a));
  return { changeRecordId, jobId };
}

const rows = () =>
  adminDb.directChange.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });

async function expectCode(promise: Promise<unknown>, code: string) {
  const err = await promise.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(DirectChangeError);
  expect((err as DirectChangeError).code).toBe(code);
}

describe('recordConfirmedChange', () => {
  it('writes one record ahead of its job, with the use case the launch derived', async () => {
    const before = Date.now();
    const { changeRecordId, change } = await directChangeService.recordConfirmedChange(
      request(app, '  Add a due date  '),
    );
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: changeRecordId,
      workspaceId: app.workspaceId,
      projectId: app.projectId,
      projectRepositoryId: app.repositoryId,
      requestedByUserId: app.ownerId,
      changeText: '  Add a due date  ',
      hostingUseCase: 'mvp',
      generationJobId: null,
      outcome: null,
      commitSha: null,
      refusalCode: null,
      creditsSpent: null,
    });
    expect(stored[0]!.createdAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(change).toMatchObject({ id: changeRecordId, generationJobId: null, outcome: null });
    expect(change).not.toHaveProperty('workspaceId');
  });

  it('answers each confirm its own record', async () => {
    const one = await directChangeService.recordConfirmedChange(request(app));
    const two = await directChangeService.recordConfirmedChange(request(app));
    expect(one.changeRecordId).not.toBe(two.changeRecordId);
    expect(await rows()).toHaveLength(2);
  });

  it.each(['', '   \n\t'])('refuses the blank change text %j and writes nothing', async (text) => {
    await expectCode(
      directChangeService.recordConfirmedChange(request(app, text)),
      'invalid_change',
    );
    await expectCode(
      directChangeService.recordRefusedChange({ ...request(app, text), refusalCode: 'no_credit' }),
      'invalid_change',
    );
    expect(await rows()).toEqual([]);
  });

  it('refuses a project with no launch record, or one with no derived use case', async () => {
    const bare = await seedBuildProject(app, 'BARE');
    const bareApp = { ...bare, repositoryId: await seedRepository(bare), buildId: '' };
    await expectCode(
      directChangeService.recordConfirmedChange(request(bareApp)),
      'change_no_build_record',
    );
    await adminDb.buildRecord.update({
      where: { id: app.buildId },
      data: { hostingUseCase: null },
    });
    await expectCode(
      directChangeService.recordConfirmedChange(request(app)),
      'change_no_build_record',
    );
    await expectCode(
      directChangeService.recordRefusedChange({ ...request(app), refusalCode: 'budget_exhausted' }),
      'change_no_build_record',
    );
    expect(await rows()).toEqual([]);
  });

  it('joins the caller’s transaction, and rolls back with it', async () => {
    const boom = new Error('the caller failed');
    await expect(
      withWorkspaceServiceContext(app.workspaceId, async (tx) => {
        await directChangeService.recordConfirmedChange(request(app), tx);
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(await rows()).toEqual([]);
  });
});

describe('attachChangeJob', () => {
  it('names the started job on the record, and a repeat changes nothing', async () => {
    const { changeRecordId } = await directChangeService.recordConfirmedChange(request(app));
    const jobId = await changeJob(app);
    const attached = await directChangeService.attachChangeJob(changeRecordId, jobId, scopeOf(app));
    expect(attached).toMatchObject({ id: changeRecordId, generationJobId: jobId, outcome: null });

    const again = await directChangeService.attachChangeJob(changeRecordId, jobId, scopeOf(app));
    expect(again).toEqual(attached);
    // A record that names its job keeps it: another job does not replace it.
    const other = await changeJob(app);
    const kept = await directChangeService.attachChangeJob(changeRecordId, other, scopeOf(app));
    expect(kept.generationJobId).toBe(jobId);
    expect((await rows()).map((r) => r.generationJobId)).toEqual([jobId]);
  });

  it('two simultaneous attaches of one job to one record leave one record holding it', async () => {
    const { changeRecordId } = await directChangeService.recordConfirmedChange(request(app));
    const jobId = await changeJob(app);
    const answers = await Promise.all(
      [0, 1, 2, 3].map(() =>
        directChangeService.attachChangeJob(changeRecordId, jobId, scopeOf(app)),
      ),
    );
    for (const answer of answers) {
      expect(answer).toMatchObject({ id: changeRecordId, generationJobId: jobId });
    }
    expect(await adminDb.directChange.count({ where: { generationJobId: jobId } })).toBe(1);
  });

  it('two simultaneous attaches of one job to two records both answer the one that holds it', async () => {
    const one = await directChangeService.recordConfirmedChange(request(app));
    const two = await directChangeService.recordConfirmedChange(request(app));
    const jobId = await changeJob(app);
    const answers = await Promise.all(
      [one, two].map((r) =>
        directChangeService.attachChangeJob(r.changeRecordId, jobId, scopeOf(app)),
      ),
    );
    const holders = await adminDb.directChange.findMany({ where: { generationJobId: jobId } });
    expect(holders).toHaveLength(1);
    expect([one.changeRecordId, two.changeRecordId]).toContain(holders[0]!.id);
    for (const answer of answers) expect(answer.id).toBe(holders[0]!.id);
  });

  it('throws change_not_found for a record the workspace does not hold', async () => {
    const jobId = await changeJob(app);
    await expectCode(
      directChangeService.attachChangeJob('nope', jobId, scopeOf(app)),
      'change_not_found',
    );
  });
});

describe('a refused request', () => {
  it.each(['no_credit', 'budget_exhausted', 'change_scope_refusal'] as const)(
    'records %s with no job and nothing spent',
    async (refusalCode) => {
      const refused = await directChangeService.recordRefusedChange({
        ...request(app, 'Add sign-in'),
        refusalCode,
      });
      expect(refused).toMatchObject({
        requestedByUserId: app.ownerId,
        changeText: 'Add sign-in',
        hostingUseCase: 'mvp',
        outcome: 'refused',
        refusalCode,
        generationJobId: null,
        commitSha: null,
        creditsSpent: 0,
      });
      expect(await rows()).toHaveLength(1);
    },
  );

  it('is written in the caller’s transaction when one is passed', async () => {
    const boom = new Error('the turn could not be written');
    await expect(
      withWorkspaceServiceContext(app.workspaceId, async (tx) => {
        await directChangeService.recordRefusedChange(
          { ...request(app), refusalCode: 'change_scope_refusal' },
          tx,
        );
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(await rows()).toEqual([]);
  });

  it('markChangeRefused refuses a confirmed record that never got its job', async () => {
    const { changeRecordId } = await directChangeService.recordConfirmedChange(request(app));
    const refused = await directChangeService.markChangeRefused(
      changeRecordId,
      'change_already_running',
      scopeOf(app),
    );
    expect(refused).toMatchObject({
      id: changeRecordId,
      outcome: 'refused',
      refusalCode: 'change_already_running',
      generationJobId: null,
      creditsSpent: 0,
    });
    // A repeat, and a record that already runs, are left as they stand.
    expect(
      await directChangeService.markChangeRefused(changeRecordId, 'no_credit', scopeOf(app)),
    ).toEqual(refused);
    const live = await running(app);
    expect(
      await directChangeService.markChangeRefused(
        live.changeRecordId,
        'change_already_running',
        scopeOf(app),
      ),
    ).toMatchObject({ outcome: null, refusalCode: null, generationJobId: live.jobId });
    await expectCode(
      directChangeService.markChangeRefused('nope', 'change_already_running', scopeOf(app)),
      'change_not_found',
    );
  });

  it('markChangeFailed fails a confirmed record whose job could not be started', async () => {
    const { changeRecordId } = await directChangeService.recordConfirmedChange(request(app));
    const failed = await directChangeService.markChangeFailed(changeRecordId, scopeOf(app));
    expect(failed).toMatchObject({
      id: changeRecordId,
      outcome: 'failed',
      refusalCode: null,
      generationJobId: null,
      creditsSpent: 0,
    });
    // A repeat, and a record that already runs, are left as they stand.
    expect(await directChangeService.markChangeFailed(changeRecordId, scopeOf(app))).toEqual(
      failed,
    );
    const live = await running(app);
    expect(
      await directChangeService.markChangeFailed(live.changeRecordId, scopeOf(app)),
    ).toMatchObject({ outcome: null, generationJobId: live.jobId });
    await expectCode(
      directChangeService.markChangeFailed('nope', scopeOf(app)),
      'change_not_found',
    );
  });
});

describe('recordChangeOutcome', () => {
  it.each([
    ['live', 'abc123'],
    ['failed', null],
    ['stopped_for_no_credit', null],
  ] as const)('settles a change as %s', async (outcome, commitSha) => {
    const { changeRecordId, jobId } = await running(app);
    const settled = await directChangeService.recordChangeOutcome(
      jobId,
      { outcome, commitSha },
      scopeOf(app),
    );
    expect(settled).toMatchObject({
      id: changeRecordId,
      outcome,
      commitSha,
      creditsSpent: null,
      requestedByUserId: app.ownerId,
    });
  });

  it('does not read the job’s stored status', async () => {
    const { jobId } = await running(app);
    await adminDb.generationJob.update({ where: { id: jobId }, data: { status: 'failed' } });
    const settled = await directChangeService.recordChangeOutcome(
      jobId,
      { outcome: 'live', commitSha: 'abc123' },
      scopeOf(app),
    );
    expect(settled?.outcome).toBe('live');
  });

  it('writes a credits figure only when handed one, and never over a recorded one', async () => {
    const first = await running(app);
    await directChangeService.recordChangeCredits(first.changeRecordId, 7, scopeOf(app));
    expect(
      await directChangeService.recordChangeOutcome(
        first.jobId,
        { outcome: 'live', commitSha: 'c1', creditsSpent: 99 },
        scopeOf(app),
      ),
    ).toMatchObject({ outcome: 'live', creditsSpent: 7 });

    const second = await running(app);
    expect(
      await directChangeService.recordChangeOutcome(
        second.jobId,
        { outcome: 'failed', commitSha: null, creditsSpent: 3 },
        scopeOf(app),
      ),
    ).toMatchObject({ outcome: 'failed', creditsSpent: 3 });

    const third = await running(app);
    await directChangeService.recordChangeCredits(third.changeRecordId, 5, scopeOf(app));
    // Handed none: the recorded figure is not cleared back to null.
    expect(
      await directChangeService.recordChangeOutcome(
        third.jobId,
        { outcome: 'failed', commitSha: null },
        scopeOf(app),
      ),
    ).toMatchObject({ creditsSpent: 5 });
  });

  it('a repeated settle changes nothing', async () => {
    const { jobId } = await running(app);
    const first = await directChangeService.recordChangeOutcome(
      jobId,
      { outcome: 'failed', commitSha: null },
      scopeOf(app),
    );
    const again = await directChangeService.recordChangeOutcome(
      jobId,
      { outcome: 'live', commitSha: 'late', creditsSpent: 4 },
      scopeOf(app),
    );
    expect(again).toEqual(first);
    expect(again).toMatchObject({ outcome: 'failed', commitSha: null, creditsSpent: null });
  });

  it('two simultaneous settles move the row once, and both answer the winner', async () => {
    const { changeRecordId, jobId } = await running(app);
    const candidates = [
      { outcome: 'live', commitSha: 'winner-a' },
      { outcome: 'failed', commitSha: null },
    ] as const;
    const answers = await Promise.all(
      candidates.map((c) => directChangeService.recordChangeOutcome(jobId, c, scopeOf(app))),
    );
    const stored = await adminDb.directChange.findUniqueOrThrow({ where: { id: changeRecordId } });
    // Either may win; what stands is exactly one candidate, whole.
    expect(candidates.map((c) => `${c.outcome}:${c.commitSha}`)).toContain(
      `${stored.outcome}:${stored.commitSha}`,
    );
    for (const answer of answers) {
      expect(answer).toMatchObject({ outcome: stored.outcome, commitSha: stored.commitSha });
    }
  });

  it('answers null and writes nothing for a job no change record names', async () => {
    const jobId = await changeJob(app);
    expect(
      await directChangeService.recordChangeOutcome(
        jobId,
        { outcome: 'live', commitSha: 'c1' },
        scopeOf(app),
      ),
    ).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('refuses a figure that is not a whole, non-negative number', async () => {
    const { jobId } = await running(app);
    await expectCode(
      directChangeService.recordChangeOutcome(
        jobId,
        { outcome: 'live', commitSha: 'c1', creditsSpent: 1.5 },
        scopeOf(app),
      ),
      'invalid_change',
    );
    expect((await rows())[0]).toMatchObject({ outcome: null });
  });
});

describe('recordChangeCredits', () => {
  it('writes the figure once: a replay and a race leave the first one standing', async () => {
    const { changeRecordId } = await running(app);
    expect(
      await directChangeService.recordChangeCredits(changeRecordId, 0, scopeOf(app)),
    ).toMatchObject({ creditsSpent: 0 });
    expect(
      await directChangeService.recordChangeCredits(changeRecordId, 12, scopeOf(app)),
    ).toMatchObject({ creditsSpent: 0 });

    const other = await running(app);
    const answers = await Promise.all(
      [4, 9].map((n) =>
        directChangeService.recordChangeCredits(other.changeRecordId, n, scopeOf(app)),
      ),
    );
    const stored = await adminDb.directChange.findUniqueOrThrow({
      where: { id: other.changeRecordId },
    });
    expect([4, 9]).toContain(stored.creditsSpent);
    for (const answer of answers) expect(answer.creditsSpent).toBe(stored.creditsSpent);
  });

  it.each([-1, 2.5, Number.NaN])('refuses the figure %s', async (figure) => {
    const { changeRecordId } = await running(app);
    await expectCode(
      directChangeService.recordChangeCredits(changeRecordId, figure, scopeOf(app)),
      'invalid_change',
    );
  });

  it('throws change_not_found for a record the workspace does not hold', async () => {
    await expectCode(
      directChangeService.recordChangeCredits('nope', 1, scopeOf(app)),
      'change_not_found',
    );
  });
});

/** The deploy of a commit, moved to `state`. */
async function seedDeploy(a: App, commitSha: string, state: DirectDeployState) {
  return adminDb.directDeploy.create({
    data: {
      workspaceId: a.workspaceId,
      projectRepositoryId: a.repositoryId,
      commitSha,
      state,
      requestedByUserId: a.ownerId,
      ...(state === 'failed' ? { failureCode: 'release_failed' } : {}),
    },
  });
}

describe('readCurrentChange', () => {
  it('is null when no record of the project names a job', async () => {
    expect(await directChangeService.readCurrentChange(app.projectId, scopeOf(app))).toBeNull();
    await directChangeService.recordConfirmedChange(request(app));
    await directChangeService.recordRefusedChange({ ...request(app), refusalCode: 'no_credit' });
    expect(await directChangeService.readCurrentChange(app.projectId, scopeOf(app))).toBeNull();
  });

  it('answers the newest change that names a job, with its job’s stored status', async () => {
    const older = await running(app, 'older');
    await directChangeService.recordChangeOutcome(
      older.jobId,
      { outcome: 'failed', commitSha: null },
      scopeOf(app),
    );
    const newer = await running(app, 'newer');
    const current = await directChangeService.readCurrentChange(app.projectId, scopeOf(app));
    expect(current).toMatchObject({
      change: { id: newer.changeRecordId, changeText: 'newer', generationJobId: newer.jobId },
      jobStatus: 'running',
      deploy: null,
    });
    expect(
      await directChangeService.readChangeByGenerationJobId(newer.jobId, scopeOf(app)),
    ).toMatchObject({
      id: newer.changeRecordId,
      outcome: null,
      commitSha: null,
      creditsSpent: null,
    });
    expect(
      await directChangeService.readChangeByGenerationJobId(older.jobId, scopeOf(app)),
    ).toMatchObject({ id: older.changeRecordId, requestedByUserId: app.ownerId });
    expect(
      await directChangeService.readChangeByGenerationJobId('no-such-job', scopeOf(app)),
    ).toBeNull();
  });

  it('stays on the running change when a refusal is recorded after it', async () => {
    const live = await running(app);
    await directChangeService.recordRefusedChange({
      ...request(app, 'Another one'),
      refusalCode: 'change_scope_refusal',
    });
    const current = await directChangeService.readCurrentChange(app.projectId, scopeOf(app));
    expect(current?.change.id).toBe(live.changeRecordId);
  });

  it('carries the deploy of the change’s commit, and threads a caller’s transaction', async () => {
    const { jobId } = await running(app);
    await adminDb.generationJob.update({ where: { id: jobId }, data: { status: 'succeeded' } });
    await directChangeService.recordChangeOutcome(
      jobId,
      { outcome: 'live', commitSha: 'c-live' },
      scopeOf(app),
    );
    expect(
      (await directChangeService.readCurrentChange(app.projectId, scopeOf(app)))?.deploy,
    ).toBeNull();
    const deploy = await seedDeploy(app, 'c-live', 'failed');
    const current = await withWorkspaceServiceContext(app.workspaceId, (tx) =>
      directChangeService.readCurrentChange(app.projectId, scopeOf(app), tx),
    );
    expect(current).toMatchObject({
      jobStatus: 'succeeded',
      deploy: { id: deploy.id, state: 'failed', failureReason: 'release_failed' },
    });
  });

  it('is null for another project of the workspace', async () => {
    await running(app);
    const other = await seedBuildProject(app, 'OTH');
    expect(await directChangeService.readCurrentChange(other.projectId, scopeOf(app))).toBeNull();
  });
});

describe('listChangeHistory', () => {
  /** A change written at a chosen time, so the order is the test's. */
  async function changeAt(
    a: App,
    minute: number,
    over: { outcome?: DirectChangeOutcome | null; commitSha?: string; userId?: string } = {},
  ) {
    const jobId = over.outcome === 'refused' ? null : await changeJob(a);
    const row = await adminDb.directChange.create({
      data: {
        ...request(a, `change ${minute}`, over.userId),
        hostingUseCase: 'mvp',
        generationJobId: jobId,
        outcome: over.outcome ?? null,
        commitSha: over.commitSha ?? null,
        ...(over.outcome === 'refused' ? { refusalCode: 'no_credit', creditsSpent: 0 } : {}),
        createdAt: new Date(Date.UTC(2026, 1, 1, 0, minute)),
      },
    });
    return row.id;
  }

  it('is empty for a project with neither a build nor a change', async () => {
    const bare = await seedBuildProject(app, 'BARE');
    expect(await directChangeService.listChangeHistory(bare.projectId, scopeOf(app))).toEqual({
      entries: [],
      hasMore: false,
      nextCursor: null,
    });
  });

  it('shows the one build entry for a project with a build and no change', async () => {
    const page = await directChangeService.listChangeHistory(app.projectId, scopeOf(app));
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
    const owner = await adminDb.user.findUniqueOrThrow({ where: { id: app.ownerId } });
    expect(page.entries).toEqual([
      {
        kind: 'build',
        id: app.buildId,
        requestedByUserId: app.ownerId,
        requestedByName: owner.name,
        changeText: null,
        at: new Date('2026-01-01T00:00:00Z'),
        outcome: null,
        creditsSpent: null,
      },
    ]);
    expect(await adminDb.buildRecord.count()).toBe(1);
  });

  it('lists every request newest first, with who asked by name and never by email', async () => {
    const member = await createTestUser({ email: 'member@example.com', name: 'Mem Ber' });
    const failed = await changeAt(app, 1, { outcome: 'failed' });
    const refused = await changeAt(app, 2, { outcome: 'refused', userId: member.id });
    const stopped = await changeAt(app, 3, { outcome: 'stopped_for_no_credit' });
    const runningId = await changeAt(app, 4);
    await directChangeService.recordChangeCredits(failed, 6, scopeOf(app));

    const page = await directChangeService.listChangeHistory(app.projectId, scopeOf(app));
    expect(page.entries.map((e) => [e.kind, e.id, e.outcome, e.creditsSpent])).toEqual([
      ['change', runningId, null, null],
      ['change', stopped, 'stopped_for_no_credit', null],
      ['change', refused, 'refused', 0],
      ['change', failed, 'failed', 6],
      ['build', app.buildId, null, null],
    ]);
    const refusedEntry = page.entries[2]!;
    expect(refusedEntry).toMatchObject({
      requestedByUserId: member.id,
      requestedByName: 'Mem Ber',
      changeText: 'change 2',
      at: new Date(Date.UTC(2026, 1, 1, 0, 2)),
    });
    expect(JSON.stringify(page)).not.toContain('member@example.com');
    expect(JSON.stringify(page)).not.toContain(app.workspaceId);
  });

  it('reads a succeeded change’s outcome from its commit’s deploy, in one read, rewriting nothing', async () => {
    const online = await changeAt(app, 1, { outcome: 'live', commitSha: 'c-online' });
    const failed = await changeAt(app, 2, { outcome: 'live', commitSha: 'c-failed' });
    const going = await changeAt(app, 3, { outcome: 'live', commitSha: 'c-going' });
    const absent = await changeAt(app, 4, { outcome: 'live', commitSha: 'c-absent' });
    await seedDeploy(app, 'c-online', 'online');
    await seedDeploy(app, 'c-failed', 'failed');
    await seedDeploy(app, 'c-going', 'going_online');

    const deployRead = vi.spyOn(directDeployRepository, 'findByCommits');
    const page = await directChangeService.listChangeHistory(app.projectId, scopeOf(app));
    expect(deployRead).toHaveBeenCalledTimes(1);
    deployRead.mockRestore();
    expect(page.entries.slice(0, 4).map((e) => [e.id, e.outcome])).toEqual([
      [absent, null],
      [going, null],
      [failed, 'failed'],
      [online, 'live'],
    ]);
    expect((await rows()).map((r) => r.outcome)).toEqual(['live', 'live', 'live', 'live']);

    // A retried deploy that comes online reads live again: nothing was rewritten.
    await adminDb.directDeploy.updateMany({
      where: { commitSha: 'c-failed' },
      data: { state: 'online', failureCode: null },
    });
    const later = await directChangeService.listChangeHistory(app.projectId, scopeOf(app));
    expect(later.entries.find((e) => e.id === failed)?.outcome).toBe('live');
  });

  it('pages by keyset: every change once, the build only on the last page', async () => {
    const ids: string[] = [];
    for (let minute = 1; minute <= 5; minute += 1) ids.push(await changeAt(app, minute));
    // Two changes in the same instant: the id breaks the tie.
    const tie = await adminDb.directChange.create({
      data: {
        ...request(app, 'tie'),
        hostingUseCase: 'mvp',
        createdAt: new Date(Date.UTC(2026, 1, 1, 0, 5)),
      },
    });
    ids.push(tie.id);

    const seen: string[] = [];
    const builds: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const page = await directChangeService.listChangeHistory(app.projectId, scopeOf(app), {
        cursor,
        pageSize: 2,
      });
      pages += 1;
      const changes = page.entries.filter((e) => e.kind === 'change');
      expect(changes.length).toBeLessThanOrEqual(2);
      seen.push(...changes.map((e) => e.id));
      builds.push(page.entries.filter((e) => e.kind === 'build').length);
      expect(page.nextCursor === null).toBe(!page.hasMore);
      if (!page.hasMore) {
        expect(page.entries.at(-1)).toMatchObject({ kind: 'build', id: app.buildId });
        break;
      }
      cursor = page.nextCursor;
    }
    expect(pages).toBe(3);
    expect(builds).toEqual([0, 0, 1]);
    expect([...seen].sort()).toEqual([...ids].sort());
    expect(new Set(seen).size).toBe(ids.length);
    // Newest first: the two tied at minute 5 lead, in id order descending.
    expect(seen.slice(2)).toEqual([ids[3], ids[2], ids[1], ids[0]]);
    expect(seen.slice(0, 2)).toEqual([ids[4]!, tie.id].sort().reverse());
  });

  it('reads a malformed cursor as the first page, and clamps the page size', async () => {
    const id = await changeAt(app, 1);
    for (const cursor of ['not-a-cursor', Buffer.from('{"t":1}').toString('base64url'), '']) {
      const page = await directChangeService.listChangeHistory(app.projectId, scopeOf(app), {
        cursor,
        pageSize: 0,
      });
      expect(page.entries.map((e) => e.id)).toEqual([id, app.buildId]);
    }
    const bad = Buffer.from(JSON.stringify({ t: 'never', i: 'x' })).toString('base64url');
    expect(
      (
        await directChangeService.listChangeHistory(app.projectId, scopeOf(app), {
          cursor: bad,
          pageSize: 5000,
        })
      ).entries,
    ).toHaveLength(2);
  });
});

describe('the bound workspace', () => {
  it('answers null or change_not_found for another workspace’s change, and writes nothing', async () => {
    const other = await makeApp('BBB');
    const theirs = await running(other);
    const before = await rows();

    expect(
      await directChangeService.readChangeByGenerationJobId(theirs.jobId, scopeOf(app)),
    ).toBeNull();
    expect(await directChangeService.readCurrentChange(other.projectId, scopeOf(app))).toBeNull();
    expect(
      await directChangeService.recordChangeOutcome(
        theirs.jobId,
        { outcome: 'failed', commitSha: null },
        scopeOf(app),
      ),
    ).toBeNull();
    await expectCode(
      directChangeService.recordChangeCredits(theirs.changeRecordId, 3, scopeOf(app)),
      'change_not_found',
    );
    await expectCode(
      directChangeService.markChangeRefused(
        theirs.changeRecordId,
        'change_already_running',
        scopeOf(app),
      ),
      'change_not_found',
    );
    expect(
      (await directChangeService.listChangeHistory(other.projectId, scopeOf(app))).entries,
    ).toEqual([]);
    expect(await rows()).toEqual(before);
  });
});

describe('the thread and turn leaves', () => {
  it('keeps one thread per app, and its turns in the order they were written', async () => {
    const scope = <T>(fn: Parameters<typeof withWorkspaceServiceContext<T>>[1]) =>
      withWorkspaceServiceContext(app.workspaceId, fn);
    const key = { workspaceId: app.workspaceId, projectRepositoryId: app.repositoryId };

    expect(
      await scope((tx) =>
        directChangeThreadRepository.findByProjectRepository(app.repositoryId, tx),
      ),
    ).toBeNull();
    // Two writers at once: one row, no unique violation for the loser to catch.
    const written = await Promise.all(
      [0, 1].map(() => scope((tx) => directChangeThreadRepository.insertIfAbsent(key, tx))),
    );
    expect(written.sort()).toEqual([0, 1]);
    const thread = await scope((tx) =>
      directChangeThreadRepository.findByProjectRepository(app.repositoryId, tx),
    );
    expect(thread).toMatchObject(key);
    expect(await scope((tx) => directChangeThreadRepository.lockById(thread!.id, tx))).toEqual({
      id: thread!.id,
    });
    expect(await scope((tx) => directChangeThreadRepository.lockById('nope', tx))).toBeNull();

    expect(
      await scope((tx) => directChangeTurnRepository.findLastByThread(thread!.id, tx)),
    ).toBeNull();
    await scope(async (tx) => {
      await directChangeTurnRepository.insert(
        {
          workspaceId: app.workspaceId,
          threadId: thread!.id,
          seq: 1,
          role: 'user',
          kind: 'message',
          text: 'Add a due date',
          jobId: 'job-1',
        },
        tx,
      );
      await directChangeTurnRepository.insert(
        {
          workspaceId: app.workspaceId,
          threadId: thread!.id,
          seq: 2,
          role: 'assistant',
          kind: 'clarifying_question',
          text: 'On every task?',
          detail: [{ text: 'Every task?', suggestedAnswers: ['Yes', 'Only new ones'] }],
          jobId: 'job-1',
        },
        tx,
      );
    });
    const turns = await scope((tx) => directChangeTurnRepository.listByThread(thread!.id, tx));
    expect(turns.map((t) => [t.seq, t.role, t.kind])).toEqual([
      [1, 'user', 'message'],
      [2, 'assistant', 'clarifying_question'],
    ]);
    expect(turns[1]!.detail).toEqual([
      { text: 'Every task?', suggestedAnswers: ['Yes', 'Only new ones'] },
    ]);
    expect(
      await scope((tx) => directChangeTurnRepository.findLastByThread(thread!.id, tx)),
    ).toMatchObject({ seq: 2 });
    expect(
      await scope((tx) =>
        directChangeTurnRepository.findByJob(thread!.id, 'job-1', 'assistant', tx),
      ),
    ).toMatchObject({ seq: 2 });
    expect(
      await scope((tx) =>
        directChangeTurnRepository.findByJob(thread!.id, 'job-2', 'assistant', tx),
      ),
    ).toBeNull();
  });
});
