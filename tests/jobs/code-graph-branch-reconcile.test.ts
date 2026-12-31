import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { codeGraphForward } from '@/lib/jobs/definitions/codeGraphForward';
import {
  CODE_GRAPH_BRANCH_RECONCILE_CRON,
  codeGraphBranchReconcile,
} from '@/lib/jobs/definitions/codeGraphBranchReconcile';
import { jobDefinitions } from '@/lib/jobs/registry';
import { jobSchedules } from '@/lib/jobs/schedules';
import {
  codeGraphBranchReconcileService,
  type CodeGraphBranchReconcileReport,
} from '@/lib/services/codeGraphBranchReconcileService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../helpers/db';
import { JobTestEngine, captureJobEvents } from '../helpers/jobs';
import { organizationIdOf } from '../helpers/organizationOf';

// `system.code-graph-branch-reconcile` (MOTIR-13543 · bug MOTIR-13537): its
// registration, and the bug's reproduction end to end. A branch the code graph
// holds whose pull request merged, with the merged report lost, is listed by the
// relay; the pass enqueues ONE merged forward; and the real
// `system.code-graph-forward` job sends that forward to motir-ai. motir-ai and
// GitHub are stubbed at `fetch`, the App's token mint is mocked, Postgres is real.

vi.mock('@/lib/github/appAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/appAuth')>()),
  mintInstallationToken: vi.fn(async () => ({
    token: 'ghs_test',
    expiresAt: new Date(Date.now() + 3_600_000),
  })),
}));

const JOB = 'system.code-graph-branch-reconcile';
const FORWARD = 'system.code-graph-forward';
const AI = 'https://ai.example.test';
const REF = 'subtask/MOTIR-1-left-behind';
const UPDATED = '2026-12-20T10:00:05Z';
const MERGED_AT = '2026-12-20T10:00:00Z';

let forwardPosts: { path: string; body: unknown }[];
let organizationId: string;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** motir-ai's relay and forward route, and GitHub's listing of the one head. */
async function routedFetch(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  // The repository's open pull requests: none, the one head's pull request merged.
  if (url.origin !== AI && !url.searchParams.has('head')) return json([]);
  if (url.origin !== AI) {
    return json([
      {
        number: 4321,
        state: 'closed',
        merged_at: MERGED_AT,
        updated_at: UPDATED,
        head: { ref: REF, repo: { id: 101 } },
      },
    ]);
  }
  if (url.pathname === '/v1/code-graph/unreported-branches') {
    return json({
      branches: [{ ref: REF, lastPushedAt: '2026-12-19T08:00:00.000Z' }],
      nextCursor: null,
    });
  }
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  forwardPosts.push({ path: url.pathname, body });
  return json({
    ref: body['ref'],
    pullRequestNumber: body['pullRequestNumber'],
    outcome: 'recorded',
  });
}

/** Every public table's row count, to show the reconcile writes nothing of its own. */
async function rowCounts(): Promise<Record<string, number>> {
  const rows = await adminDb.$queryRawUnsafe<{ t: string; n: number }[]>(`
    SELECT table_name AS t,
           (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', table_name), false, true, '')))[1]::text::int AS n
      FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`);
  return Object.fromEntries(rows.map((r) => [r.t, r.n]));
}

