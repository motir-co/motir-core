import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_PLAN_INDEX_PAUSE_REASON } from '@/lib/ciFleet/indexAllowance';
import { db } from '@/lib/db';
import type { CommitComparison } from '@/lib/git/types';
import { githubProvider } from '@/lib/git/providers/github';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { codeGraphIndex } from '@/lib/jobs/definitions/codeGraphIndex';
import { codeGraphRefresh } from '@/lib/jobs/definitions/codeGraphRefresh';
import type { EngineJobDefinition, JobContext } from '@/lib/jobs/defineJob';
import { isJobRunDefer } from '@/lib/jobs/engine/defer';
import {
  handoffOverdue,
  INDEX_HANDOFF_COMPARE_RETRY_MS,
  INDEX_HANDOFF_DEADLINE_MS,
  INDEX_HANDOFF_MAX_WAIT_MS,
  INDEX_HANDOFF_POLL_INTERVAL_MS,
  INDEX_HANDOFF_QUEUED_POLL_INTERVAL_MS,
  IndexHandoffFailedError,
  settledOutcome,
} from '@/lib/jobs/indexHandoffSteps';
import { jobServices } from '@/lib/jobs/services';
import { jobRunRepository } from '@/lib/repositories/jobRunRepository';
import { aiPlanGateService } from '@/lib/services/aiPlanGateService';
import { codeGraphIndexService } from '@/lib/services/codeGraphIndexService';
import { firstAuditTriggerService } from '@/lib/services/firstAuditTriggerService';
import { scipUploadManagedCredentialService } from '@/lib/services/scipUploadManagedCredentialService';
import { withSystemContext } from '@/lib/workspaces/context';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../helpers/db';
import {
  failedAt,
  HANDOFF_HEAD,
  HANDOFF_OLDER,
  handoffWorld,
  maintenanceAt,
  publishedAt,
  queuedAt,
  runningAt,
  carriesSourceCredential,
  sourceDoorFor,
  statusAnswer,
  stubIndexHandoff,
  HANDOFF_AI_PATHS,
} from '../helpers/indexHandoff';
import { indexEventFor, refreshEventFor, seedIndexWorkspace } from '../helpers/indexFleet';
import { JobTestEngine } from '../helpers/jobs';

// THE INDEX HANDOFF (MOTIR-11883 · story MOTIR-11022).
//
// Both shipped jobs, `system.code-graph-index` and `system.code-graph-refresh`, over
// a REAL Postgres, with motir-ai and GitHub stubbed at the HTTP boundary
// (`tests/helpers/indexHandoff.ts`). The container path it replaced was deleted
// by MOTIR-12036.

const REPO_OWNER = 'moooon';
const REPO_NAME = 'motir-core';
const REPO_REF = `${REPO_OWNER}/${REPO_NAME}`;

/** Every console line written while a case ran. */
const consoleLines: string[] = [];

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
  _resetInstallationTokenCache();
  stubIndexHandoff();
  consoleLines.length = 0;
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleLines.push(
        args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' '),
      );
    });
  }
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

const repoRow = () =>
  adminDb.githubRepo.findFirstOrThrow({
    where: { owner: REPO_OWNER, name: REPO_NAME },
    select: { indexPausedReason: true, indexedHeadSha: true, indexingRunId: true },
  });

const ledgerRows = (functionId: string) =>
  adminDb.jobRun.findMany({ where: { functionId }, orderBy: { startedAt: 'asc' } });

/** Run one job to completion through the harness (deferrals re-enter, as the engine does). */
async function runJob(def: EngineJobDefinition, slug: string) {
  const seeded = await seedIndexWorkspace(slug, 1);
  const eventFor = def.id === 'system.code-graph-index' ? indexEventFor : refreshEventFor;
  const engine = new JobTestEngine({ function: def });
  const outcome = await engine.execute({
    events: [eventFor({ installationId: seeded.installationId, workspaceId: seeded.workspaceId })],
  });
  // A thrown step (a deferral, a refusal) rejects its call; only the settled ones are memos.
  const settled = await Promise.allSettled(
    outcome.ctx.step.run.mock.results.map((r: { value: unknown }) => r.value),
  );
  const memos = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
  // Each step id once, in the order it was first reached: a deferred run re-enters from the top.
  const stepIds = [...new Set(outcome.ctx.step.run.mock.calls.map((c: unknown[]) => String(c[0])))];
  return { ...seeded, ...outcome, memos, stepIds };
}

/**
 * A run driven ONE PASS AT A TIME over one memo, so a case can count what each pass
 * did and move the clock between passes. The memo is the engine's `job_step`.
 */
async function passDriver(
  def: EngineJobDefinition,
  slug: string,
  /** Another run of a repository that is already seeded, with a memo of its own. */
  existing?: Awaited<ReturnType<typeof seedIndexWorkspace>>,
) {
  const seeded = existing ?? (await seedIndexWorkspace(slug, 1));
  const eventFor = def.id === 'system.code-graph-index' ? indexEventFor : refreshEventFor;
  const memo = new Map<string, unknown>();
  const ctx = {
    event: {
      ...eventFor({ installationId: seeded.installationId, workspaceId: seeded.workspaceId }),
    },
    step: {
      run: async (id: string, fn: () => unknown) => {
        if (memo.has(id)) return memo.get(id);
        const value = JSON.parse(JSON.stringify(await fn())) as unknown;
        memo.set(id, value);
        return value;
      },
      sleep: async () => undefined,
    },
    runId: `run-${slug}`,
    attempt: 0,
  } as unknown as JobContext;
  /** How long each deferred pass asked to wait, in order. */
  const waits: number[] = [];
  const pass = async (): Promise<
    { kind: 'deferred' } | { kind: 'done'; result: unknown } | { kind: 'threw'; error: Error }
  > => {
    try {
      return { kind: 'done', result: await def.handler(ctx, jobServices) };
    } catch (err) {
      if (isJobRunDefer(err)) {
        waits.push(err.resumeAt.getTime() - Date.now());
        return { kind: 'deferred' };
      }
      return { kind: 'threw', error: err as Error };
    }
  };
  return { ...seeded, memo, pass, waits };
}

/** A handoff memo at the head, handed at a fixed instant. */
const HANDED = { commitSha: HANDOFF_HEAD, handedAt: '2026-11-22T10:00:00.000Z' };

const leaksUrl = (value: unknown): boolean =>
  carriesSourceCredential(JSON.stringify(value ?? null));

// ── the first index ──────────────────────────────────────────────────────────

