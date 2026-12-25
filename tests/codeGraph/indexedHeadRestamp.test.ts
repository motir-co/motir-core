import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { githubProvider } from '@/lib/git/providers/github';
import { db } from '@/lib/db';
import { codeGraphDriftSweep } from '@/lib/jobs/definitions/codeGraphDriftSweep';
import { codeGraphDriftService, RESTAMP_BATCH } from '@/lib/services/codeGraphDriftService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../helpers/db';
import {
  HANDOFF_HEAD,
  HANDOFF_OLDER,
  handoffWorld,
  publishedAt,
  statusAnswer,
  stubIndexHandoff,
} from '../helpers/indexHandoff';
import { seedIndexWorkspace } from '../helpers/indexFleet';
import { JobTestEngine } from '../helpers/jobs';

// THE RE-STAMP (MOTIR-13501): a repository whose graph reached the default branch's
// head after its index run had ended. No run is left to record it, so the drift sweep
// asks motir-ai and stamps the head. Real Postgres; motir-ai stubbed at the HTTP boundary.

const PUBLISHED = '2026-12-25T01:01:27.000Z';

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
  stubIndexHandoff();
  handoffWorld.statuses = [publishedAt(HANDOFF_HEAD, PUBLISHED)];
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

type RowData = Parameters<typeof adminDb.githubRepo.updateMany>[0]['data'];

/** Repositories stamped at the older commit with the head at the newer, and no run. */
async function seedStale(slug: string, data: RowData = {}, names = ['motir-core']) {
  const seeded = await seedIndexWorkspace(
    slug,
    1,
    names.map((name) => ({ owner: 'moooon', name })),
  );
  await adminDb.githubRepo.updateMany({
    data: {
      indexedHeadSha: HANDOFF_OLDER,
      defaultBranchHeadSha: HANDOFF_HEAD,
      indexedAt: new Date('2026-12-25T00:58:07.000Z'),
      indexRetryAttempts: 2,
      ...data,
    },
  });
  return seeded;
}

const row = () => adminDb.githubRepo.findFirstOrThrow({ where: { name: 'motir-core' } });

describe('restampIndexedHeads', () => {
  it('stamps the head the graph is already at, with the time it published', async () => {
    await seedStale('restamp-ok');

    expect(await codeGraphDriftService.restampIndexedHeads()).toEqual({
      scanned: 1,
      restamped: 1,
      unchanged: 0,
      failed: 0,
    });
    const after = await row();
    expect(after.indexedHeadSha).toBe(HANDOFF_HEAD);
    expect(after.indexedAt).toEqual(new Date(PUBLISHED));
    expect(after.indexRetryAttempts).toBe(0);
    expect(handoffWorld.statusReads).toEqual([
      { coreOrganizationId: after.organizationId, repoRef: 'moooon/motir-core' },
    ]);
    // Nothing is left to ask about on the next tick.
    expect((await codeGraphDriftService.restampIndexedHeads()).scanned).toBe(0);
  });

  it.each([
    ['at another commit', publishedAt(HANDOFF_OLDER)],
    ['absent', statusAnswer()],
  ])('leaves the row alone when the graph is %s', async (_name, status) => {
    await seedStale('restamp-behind');
    handoffWorld.statuses = [status];
    expect(await codeGraphDriftService.restampIndexedHeads()).toMatchObject({
      scanned: 1,
      unchanged: 1,
    });
    expect((await row()).indexedHeadSha).toBe(HANDOFF_OLDER);
  });

  it.each<[string, RowData]>([
    ['a run is indexing it', { indexingRunId: 'run-live' }],
    ['its indexing is paused', { indexPausedReason: 'paused_ai_plan_required' }],
    ['it is archived', { archived: true }],
    ['it is retired', { retiredAt: new Date() }],
    ['it is already at the head', { indexedHeadSha: HANDOFF_HEAD }],
    ['it was never indexed', { indexedHeadSha: null }],
    ['its head is unknown', { defaultBranchHeadSha: null }],
  ])('does not ask about a repository when %s', async (_name, data) => {
    await seedStale('restamp-skip', data);
    expect((await codeGraphDriftService.restampIndexedHeads()).scanned).toBe(0);
    expect(handoffWorld.statusReads).toEqual([]);
  });

  it.each<[string, RowData]>([
    ['a push moved the head', { defaultBranchHeadSha: 'f00d'.padEnd(40, '7') }],
    ['a run claimed the repository', { indexingRunId: 'run-new' }],
  ])('writes nothing when %s while the status was read', async (_name, data) => {
    await seedStale('restamp-race');
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      await adminDb.githubRepo.updateMany({ data });
      return answer(url, init);
    });
    expect(await codeGraphDriftService.restampIndexedHeads()).toMatchObject({
      restamped: 0,
      unchanged: 1,
    });
    expect((await row()).indexedHeadSha).toBe(HANDOFF_OLDER);
  });

  it('passes over one repository whose status is refused', async () => {
    await seedStale('restamp-refused', {}, ['motir-core', 'motir-ai']);
    const answer = globalThis.fetch;
    let calls = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls += 1;
      return calls === 1
        ? new Response(JSON.stringify({ code: 'bad_request', status: 400, title: 'no' }), {
            status: 400,
          })
        : answer(url, init);
    });
    expect(await codeGraphDriftService.restampIndexedHeads()).toEqual({
      scanned: 2,
      restamped: 1,
      unchanged: 0,
      failed: 1,
    });
  });

  it('ends the tick when motir-ai cannot be reached', async () => {
    await seedStale('restamp-down', {}, ['motir-core', 'motir-ai']);
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', down);
    expect(await codeGraphDriftService.restampIndexedHeads()).toMatchObject({
      scanned: 2,
      failed: 1,
    });
    expect(down).toHaveBeenCalledTimes(1);
  });

  it('is bounded per tick', async () => {
    await seedStale('restamp-bound', {}, ['a', 'b', 'c']);
    expect((await codeGraphDriftService.restampIndexedHeads(2)).scanned).toBe(2);
    expect(RESTAMP_BATCH).toBe(25);
  });
});

describe('system.code-graph-drift-sweep', () => {
  it('re-stamps before it counts, so a current graph costs no comparison', async () => {
    await seedStale('restamp-sweep');
    const compare = vi.spyOn(githubProvider, 'compareCommits');

    const run = await new JobTestEngine({ function: codeGraphDriftSweep }).execute({
      events: [{ name: 'system.code-graph-drift-sweep', data: {} }],
    });

    expect(run.error).toBeUndefined();
    expect(run.result).toMatchObject({ scanned: 0 });
    expect((await row()).indexedHeadSha).toBe(HANDOFF_HEAD);
    expect(compare).not.toHaveBeenCalled();
  });
});