beforeEach(async () => {
  await adminDb.$executeRawUnsafe(
    'TRUNCATE TABLE "github_repo", "github_installation" RESTART IDENTITY CASCADE',
  );
  await truncateAuthTables();
  await truncateJobRuns();
  vi.stubEnv('MOTIR_AI_URL', AI);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
  forwardPosts = [];
  vi.stubGlobal('fetch', vi.fn(routedFetch));

  const user = await usersService.createUser({
    email: 'cgbr-job@example.com',
    password: 'hunter2hunter2',
    name: 'Owner',
  });
  const { workspace } = await workspacesService.createWorkspace({
    name: 'WS',
    ownerUserId: user.id,
  });
  organizationId = await organizationIdOf(workspace.id);
  const installation = await adminDb.githubInstallation.create({
    data: {
      installationId: 'inst-a',
      workspaceId: workspace.id,
      accountLogin: 'acme',
      accountType: 'Organization',
      provider: 'github',
    },
  });
  await adminDb.githubRepo.create({
    data: {
      installationId: installation.id,
      workspaceId: workspace.id,
      organizationId,
      repoId: '101',
      owner: 'acme',
      name: 'web',
      defaultBranch: 'main',
      provider: 'github',
    },
  });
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

describe('system.code-graph-branch-reconcile is a registered cron job', () => {
  it('is served, scheduled every six hours, catches up to the latest fire and retries as idempotent', () => {
    expect(jobDefinitions).toContain(codeGraphBranchReconcile);
    expect(CODE_GRAPH_BRANCH_RECONCILE_CRON).toBe('45 */6 * * *');
    expect(codeGraphBranchReconcile).toMatchObject({
      id: JOB,
      cron: '45 */6 * * *',
      catchUp: 'latest',
      retryPolicy: 'idempotent',
    });
    expect(jobSchedules()).toContainEqual({ functionId: JOB, cron: '45 */6 * * *' });
    // On a slot of its own.
    expect(jobSchedules().filter((s) => s.cron === CODE_GRAPH_BRANCH_RECONCILE_CRON)).toHaveLength(
      1,
    );
  });

  it("returns the service's pass report as its reconcile-branches-v2 step result", async () => {
    const captured = captureJobEvents();
    const outcome = await new JobTestEngine({ function: codeGraphBranchReconcile }).execute();
    expect(outcome.error).toBeUndefined();
    const report = outcome.result as CodeGraphBranchReconcileReport;
    expect(report.repos).toEqual([
      expect.objectContaining({
        repoRef: 'acme/web',
        organizationId,
        outcome: 'reconciled',
        listed: 1,
        forwarded: { open: 0, closed: 0, merged: 1, retire: 0 },
      }),
    ]);
    const stepIds = outcome.ctx.step.run.mock.calls.map((c) => c[0] as string);
    expect(stepIds).toContain('reconcile-branches-v2');
    expect(captured.events.filter((e) => e.name === FORWARD)).toHaveLength(1);

    const run = await adminDb.jobRun.findFirstOrThrow({ where: { functionId: JOB } });
    expect(run).toMatchObject({
      eventName: `scheduled.${JOB}`,
      status: 'succeeded',
      workspaceId: null,
    });
    expect(run.output).toEqual(JSON.parse(JSON.stringify(report)));
  });

  it('a pass that fails for every repository at once fails the run', async () => {
    vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', '');
    const outcome = await new JobTestEngine({ function: codeGraphBranchReconcile }).execute();
    expect(outcome.error).toBeInstanceOf(Error);
    expect(outcome.result).toBeUndefined();
  });
});

describe('the reproduction: a merged report that was lost is sent again', () => {
  it('one merged forward is enqueued, the forward job sends it, and a second pass repeats it writing no row', async () => {
    const captured = captureJobEvents();
    const before = await rowCounts();

    const first = await codeGraphBranchReconcileService.reconcile();
    const firstForwards = captured.events.filter((e) => e.name === FORWARD);
    expect(firstForwards).toEqual([
      {
        name: FORWARD,
        data: {
          kind: 'pull_request_state',
          coreOrganizationId: organizationId,
          repoRef: 'acme/web',
          ref: REF,
          pullRequestNumber: 4321,
          state: 'merged',
          mergedAt: MERGED_AT,
          reportedAt: UPDATED,
        },
      },
    ]);

    const second = await codeGraphBranchReconcileService.reconcile();
    expect(captured.events.filter((e) => e.name === FORWARD).slice(1)).toEqual(firstForwards);
    expect(second).toEqual(first);
    expect(await rowCounts()).toEqual(before);

    // The enqueued event, run through the real forward job, reaches motir-ai once.
    const outcome = await new JobTestEngine({
      function: codeGraphForward,
      events: [firstForwards[0]!],
    }).execute();
    expect(outcome.error).toBeUndefined();
    expect(forwardPosts).toEqual([
      {
        path: '/v1/code-graph/pull-request-state',
        body: expect.objectContaining({
          coreOrganizationId: organizationId,
          repoRef: 'acme/web',
          ref: REF,
          pullRequestNumber: 4321,
          state: 'merged',
          mergedAt: MERGED_AT,
          reportedAt: UPDATED,
        }),
      },
    ]);
  });
});

describe('the reproduction: a draft the code graph stored as ready is put right (MOTIR-13832)', () => {
  const DRAFT_REF = 'claude/project-thread-fe91hz';
  const OPENED = '2026-12-29T02:35:51Z';
  const UPDATED_SINCE = '2026-12-29T02:36:10Z';

  it('without a new GitHub event, the next pass reports it a draft and its branch goes', async () => {
    // The code graph as motir-codegraph's pull-request-state route keeps it: a report
    // is stored only when newer than the stored one, and a stored draft lets the
    // branch go. The row was written before the draft flag existed.
    const stored = { state: 'open', draft: false, reportedAt: OPENED };
    const heads = new Set([DRAFT_REF]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.origin !== AI) {
          return json([
            {
              number: 252,
              state: 'open',
              draft: true,
              updated_at: UPDATED_SINCE,
              head: { ref: DRAFT_REF, repo: { id: 101 } },
            },
          ]);
        }
        // The branch HAS a report, so the unreported list never names it.
        if (url.pathname === '/v1/code-graph/unreported-branches') {
          return json({ branches: [], nextCursor: null });
        }
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const ref = body['ref'] as string;
        const answer = (outcome: string) => json({ ref, pullRequestNumber: 252, outcome });
        if (!heads.has(ref)) return answer('unknown_ref');
        const reportedAt = body['reportedAt'] as string;
        if (Date.parse(reportedAt) <= Date.parse(stored.reportedAt)) return answer('stale');
        const draft = body['draft'] === true;
        Object.assign(stored, { state: body['state'], draft, reportedAt });
        if (draft) heads.delete(ref);
        return answer('recorded');
      }),
    );
    const captured = captureJobEvents();
    const sendAll = async () => {
      const events = captured.events.filter((e) => e.name === FORWARD);
      captured.events.length = 0;
      const results: unknown[] = [];
      for (const event of events) {
        const run = await new JobTestEngine({
          function: codeGraphForward,
          events: [event],
        }).execute();
        expect(run.error).toBeUndefined();
        results.push(run.result);
      }
      return results;
    };

    await codeGraphBranchReconcileService.reconcile();
    expect(await sendAll()).toEqual([{ kind: 'pull_request_state', outcome: 'recorded' }]);
    expect(stored).toEqual({ state: 'open', draft: true, reportedAt: UPDATED_SINCE });
    expect(heads.size).toBe(0);

    // Once it is right, the next pass settles at once and waits for nothing.
    await codeGraphBranchReconcileService.reconcile();
    expect(await sendAll()).toEqual([{ kind: 'pull_request_state', outcome: 'unknown_ref' }]);
  });
});