describe('system.code-graph-index hands a first_index off and settles on the published head', () => {
  it('resolves, claims, reads the live head, hands off at it, polls until published, then audits', async () => {
    handoffWorld.statuses = [runningAt(HANDOFF_HEAD), publishedAt(HANDOFF_HEAD)];
    const deriveFirstAudit = vi.spyOn(firstAuditTriggerService, 'deriveFirstAudit');
    const maintain = vi.spyOn(scipUploadManagedCredentialService, 'maintainAfterIndex');

    const run = await runJob(codeGraphIndex, 'handoff-first');

    expect(run.error).toBeUndefined();
    expect(run.result).toEqual({
      indexed: true,
      repoRef: REPO_REF,
      projectsIndexed: 1,
      indexedBy: 'motir-codegraph',
    });
    // Once for the run, and once more at the handoff (MOTIR-13769).
    expect(handoffWorld.headReads).toEqual(['main', 'main']);
    // ⚠️ THE URL IS MINTED AT THE COMMIT, NEVER AT THE BRANCH NAME.
    expect(handoffWorld.tarballRefs).toEqual([HANDOFF_HEAD]);
    expect(handoffWorld.handoffs).toEqual([
      {
        coreOrganizationId: expect.any(String),
        coreWorkspaceId: run.workspaceId,
        coreProjectId: run.projectIds[0],
        repoRef: REPO_REF,
        kind: 'first_index',
        commitSha: HANDOFF_HEAD,
        ref: 'main',
        sourceUrl: sourceDoorFor(HANDOFF_HEAD),
      },
    ]);
    expect(handoffWorld.statusReads).toHaveLength(2);
    expect(handoffWorld.statusReads[0]).toEqual({
      coreOrganizationId: handoffWorld.handoffs[0]!['coreOrganizationId'],
      repoRef: REPO_REF,
    });
    expect(run.stepIds).toEqual([
      'job-run:start',
      'resolve-target-v2',
      'index-allowance',
      'index-ai-plan',
      'index-head-v1',
      'index-handoff-v1',
      'index-baseline-v1',
      'cancel-offboarding',
      'derive-first-audit',
      'maintain-scip-upload-credential',
      'job-run:succeeded',
    ]);
    expect(deriveFirstAudit).toHaveBeenCalledWith({
      workspaceId: run.workspaceId,
      repoRef: REPO_REF,
    });
    // MOTIR-12357: Motir's upload-credential pass over the repository's rows.
    expect(maintain).toHaveBeenCalledWith({ workspaceId: run.workspaceId, repoRef: REPO_REF });

    // The head is stamped, the claim released, and the ledger reads the repository indexed.
    const row = await repoRow();
    expect(row.indexedHeadSha).toBe(HANDOFF_HEAD);
    expect(row.indexingRunId).toBeNull();
    const [ledger] = await ledgerRows('system.code-graph-index');
    expect(ledger!.status).toBe('succeeded');
    expect(ledger!.output).toMatchObject({ repoRef: REPO_REF, indexedBy: 'motir-codegraph' });
    const indexed = await withSystemContext((tx) =>
      jobRunRepository.listSucceededCodeGraphIndexRepoRefs(run.workspaceId, tx),
    );
    expect(indexed).toContain(REPO_REF);
  });

  // The deleted container path's modules and client calls are held absent by the
  // story's closing searches (MOTIR-12041) and the typechecker; this holds the
  // behaviour: both jobs run with nothing but the handoff world to answer them.
  it('the container path is gone: both jobs run on the handoff world alone (MOTIR-12036)', async () => {
    const index = await runJob(codeGraphIndex, 'handoff-nofleet-a');
    const refresh = await runJob(codeGraphRefresh, 'handoff-nofleet-b');

    expect(index.error).toBeUndefined();
    expect(refresh.error).toBeUndefined();
    // No run credential and no run verdict: only the handoff world's paths.
    expect(handoffWorld.aiPaths.filter((p) => !HANDOFF_AI_PATHS.includes(p))).toEqual([]);
  });
});

// ── the refresh ──────────────────────────────────────────────────────────────

describe('system.code-graph-refresh hands off as a refresh, whatever enqueued it', () => {
  // Every trigger — the GitHub and GitLab push webhooks, the stale-session refresh
  // and the catch-up sweep — enqueues the SAME `CodeGraphRefreshData` payload under
  // the same event, so each reaches this one body unchanged.
  it.each(['github-push', 'gitlab-push', 'stale-session', 'catch-up'])(
    'the %s payload hands off with kind refresh',
    async (trigger) => {
      const run = await runJob(codeGraphRefresh, `handoff-refresh-${trigger}`);
      expect(run.error).toBeUndefined();
      expect(run.result).toMatchObject({ indexed: true, indexedBy: 'motir-codegraph' });
      expect(handoffWorld.handoffs.map((h) => h['kind'])).toEqual(['refresh']);
      expect(run.stepIds).not.toContain('derive-first-audit');
      expect(run.stepIds).not.toContain('maintain-scip-upload-credential');
    },
  );

  it('keeps its event and retry policy, and declares no debounce (MOTIR-11884)', () => {
    expect(codeGraphRefresh.id).toBe('system.code-graph-refresh');
    expect(codeGraphRefresh.trigger).toBe('system.code-graph-refresh');
    expect(codeGraphRefresh.retryPolicy).toBe('idempotent');
    expect(codeGraphRefresh.debounce).toBeUndefined();
  });

  it('the two jobs share one step shape, except the first-audit and upload-credential steps', async () => {
    const index = await runJob(codeGraphIndex, 'handoff-parity-a');
    const refresh = await runJob(codeGraphRefresh, 'handoff-parity-b');
    const indexOnly = new Set(['derive-first-audit', 'maintain-scip-upload-credential']);
    expect(index.stepIds.filter((id) => !indexOnly.has(id))).toEqual(refresh.stepIds);
  });
});

// ── the source URL is a bearer secret ─────────────────────────────────────────

