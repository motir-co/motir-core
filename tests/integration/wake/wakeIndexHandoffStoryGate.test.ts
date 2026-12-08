import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangedFilesResult } from '@/lib/git';
import { githubProvider } from '@/lib/git/providers/github';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { db } from '@/lib/db';
import { codeGraphIndex } from '@/lib/jobs/definitions/codeGraphIndex';
import { codeGraphPrHeadIndex } from '@/lib/jobs/definitions/codeGraphPrHeadIndex';
import { codeGraphRefresh } from '@/lib/jobs/definitions/codeGraphRefresh';
import type { JobContext } from '@/lib/jobs/defineJob';
import { isJobRunDefer } from '@/lib/jobs/engine/defer';
import { IndexHandoffFailedError } from '@/lib/jobs/indexHandoffSteps';
import { jobServices } from '@/lib/jobs/services';
import type { CodeGraphPrHeadIndexData } from '@/lib/jobs/types';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../../helpers/db';
import {
  indexEventFor,
  INDEX_AI_URL,
  INDEX_SERVICE_TOKEN,
  refreshEventFor,
  seedIndexWorkspace,
} from '../../helpers/indexFleet';
import {
  HANDOFF_HEAD,
  HANDOFF_OLDER,
  handoffWorld,
  livePullRequest,
  publishedAt,
  stubIndexHandoff,
} from '../../helpers/indexHandoff';
import { JobTestEngine } from '../../helpers/jobs';
import {
  asleep,
  commandsFor,
  drive,
  installWakeWorld,
  logsOf,
  raisesOf,
  startsAnswering,
  useVirtualTime,
  world,
} from './_wakeWorld';

// ═══════════════════════════════════════════════════════════════════════════════
// THE WAKE STORY GATE — the push hand-off (MOTIR-12668, story MOTIR-12567)
// ═══════════════════════════════════════════════════════════════════════════════
//
// The index hand-off over the REAL wake service and hold: the shared hand-off
// world (`tests/helpers/indexHandoff.ts`) answers motir-ai and GitHub and records
// every hand-off body; `./_wakeWorld.ts` wraps it with ECS, the awake-gated origins
// and virtual time. A default-branch push runs the index hand-off steps
// (`runIndexHandoffSteps`, through `system.code-graph-refresh`); a branch head runs
// `system.code-graph-pr-head-index`, the one hand-off that wakes with the
// default-branch flag off. The body must be recorded exactly ONCE, and only once
// the code-graph API has a running healthy task in the fake.

const REPO = { owner: 'moooon', name: 'motir-core' };

/** The hand-off bodies recorded while the code-graph API was awake, and while it was not. */
const handoffPosts = () =>
  world.requests.filter((r) => r.url.endsWith('/v1/code-graph/index-handoff'));

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
  _resetInstallationTokenCache();
  stubIndexHandoff();
  installWakeWorld({ conversation: INDEX_AI_URL });
  useVirtualTime();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const clean = (): ChangedFilesResult =>
  ({
    outcome: 'ok',
    base: HANDOFF_OLDER,
    head: HANDOFF_HEAD,
    files: [{ path: 'a.ts', status: 'modified' }],
    truncated: false,
    baseSha: HANDOFF_OLDER,
    headSha: HANDOFF_HEAD,
  }) as ChangedFilesResult;

/** A repository whose stamped head is one commit behind, as a push finds it. */
async function seedBehind(slug: string) {
  vi.spyOn(githubProvider, 'listChangedFiles').mockResolvedValue(clean());
  const seeded = await seedIndexWorkspace(slug, 1);
  await adminDb.githubRepo.updateMany({
    where: REPO,
    data: { indexedHeadSha: HANDOFF_OLDER },
  });
  return seeded;
}

/** A push to the default branch, through the refresh job and its index hand-off steps. */
function runPush(seeded: { installationId: string; workspaceId: string }) {
  const event = refreshEventFor(seeded);
  return new JobTestEngine({ function: codeGraphRefresh }).execute({
    events: [{ ...event, data: { ...event.data, refreshCause: 'push' as const } }],
  });
}

function prHeadEvent(seeded: { installationId: string; workspaceId: string }) {
  return {
    name: 'system.code-graph-pr-head-index' as const,
    id: `evt-pr-head-${seeded.installationId}`,
    data: {
      installationId: seeded.installationId,
      workspaceId: seeded.workspaceId,
      repoOwner: REPO.owner,
      repoName: REPO.name,
      defaultBranch: 'main',
      pullRequestNumber: 7,
      headRef: 'feature-x',
      baseRef: 'main',
    } satisfies CodeGraphPrHeadIndexData,
  };
}