describe('the source URL reaches motir-ai and nowhere else', () => {
  it('appears in no memo, no ledger output and no console line of a published run', async () => {
    handoffWorld.statuses = [runningAt(HANDOFF_HEAD), publishedAt(HANDOFF_HEAD)];
    const run = await runJob(codeGraphIndex, 'handoff-secret-ok');

    expect(handoffWorld.handoffs[0]!['sourceUrl']).toEqual(sourceDoorFor(HANDOFF_HEAD));
    expect(run.memos.filter(leaksUrl)).toEqual([]);
    const ledger = await ledgerRows('system.code-graph-index');
    expect(ledger.filter((row) => leaksUrl(row))).toEqual([]);
    expect(consoleLines.filter(carriesSourceCredential)).toEqual([]);
  });

  it('appears in no error message, memo or console line of a refused handoff', async () => {
    handoffWorld.handoff = 'refused';
    const run = await runJob(codeGraphIndex, 'handoff-secret-refused');

    expect(run.error).toBeDefined();
    expect(handoffWorld.handoffs[0]!['sourceUrl']).toEqual(sourceDoorFor(HANDOFF_HEAD));
    expect(carriesSourceCredential(`${run.error!.message} ${String(run.error!.stack)}`)).toBe(
      false,
    );
    expect(run.memos.filter(leaksUrl)).toEqual([]);
    const ledger = await ledgerRows('system.code-graph-index');
    expect(ledger.filter((row) => leaksUrl(row))).toEqual([]);
    expect(ledger.some((row) => row.status === 'succeeded')).toBe(false);
    expect(consoleLines.filter(carriesSourceCredential)).toEqual([]);
  });
});

// ── the two policy gates ──────────────────────────────────────────────────────

describe('the allowance and the AI plan pause before anything is claimed or sent', () => {
  it('an allowance stop pauses with its reason, sends nothing, and a later run lifts it and hands off', async () => {
    handoffWorld.allowanceOutcome = 'hard_stop_allowance_exhausted';
    const stopped = await runJob(codeGraphIndex, 'handoff-allowance');

    expect(stopped.result).toEqual({
      indexed: false,
      reason: 'paused_index_allowance_exhausted',
    });
    expect((await repoRow()).indexPausedReason).toBe('paused_index_allowance_exhausted');
    expect(handoffWorld.handoffs).toEqual([]);
    expect(handoffWorld.tarballRefs).toEqual([]);
    const [row] = await ledgerRows('system.code-graph-index');
    expect(row!.status).toBe('succeeded');
    expect(row!.output).not.toHaveProperty('repoRef');

    // The catch-up sweep's resume: the allowance clears, the run lifts and hands off.
    handoffWorld.allowanceOutcome = 'ok';
    const engine = new JobTestEngine({ function: codeGraphIndex });
    const resumed = await engine.execute({
      events: [
        indexEventFor({
          installationId: stopped.installationId,
          workspaceId: stopped.workspaceId,
          eventId: 'evt-handoff-allowance-resume',
        }),
      ],
    });
    expect(resumed.result).toMatchObject({ indexed: true });
    expect((await repoRow()).indexPausedReason).toBeNull();
    expect(handoffWorld.handoffs).toHaveLength(1);
  });

  it('no paid AI plan pauses with AI_PLAN_INDEX_PAUSE_REASON and sends nothing', async () => {
    vi.spyOn(aiPlanGateService, 'hasPaidAiPlan').mockResolvedValue(false);
    const run = await runJob(codeGraphIndex, 'handoff-noplan');

    expect(run.result).toEqual({ indexed: false, reason: AI_PLAN_INDEX_PAUSE_REASON });
    expect((await repoRow()).indexPausedReason).toBe(AI_PLAN_INDEX_PAUSE_REASON);
    expect(handoffWorld.handoffs).toEqual([]);
    const [row] = await ledgerRows('system.code-graph-index');
    expect(row!.output).not.toHaveProperty('repoRef');
  });

  it('an unknown plan answer defers, unrecorded, and the next pass asks again', async () => {
    const ask = vi
      .spyOn(aiPlanGateService, 'hasPaidAiPlan')
      .mockResolvedValueOnce('unknown')
      .mockResolvedValue(true);
    const driver = await passDriver(codeGraphIndex, 'handoff-planunknown');

    expect(await driver.pass()).toEqual({ kind: 'deferred' });
    expect(driver.memo.has('index-ai-plan')).toBe(false);
    expect((await repoRow()).indexPausedReason).toBeNull();
    expect(handoffWorld.handoffs).toEqual([]);

    expect(await driver.pass()).toMatchObject({ kind: 'done', result: { indexed: true } });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('a host the resolver cannot serve ends provider_cannot_index before any gate', async () => {
    vi.spyOn(codeGraphIndexService, 'resolveIndexTarget').mockResolvedValue({
      indexed: false,
      reason: 'provider_cannot_index',
    });
    const run = await runJob(codeGraphIndex, 'handoff-provider');

    expect(run.result).toEqual({ indexed: false, reason: 'provider_cannot_index' });
    expect(run.stepIds).toEqual(['job-run:start', 'resolve-target-v2', 'job-run:succeeded']);
    expect(handoffWorld.aiPaths).toEqual([]);
  });
});

// ── settling on what the service reports ──────────────────────────────────────

describe('the run settles on the HANDED commit', () => {
  it('a retired size reason throws like any failure and pauses nothing (MOTIR-12509)', async () => {
    const message = 'The commit is too large to index: 120001 regular files (limit 100000).';
    handoffWorld.statuses = [failedAt(HANDOFF_HEAD, 'repository_too_large', message)];
    const run = await runJob(codeGraphIndex, 'handoff-size');

    expect(run.error).toBeInstanceOf(IndexHandoffFailedError);
    expect(run.error!.message).toContain('repository_too_large');
    expect((await repoRow()).indexPausedReason).toBeNull();
    const rows = await ledgerRows('system.code-graph-index');
    expect(rows.some((r) => r.status === 'succeeded')).toBe(false);
  });

  it('any other failure of the handed commit throws and leaves no succeeded row', async () => {
    handoffWorld.statuses = [
      failedAt(HANDOFF_HEAD, 'fetch_failed', 'The source could not be fetched.'),
    ];
    const run = await runJob(codeGraphIndex, 'handoff-failed');

    expect(run.error).toBeInstanceOf(IndexHandoffFailedError);
    expect(run.error!.message).toContain('fetch_failed');
    expect(run.error!.message).toContain('The source could not be fetched.');
    const rows = await ledgerRows('system.code-graph-index');
    expect(rows.some((r) => r.status === 'succeeded')).toBe(false);
  });

  it('a default branch refused for want of a pull request is a fault, never an end (MOTIR-13712)', async () => {
    handoffWorld.handoff = 'no_open_pull_request';
    const run = await runJob(codeGraphIndex, 'handoff-default-refused');

    expect(run.error).toBeDefined();
    expect(run.error!.message).toContain('the default branch was refused');
    const rows = await ledgerRows('system.code-graph-index');
    expect(rows.some((r) => r.status === 'succeeded')).toBe(false);
  });

  it('a failure of an OLDER commit is history, not this run’s outcome', () => {
    expect(settledOutcome(failedAt(HANDOFF_OLDER, 'fetch_failed', 'old') as never, HANDED)).toEqual(
      { kind: 'pending' },
    );
    expect(
      settledOutcome(
        statusAnswer({
          inProgressJob: (runningAt(HANDOFF_HEAD) as { inProgressJob: unknown }).inProgressJob,
          lastFailure: (failedAt(HANDOFF_HEAD, 'fetch_failed', 'x') as { lastFailure: unknown })
            .lastFailure,
        }) as never,
        HANDED,
      ),
    ).toEqual({ kind: 'pending' });
  });

  it('a failure of the handed commit from BEFORE the handoff is history while another job is ahead', () => {
    // The commit failed earlier and is handed off again; the service queued the new
    // job behind another one, so the status shows only the old failure.
    const before = '2026-11-22T09:59:59.000Z';
    const otherJob = (runningAt(HANDOFF_OLDER) as { inProgressJob: unknown }).inProgressJob;
    const oldFailure = (
      failedAt(HANDOFF_HEAD, 'fetch_failed', 'old', before) as { lastFailure: unknown }
    ).lastFailure;
    expect(
      settledOutcome(
        statusAnswer({ inProgressJob: otherJob, lastFailure: oldFailure }) as never,
        HANDED,
      ),
    ).toEqual({ kind: 'pending' });
    // At the handoff instant it is this run's.
    expect(
      settledOutcome(
        failedAt(HANDOFF_HEAD, 'fetch_failed', 'now', HANDED.handedAt) as never,
        HANDED,
      ),
    ).toEqual({ kind: 'failed', reason: 'fetch_failed', message: 'now' });
  });

  describe('after the deadline (MOTIR-12929)', () => {
    const HANDED_AT = new Date('2026-11-22T10:00:00.000Z');

    /** Passes over a run handed off at HANDED_AT, with the clock moved between them. */
    async function handedRun(slug: string) {
      vi.useFakeTimers({ toFake: ['Date'], now: HANDED_AT });
      const driver = await passDriver(codeGraphIndex, slug);
      const passAt = (afterMs: number, status: ReturnType<typeof queuedAt>) => {
        vi.setSystemTime(new Date(HANDED_AT.getTime() + afterMs));
        handoffWorld.statuses = [status];
        return driver.pass();
      };
      expect(await passAt(0, queuedAt(HANDOFF_HEAD))).toEqual({ kind: 'deferred' });
      return passAt;
    }

    function expectTimedOut(pass: { kind: string }, message: string): void {
      expect(pass.kind).toBe('threw');
      const { error } = pass as unknown as { error: IndexHandoffFailedError };
      expect(error).toBeInstanceOf(IndexHandoffFailedError);
      expect(error.reason).toBe('timed_out');
      expect(error.message).toContain(message);
    }

    it('a job still queued is waited for, and the repository is indexed when it runs', async () => {
      const passAt = await handedRun('handoff-late-claim');
      const queuedFor = 2 * INDEX_HANDOFF_DEADLINE_MS;

      for (const after of [INDEX_HANDOFF_DEADLINE_MS, queuedFor]) {
        expect(await passAt(after, queuedAt(HANDOFF_HEAD))).toEqual({ kind: 'deferred' });
      }
      const startedAt = new Date(HANDED_AT.getTime() + queuedFor).toISOString();
      expect(
        await passAt(queuedFor + INDEX_HANDOFF_DEADLINE_MS - 1, runningAt(HANDOFF_HEAD, startedAt)),
      ).toEqual({ kind: 'deferred' });
      expect(
        await passAt(queuedFor + INDEX_HANDOFF_DEADLINE_MS, publishedAt(HANDOFF_HEAD)),
      ).toMatchObject({ kind: 'done', result: { indexed: true } });

      expect(handoffWorld.handoffs).toHaveLength(1);
      expect((await repoRow()).indexedHeadSha).toBe(HANDOFF_HEAD);
    });

    it('another job of the repository is ahead: the handed one may wait behind it', async () => {
      const passAt = await handedRun('handoff-behind');
      expect(await passAt(INDEX_HANDOFF_DEADLINE_MS, runningAt(HANDOFF_OLDER))).toEqual({
        kind: 'deferred',
      });
    });

    it('a job running for the whole deadline throws timed_out', async () => {
      const passAt = await handedRun('handoff-deadline');
      const running = runningAt(HANDOFF_HEAD, '2026-11-22T10:10:00.000Z');
      const overdue = 10 * 60_000 + INDEX_HANDOFF_DEADLINE_MS;

      expect(await passAt(overdue - 1, running)).toEqual({ kind: 'deferred' });
      expectTimedOut(await passAt(overdue, running), 'of starting it');
    });

    it('no job and nothing published is a lost handoff: it throws timed_out', async () => {
      const passAt = await handedRun('handoff-lost');

      expect(await passAt(INDEX_HANDOFF_DEADLINE_MS - 1, statusAnswer())).toEqual({
        kind: 'deferred',
      });
      expectTimedOut(await passAt(INDEX_HANDOFF_DEADLINE_MS, statusAnswer()), 'holds no job');
    });

    it('counts from the handoff when a running job names no later start', () => {
      const handed = { commitSha: HANDOFF_HEAD, handedAt: HANDED_AT.toISOString() };
      const job = (startedAt: string | null) =>
        ({
          ...runningAt(HANDOFF_HEAD),
          inProgressJob: {
            ...(runningAt(HANDOFF_HEAD) as { inProgressJob: object }).inProgressJob,
            startedAt,
          },
        }) as never;
      const overdue = HANDED_AT.getTime() + INDEX_HANDOFF_DEADLINE_MS;
      for (const startedAt of [null, '2026-11-22T09:00:00.000Z']) {
        expect(handoffOverdue(job(startedAt), handed, overdue - 1)).toBe(false);
        expect(handoffOverdue(job(startedAt), handed, overdue)).toBe(true);
      }
    });
  });

  describe('a maintenance job shown as in progress (MOTIR-13074)', () => {
    const HANDED_AT = new Date('2026-11-22T10:00:00.000Z');
    const handed = { commitSha: HANDOFF_HEAD, handedAt: HANDED_AT.toISOString() };
    const NEWER = 'f00d'.padEnd(40, '3');
    /** Published after the handoff: the repository is indexed at a newer head. */
    const newerPublished = { commit: NEWER, publishedAt: '2026-11-22T10:05:00.000Z' };
    const withJob = (shown: ReturnType<typeof queuedAt>, fields: Record<string, unknown> = {}) =>
      statusAnswer({
        inProgressJob: (shown as { inProgressJob: unknown }).inProgressJob,
        ...fields,
      }) as never;
    const MAINTENANCE: [string, 'queued' | 'running'][] = [
      ['release', 'queued'],
      ['release', 'running'],
      ['ingest_scip_upload', 'queued'],
      ['compact', 'running'],
      ['reap_scip_upload_objects', 'queued'],
    ];

    it.each(MAINTENANCE)(
      'settledOutcome: another commit published after the handoff is a candidate beside a %s job (%s)',
      (kind, state) => {
        expect(
          settledOutcome(
            withJob(maintenanceAt(kind, state), {
              state: 'indexed',
              indexedCommit: newerPublished,
            }),
            handed,
          ),
        ).toEqual({ kind: 'other_published', publishedCommit: NEWER });
      },
    );

    it('settledOutcome: a maintenance job with nothing published after the handoff stays pending', () => {
      expect(settledOutcome(withJob(maintenanceAt()), handed)).toEqual({ kind: 'pending' });
      expect(
        settledOutcome(
          withJob(maintenanceAt(), {
            state: 'indexed',
            indexedCommit: { ...newerPublished, publishedAt: '2026-11-22T09:00:00.000Z' },
          }),
          handed,
        ),
      ).toEqual({ kind: 'pending' });
    });

    it('settledOutcome: an INDEXING job of another commit still keeps the run waiting', () => {
      for (const kind of ['first_index', 'push', 'refresh']) {
        const job = (runningAt(NEWER) as { inProgressJob: object }).inProgressJob;
        expect(
          settledOutcome(
            statusAnswer({
              state: 'indexed',
              indexedCommit: newerPublished,
              inProgressJob: { ...job, kind },
            }) as never,
            handed,
          ),
        ).toEqual({ kind: 'pending' });
      }
    });

    it('handoffOverdue: a maintenance job may hide the handed one in the queue, so it is not overdue before the bound', () => {
      const atDeadline = HANDED_AT.getTime() + INDEX_HANDOFF_DEADLINE_MS;
      for (const [kind, state] of MAINTENANCE) {
        expect(handoffOverdue(maintenanceAt(kind, state) as never, handed, atDeadline)).toBe(false);
      }
    });

    it('handoffOverdue: every wait is overdue at the absolute bound, whatever the status shows', () => {
      const bound = HANDED_AT.getTime() + INDEX_HANDOFF_MAX_WAIT_MS;
      const shown = [
        maintenanceAt(),
        maintenanceAt('ingest_scip_upload', 'running'),
        queuedAt(HANDOFF_HEAD),
        runningAt(HANDOFF_OLDER),
        // The handed commit's own job, started late enough that the 30-minute
        // deadline after its start lies beyond the bound.
        runningAt(HANDOFF_HEAD, new Date(bound - 60_000).toISOString()),
      ];
      for (const status of shown) {
        expect(handoffOverdue(status as never, handed, bound - 1)).toBe(false);
        expect(handoffOverdue(status as never, handed, bound)).toBe(true);
      }
    });

    it('the bound outlasts the source address plus a full deadline for a job started at its last moment', () => {
      expect(INDEX_HANDOFF_MAX_WAIT_MS).toBe(24 * 60 * 60_000 + INDEX_HANDOFF_DEADLINE_MS);
    });

    it('a refresh overtaken while a release stays queued settles superseded and clears the indexing pointer', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: HANDED_AT });
      const driver = await passDriver(codeGraphRefresh, 'handoff-maintenance-superseded');
      handoffWorld.history = [HANDOFF_OLDER, HANDOFF_HEAD, NEWER];
      handoffWorld.statuses = [maintenanceAt()];
      expect(await driver.pass()).toEqual({ kind: 'deferred' });
      expect((await repoRow()).indexingRunId).not.toBeNull();

      vi.setSystemTime(new Date(HANDED_AT.getTime() + 10 * 60_000));
      handoffWorld.statuses = [
        withJob(maintenanceAt(), { state: 'indexed', indexedCommit: newerPublished }),
      ];
      expect(await driver.pass()).toMatchObject({
        kind: 'done',
        result: { indexed: true, supersededBy: NEWER },
      });
      const row = await repoRow();
      expect(row.indexedHeadSha).toBe(NEWER);
      expect(row.indexingRunId).toBeNull();
    });

    it('a refresh that never settles ends timed_out at the bound instead of polling for ever', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: HANDED_AT });
      const driver = await passDriver(codeGraphRefresh, 'handoff-maintenance-bound');
      handoffWorld.statuses = [maintenanceAt()];
      expect(await driver.pass()).toEqual({ kind: 'deferred' });

      vi.setSystemTime(new Date(HANDED_AT.getTime() + INDEX_HANDOFF_MAX_WAIT_MS - 1));
      handoffWorld.statuses = [maintenanceAt('ingest_scip_upload')];
      expect(await driver.pass()).toEqual({ kind: 'deferred' });

      vi.setSystemTime(new Date(HANDED_AT.getTime() + INDEX_HANDOFF_MAX_WAIT_MS));
      handoffWorld.statuses = [maintenanceAt('ingest_scip_upload')];
      const ended = await driver.pass();
      expect(ended.kind).toBe('threw');
      const { error } = ended as unknown as { error: IndexHandoffFailedError };
      expect(error).toBeInstanceOf(IndexHandoffFailedError);
      expect(error.reason).toBe('timed_out');
      expect(error.message).toContain('hours of the handoff');
    });
  });

  describe('a compaction re-publishes the commit that was already indexed (MOTIR-13145)', () => {
    const HANDED_AT = new Date('2026-11-22T10:00:00.000Z');
    const OLD_PUBLISHED = '2026-11-22T09:00:00.000Z';
    const NEWER = 'f00d'.padEnd(40, '4');
    const handed = { commitSha: HANDOFF_HEAD, handedAt: HANDED_AT.toISOString() };
    const republished = { commit: HANDOFF_OLDER, publishedAt: '2026-11-22T10:04:30.000Z' };

    it('settledOutcome: the commit indexed at the handoff, re-published later, is never what supersedes', () => {
      const status = statusAnswer({ state: 'indexed', indexedCommit: republished }) as never;
      expect(settledOutcome(status, { ...handed, indexedAtHandoff: HANDOFF_OLDER })).toEqual({
        kind: 'pending',
      });
      // Without a baseline a later publish of another commit is a candidate.
      expect(settledOutcome(status, handed)).toEqual({
        kind: 'other_published',
        publishedCommit: HANDOFF_OLDER,
      });
      // A repository that was not indexed at the handoff has no old commit to exclude.
      expect(settledOutcome(status, { ...handed, indexedAtHandoff: null })).toEqual({
        kind: 'other_published',
        publishedCommit: HANDOFF_OLDER,
      });
    });

    it('settledOutcome: a DIFFERENT commit is still a candidate with a baseline known', () => {
      const status = statusAnswer({
        state: 'indexed',
        indexedCommit: { commit: NEWER, publishedAt: '2026-11-22T10:05:00.000Z' },
      }) as never;
      expect(settledOutcome(status, { ...handed, indexedAtHandoff: HANDOFF_OLDER })).toEqual({
        kind: 'other_published',
        publishedCommit: NEWER,
      });
    });

    it('keeps the run pending through the compaction, then settles when the handed push publishes', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: HANDED_AT });
      const driver = await passDriver(codeGraphRefresh, 'handoff-compaction-republish');
      handoffWorld.statuses = [
        statusAnswer({
          state: 'indexed',
          indexedCommit: { commit: HANDOFF_OLDER, publishedAt: OLD_PUBLISHED },
          inProgressJob: (maintenanceAt() as { inProgressJob: unknown }).inProgressJob,
        }),
      ];
      expect(await driver.pass()).toEqual({ kind: 'deferred' });
      expect(driver.memo.get('index-baseline-v1')).toEqual({ known: true, commit: HANDOFF_OLDER });

      // The compaction publishes the OLD commit again, after the handoff.
      vi.setSystemTime(new Date(HANDED_AT.getTime() + 5 * 60_000));
      handoffWorld.statuses = [
        statusAnswer({
          state: 'indexed',
          indexedCommit: republished,
          inProgressJob: (queuedAt(HANDOFF_HEAD) as { inProgressJob: unknown }).inProgressJob,
        }),
      ];
      expect(await driver.pass()).toEqual({ kind: 'deferred' });
      expect((await repoRow()).indexingRunId).not.toBeNull();

      // Compaction ran with no job of the handed commit shown at all: still pending.
      handoffWorld.statuses = [
        statusAnswer({ state: 'indexed', indexedCommit: republished, inProgressJob: null }),
      ];
      expect(await driver.pass()).toEqual({ kind: 'deferred' });

      vi.setSystemTime(new Date(HANDED_AT.getTime() + 8 * 60_000));
      handoffWorld.statuses = [publishedAt(HANDOFF_HEAD, '2026-11-22T10:07:00.000Z')];
      const done = await driver.pass();
      expect(done).toMatchObject({ kind: 'done', result: { indexed: true } });
      expect((done as { result: object }).result).not.toHaveProperty('supersededBy');
      const row = await repoRow();
      expect(row.indexedHeadSha).toBe(HANDOFF_HEAD);
      expect(row.indexingRunId).toBeNull();
    });

    it('a handed push overtaken by a newer commit settles superseded by it', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: HANDED_AT });
      const driver = await passDriver(codeGraphRefresh, 'handoff-compaction-overtaken');
      handoffWorld.history = [HANDOFF_OLDER, HANDOFF_HEAD, NEWER];
      handoffWorld.statuses = [
        statusAnswer({
          state: 'indexed',
          indexedCommit: { commit: HANDOFF_OLDER, publishedAt: OLD_PUBLISHED },
          inProgressJob: (maintenanceAt() as { inProgressJob: unknown }).inProgressJob,
        }),
      ];
      expect(await driver.pass()).toEqual({ kind: 'deferred' });

      vi.setSystemTime(new Date(HANDED_AT.getTime() + 5 * 60_000));
      handoffWorld.statuses = [publishedAt(NEWER, '2026-11-22T10:04:00.000Z')];
      expect(await driver.pass()).toMatchObject({
        kind: 'done',
        result: { indexed: true, supersededBy: NEWER },
      });
      expect((await repoRow()).indexedHeadSha).toBe(NEWER);
    });

    it('a first status that already shows a publish after the handoff leaves the baseline unknown', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: HANDED_AT });
      const driver = await passDriver(codeGraphRefresh, 'handoff-baseline-unknown');
      handoffWorld.history = [HANDOFF_OLDER, HANDOFF_HEAD, NEWER];
      handoffWorld.statuses = [
        publishedAt(NEWER, new Date(HANDED_AT.getTime() + 1000).toISOString()),
      ];
      // Unknown baseline: the rule without one applies, so the overtaker is accepted.
      expect(await driver.pass()).toMatchObject({
        kind: 'done',
        result: { indexed: true, supersededBy: NEWER },
      });
      expect(driver.memo.get('index-baseline-v1')).toEqual({ known: false, commit: null });
    });

    it('a repository nothing was indexed at records a known null baseline', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: HANDED_AT });
      const driver = await passDriver(codeGraphIndex, 'handoff-baseline-none');
      handoffWorld.statuses = [queuedAt(HANDOFF_HEAD)];
      expect(await driver.pass()).toEqual({ kind: 'deferred' });
      expect(driver.memo.get('index-baseline-v1')).toEqual({ known: true, commit: null });
    });
  });

  describe('an OLDER push published after the handoff never settles a newer one (MOTIR-13501)', () => {
    const HANDED_AT = new Date('2026-11-22T10:00:00.000Z');
    /** The push just before the handed one: still queued when the handed one was handed. */
    const PREVIOUS = 'dead'.padEnd(40, '5');
    const NEWER = 'f00d'.padEnd(40, '6');
    const beside = (commit: string, when: string) =>
      statusAnswer({
        state: 'indexed',
        indexedCommit: { commit, publishedAt: when },
        inProgressJob: (maintenanceAt() as { inProgressJob: unknown }).inProgressJob,
      });
    /** One refresh handed off at HEAD, whose first pass still shows the oldest commit. */
    async function handedRefresh(slug: string) {
      vi.useFakeTimers({ toFake: ['Date'], now: HANDED_AT });
      const driver = await passDriver(codeGraphRefresh, slug);
      await adminDb.githubRepo.updateMany({
        where: { owner: REPO_OWNER, name: REPO_NAME },
        data: { defaultBranchHeadSha: HANDOFF_HEAD },
      });
      handoffWorld.statuses = [beside(HANDOFF_OLDER, '2026-11-22T09:00:00.000Z')];
      expect(await driver.pass()).toEqual({ kind: 'deferred' });
      const passAt = async (minutes: number, status: ReturnType<typeof statusAnswer>) => {
        vi.setSystemTime(new Date(HANDED_AT.getTime() + minutes * 60_000));
        handoffWorld.statuses = [status];
        return driver.pass();
      };
      return { ...driver, passAt };
    }

    it('waits through the previous push publishing, then settles on its own commit', async () => {
      handoffWorld.history = [HANDOFF_OLDER, PREVIOUS, HANDOFF_HEAD];
      const { passAt } = await handedRefresh('handoff-previous-push');

      const previous = beside(PREVIOUS, '2026-11-22T10:01:00.000Z');
      expect(await passAt(2, previous)).toEqual({ kind: 'deferred' });
      // The host is asked about one published commit once, however many passes see it.
      const asked = handoffWorld.compareReads.length;
      expect(await passAt(3, previous)).toEqual({ kind: 'deferred' });
      expect(handoffWorld.compareReads).toHaveLength(asked);
      expect((await repoRow()).indexingRunId).not.toBeNull();

      const done = await passAt(5, beside(HANDOFF_HEAD, '2026-11-22T10:04:00.000Z'));
      expect(done).toMatchObject({ kind: 'done', result: { indexed: true } });
      expect((done as { result: object }).result).not.toHaveProperty('supersededBy');
      const row = await repoRow();
      expect(row.indexedHeadSha).toBe(HANDOFF_HEAD);
      expect(row.indexingRunId).toBeNull();
    });

    it('settles on the row’s current head without asking the host', async () => {
      const { passAt } = await handedRefresh('handoff-row-head');
      await adminDb.githubRepo.updateMany({
        where: { owner: REPO_OWNER, name: REPO_NAME },
        data: { defaultBranchHeadSha: NEWER },
      });
      expect(await passAt(2, beside(NEWER, '2026-11-22T10:01:00.000Z'))).toMatchObject({
        kind: 'done',
        result: { supersededBy: NEWER },
      });
      expect(handoffWorld.compareReads).toEqual([]);
    });

    const spyCompare = (answers: Record<string, CommitComparison | Error>) =>
      vi.spyOn(githubProvider, 'compareCommits').mockImplementation(async (_i, _o, _n, base) => {
        const answer = answers[base]!;
        if (answer instanceof Error) throw answer;
        return answer;
      });

    const UNANSWERED: CommitComparison = { behindBy: null, reason: 'unreachable' };

    it.each<[string, CommitComparison]>([
      ['has commits of its own beside the handed one’s (a force-push)', { behindBy: 2 }],
      ['shares no history with the handed one', { behindBy: null, reason: 'no_common_ancestor' }],
    ])('keeps waiting when the published commit %s', async (_name, fromHanded) => {
      const { passAt } = await handedRefresh('handoff-not-newer');
      const compare = spyCompare({ [HANDOFF_HEAD]: fromHanded, [PREVIOUS]: { behindBy: 1 } });
      const published = beside(PREVIOUS, '2026-11-22T10:01:00.000Z');
      expect(await passAt(2, published)).toEqual({ kind: 'deferred' });
      expect((await repoRow()).indexingRunId).not.toBeNull();
      // It is an answer, so it is recorded.
      const asked = compare.mock.calls.length;
      expect(await passAt(3, published)).toEqual({ kind: 'deferred' });
      expect(compare).toHaveBeenCalledTimes(asked);
    });

    it.each<[string, CommitComparison | Error, CommitComparison | Error]>([
      ['does not answer', UNANSWERED, UNANSWERED],
      ['does not answer the second half', { behindBy: 2 }, UNANSWERED],
      ['gives no exact count', { behindBy: null, reason: 'inexact' }, { behindBy: 0 }],
      ['cannot be asked', new Error('no token'), new Error('no token')],
    ])('asks again when the host %s, and settles once it answers', async (_n, first, second) => {
      const { passAt, waits } = await handedRefresh('handoff-host-down');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      spyCompare({ [HANDOFF_HEAD]: first, [NEWER]: second });
      const published = beside(NEWER, '2026-11-22T10:01:00.000Z');
      expect(await passAt(2, published)).toEqual({ kind: 'deferred' });
      // A host that is down is not asked at every poll.
      expect(waits.at(-1)).toBe(INDEX_HANDOFF_COMPARE_RETRY_MS);
      expect(warn).toHaveBeenCalled();

      spyCompare({ [HANDOFF_HEAD]: { behindBy: 1 }, [NEWER]: { behindBy: 0 } });
      expect(await passAt(3, published)).toMatchObject({
        kind: 'done',
        result: { supersededBy: NEWER },
      });
    });

    it('ends as timed out when the host never answers', async () => {
      const { passAt } = await handedRefresh('handoff-host-gone');
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      spyCompare({ [HANDOFF_HEAD]: UNANSWERED });
      const ended = await passAt(
        INDEX_HANDOFF_MAX_WAIT_MS / 60_000,
        beside(NEWER, '2026-11-22T10:01:00.000Z'),
      );
      expect(ended).toMatchObject({ kind: 'threw', error: { reason: 'timed_out' } });
    });

    it('reads GitLab’s empty reverse comparison as a newer commit', async () => {
      const { passAt } = await handedRefresh('handoff-gitlab-empty');
      spyCompare({
        [HANDOFF_HEAD]: { behindBy: 1 },
        [NEWER]: { behindBy: null, reason: 'no_common_ancestor' },
      });
      expect(await passAt(2, beside(NEWER, '2026-11-22T10:01:00.000Z'))).toMatchObject({
        kind: 'done',
        result: { supersededBy: NEWER },
      });
    });
  });

  it('reads the status less often once the wait is longer than the deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-22T10:00:00.000Z') });
    handoffWorld.statuses = [queuedAt(HANDOFF_HEAD)];
    const driver = await passDriver(codeGraphIndex, 'handoff-slow-poll');
    await driver.pass();
    vi.setSystemTime(new Date(Date.now() + INDEX_HANDOFF_DEADLINE_MS));
    await driver.pass();
    expect(driver.waits[0]).toBe(INDEX_HANDOFF_POLL_INTERVAL_MS);
    expect(driver.waits[1]).toBe(INDEX_HANDOFF_QUEUED_POLL_INTERVAL_MS);
  });
});