/** One pass of a job's handler at a time, over one memo — the engine's `job_step`. */
function passesOf(
  handler: (ctx: JobContext, services: typeof jobServices) => unknown,
  event: unknown,
) {
  const memo = new Map<string, unknown>();
  const ctx = {
    event,
    step: {
      run: async (id: string, fn: () => unknown) => {
        if (memo.has(id)) return memo.get(id);
        const value = JSON.parse(JSON.stringify(await fn())) as unknown;
        memo.set(id, value);
        return value;
      },
      sleep: async () => undefined,
    },
    runId: 'run-wake-gate',
    attempt: 0,
  } as unknown as JobContext;
  return async (): Promise<
    { kind: 'deferred' } | { kind: 'done' } | { kind: 'threw'; error: unknown }
  > => {
    try {
      await handler(ctx, jobServices);
      return { kind: 'done' };
    } catch (err) {
      if (isJobRunDefer(err)) return { kind: 'deferred' };
      return { kind: 'threw', error: err };
    }
  };
}

describe('a push to the default branch, the code-graph services asleep', () => {
  it('raises the API, its worker and the precise worker once each, waits only for the API’s healthy task, and sends the hand-off ONCE', async () => {
    asleep('codegraph-api', { answersAfterMs: 6_000 });
    asleep('codegraph-worker');
    asleep('precise-worker');
    handoffWorld.statuses = [publishedAt(HANDOFF_HEAD)];

    // Seeded in real time, before the clock moves: only the job runs under `drive`.
    const seeded = await seedBehind('gate-push');
    const outcome = await drive(runPush(seeded));

    expect(outcome.error).toBeUndefined();
    expect(outcome.error).not.toBeInstanceOf(IndexHandoffFailedError);
    expect(handoffWorld.handoffs.map((h) => h['kind'])).toEqual(['push']);
    expect(handoffPosts()).toHaveLength(1);
    expect(handoffPosts()[0]!.awake.has('codegraph-api')).toBe(true);
    for (const service of ['codegraph-api', 'codegraph-worker', 'precise-worker'] as const) {
      expect(raisesOf(service), service).toHaveLength(1);
    }
    // Only the API is waited on; the two workers are raised and logged once each.
    expect(logsOf('codegraph-api')).toMatchObject([
      { trigger: 'index-handoff:push', outcome: 'answered' },
    ]);
    expect(Math.abs(logsOf('codegraph-api')[0]!.waitedMs! - 6_000)).toBeLessThanOrEqual(1_000);
    expect(logsOf('codegraph-worker')).toMatchObject([{ outcome: 'raised' }]);
    expect(logsOf('precise-worker')).toMatchObject([{ outcome: 'raised' }]);
    expect(commandsFor('codegraph-worker').filter((c) => c.name === 'ListTasksCommand')).toEqual(
      [],
    );
    // Nothing the hand-off logged carries the service token.
    expect(world.rawLines.some((l) => l.includes(INDEX_SERVICE_TOKEN))).toBe(false);
  });
});

describe('a pull request’s head, the code-graph services asleep', () => {
  it('raises the API and its worker, sends the hand-off once, and sends the precise worker no command at all', async () => {
    asleep('codegraph-api', { answersAfterMs: 4_000 });
    asleep('codegraph-worker');
    asleep('precise-worker');
    handoffWorld.pullRequest = livePullRequest();
    const seeded = await seedBehind('gate-prh');

    const run = await drive(
      new JobTestEngine({ function: codeGraphPrHeadIndex }).execute({
        events: [prHeadEvent(seeded)],
      }),
    );

    expect(run.error).toBeUndefined();
    expect(handoffWorld.handoffs).toHaveLength(1);
    expect(handoffWorld.handoffs[0]!['isDefaultBranch']).toBe(false);
    expect(handoffPosts()[0]!.awake.has('codegraph-api')).toBe(true);
    expect(raisesOf('codegraph-api')).toHaveLength(1);
    expect(raisesOf('codegraph-worker')).toHaveLength(1);
    expect(commandsFor('precise-worker')).toEqual([]);
  });
});

describe('a hand-off whose wake does not answer within the bound', () => {
  it('defers instead of failing, with no body ever sent; the pass after the API is healthy sends it once', async () => {
    asleep('codegraph-api', { neverAnswers: true });
    handoffWorld.statuses = [publishedAt(HANDOFF_HEAD)];
    const seeded = await seedIndexWorkspace('gate-defer', 1);
    const pass = passesOf(
      codeGraphIndex.handler as never,
      indexEventFor({ installationId: seeded.installationId, workspaceId: seeded.workspaceId }),
    );

    const first = await drive(pass());

    expect(first).toEqual({ kind: 'deferred' });
    expect(handoffWorld.handoffs).toEqual([]);
    expect(handoffWorld.tarballRefs).toEqual([]);
    expect(logsOf('codegraph-api')).toMatchObject([
      { trigger: 'index-handoff:first_index', outcome: 'timed_out' },
    ]);

    startsAnswering('codegraph-api');
    const second = await drive(pass());

    expect(second).toEqual({ kind: 'done' });
    expect(handoffWorld.handoffs).toHaveLength(1);
    expect(handoffPosts()).toHaveLength(1);
  });
});