// ── what each pass costs ──────────────────────────────────────────────────────

describe('a deferred pass never hands off twice', () => {
  it('three deferring passes make ONE handoff and three status reads', async () => {
    handoffWorld.statuses = [runningAt(HANDOFF_HEAD)];
    const driver = await passDriver(codeGraphIndex, 'handoff-passes');

    for (let i = 0; i < 3; i += 1) expect(await driver.pass()).toEqual({ kind: 'deferred' });

    expect(handoffWorld.handoffs).toHaveLength(1);
    expect(handoffWorld.statusReads).toHaveLength(3);
    // Both before the handoff's memo: a pass that only waits reads no head.
    expect(handoffWorld.headReads).toHaveLength(2);
    expect(driver.memo.get('index-handoff-v1')).toEqual({
      jobId: handoffWorld.jobIds[0],
      commitSha: HANDOFF_HEAD,
      handedAt: expect.any(String),
    });
  });

  it('a registration still in progress defers unrecorded, and the next pass mints and hands off again', async () => {
    handoffWorld.handoff = 'rate_limited';
    const driver = await passDriver(codeGraphRefresh, 'handoff-busy');

    expect(await driver.pass()).toEqual({ kind: 'deferred' });
    expect(driver.memo.has('index-handoff-v1')).toBe(false);
    expect(handoffWorld.statusReads).toEqual([]);

    handoffWorld.handoff = 'accepted';
    expect(await driver.pass()).toMatchObject({ kind: 'done', result: { indexed: true } });
    expect(handoffWorld.handoffs).toHaveLength(2);
    expect(handoffWorld.tarballRefs).toEqual([HANDOFF_HEAD, HANDOFF_HEAD]);
  });

  it('a head the host cannot resolve throws before anything is handed off', async () => {
    const provider = (await import('@/lib/git/providers/github')).githubProvider;
    vi.spyOn(provider, 'resolveRef').mockResolvedValue({ outcome: 'ref_not_found', ref: 'main' });
    const run = await runJob(codeGraphIndex, 'handoff-nohead');

    expect(run.error?.message).toContain('could not read the head');
    expect(handoffWorld.handoffs).toEqual([]);
    expect(handoffWorld.tarballRefs).toEqual([]);
  });
});

// ── the head moved before the handoff (MOTIR-13769) ───────────────────────────

describe('a run whose head moved before its handoff never hands the older commit off', () => {
  const NEWER = 'abcd'.padEnd(40, '9');
  const commits = () => handoffWorld.handoffs.map((h) => h['commitSha']);

  it('a deferred refresh hands off the newer head after the push’s own run did, and settles on it', async () => {
    handoffWorld.handoff = 'rate_limited';
    const first = await passDriver(codeGraphRefresh, 'handoff-moved');
    expect(await first.pass()).toEqual({ kind: 'deferred' });

    // The push that moved the branch has its own run, which hands off first.
    handoffWorld.handoff = 'accepted';
    handoffWorld.head = NEWER;
    handoffWorld.statuses = [runningAt(NEWER)];
    const second = await passDriver(codeGraphRefresh, 'handoff-moved-push', first);
    expect(await second.pass()).toEqual({ kind: 'deferred' });

    expect(await first.pass()).toEqual({ kind: 'deferred' });
    // The refused try, then only the newer commit.
    expect(commits()).toEqual([HANDOFF_HEAD, NEWER, NEWER]);
    expect(handoffWorld.handoffs[2]!['sourceUrl']).toEqual(sourceDoorFor(NEWER));

    handoffWorld.statuses = [publishedAt(NEWER)];
    for (const run of [second, first]) {
      expect(await run.pass()).toMatchObject({ kind: 'done', result: { indexed: true } });
    }
    expect(await repoRow()).toMatchObject({ indexedHeadSha: NEWER, indexingRunId: null });
    expect(handoffWorld.handoffs).toHaveLength(3);
  });

  it('a first index retried after a failed handoff indexes the newer head as a first index', async () => {
    handoffWorld.handoff = 'refused';
    const run = await passDriver(codeGraphIndex, 'handoff-moved-first');
    expect((await run.pass()).kind).toBe('threw');

    handoffWorld.handoff = 'accepted';
    handoffWorld.head = NEWER;
    handoffWorld.statuses = [publishedAt(NEWER)];
    expect(await run.pass()).toMatchObject({ kind: 'done', result: { indexed: true } });

    expect(commits()).toEqual([HANDOFF_HEAD, NEWER]);
    expect(handoffWorld.handoffs[1]!['kind']).toBe('first_index');
    expect(run.memo.has('derive-first-audit')).toBe(true);
    expect(await repoRow()).toMatchObject({ indexedHeadSha: NEWER, indexingRunId: null });
  });
});

// ── a resumed first index (MOTIR-12758) ─────────────────────────────────────────

describe('system.code-graph-index watching a resumed first index', () => {
  // The watch's 30-minute deadline runs from the resume, so the resume is NOW.
  let resumedAt = '';

  async function runResumeWatch(slug: string) {
    resumedAt = new Date().toISOString();
    const seeded = await seedIndexWorkspace(slug, 1);
    const event = indexEventFor({
      installationId: seeded.installationId,
      workspaceId: seeded.workspaceId,
    });
    const engine = new JobTestEngine({ function: codeGraphIndex });
    const outcome = await engine.execute({
      events: [
        {
          ...event,
          data: { ...event.data, resume: { commitSha: HANDOFF_HEAD, resumedAt } },
        },
      ],
    });
    const stepIds = [
      ...new Set(outcome.ctx.step.run.mock.calls.map((c: unknown[]) => String(c[0]))),
    ];
    return { ...outcome, stepIds };
  }

  it('hands nothing off, reads no head, and settles on the resumed commit', async () => {
    handoffWorld.statuses = [runningAt(HANDOFF_HEAD), publishedAt(HANDOFF_HEAD)];

    const run = await runResumeWatch('handoff-resume');

    expect(run.error).toBeUndefined();
    expect(run.result).toMatchObject({ indexed: true, repoRef: REPO_REF });
    // ⚠️ THE RESUME WAS THE HANDOFF: a second one would start the index over.
    expect(handoffWorld.handoffs).toEqual([]);
    expect(handoffWorld.headReads).toEqual([]);
    expect(handoffWorld.tarballRefs).toEqual([]);
    expect(run.stepIds).toContain('index-resume-watch-v1');
    expect(run.stepIds).not.toContain('index-head-v1');
    expect(run.stepIds).not.toContain('index-handoff-v1');
    expect(run.stepIds).not.toContain('index-baseline-v1');
    expect((await repoRow()).indexedHeadSha).toBe(HANDOFF_HEAD);
  });

  it('fails the run when the resumed commit fails after the resume', async () => {
    handoffWorld.statuses = [
      failedAt(
        HANDOFF_HEAD,
        'parse_failed',
        'out of memory',
        new Date(Date.now() + 60_000).toISOString(),
      ),
    ];

    const run = await runResumeWatch('handoff-resume-failed');

    expect(run.error).toBeInstanceOf(IndexHandoffFailedError);
    expect(handoffWorld.handoffs).toEqual([]);
  });
});
