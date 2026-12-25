import { Prisma, type CiContainerUsage } from '@/generated/prisma/client';

// Data access for the per-container CONTAINER-SECONDS rows (Story MOTIR-1916 ·
// MOTIR-1924 · MOTIR-1995) — what the fleet cost MOTIR, as opposed to what the
// customer was metered. Single-op methods only (CLAUDE.md 4-layer); every write
// requires a `tx`, and the reads that guard a write take one too.
//
// ⚠️ THERE IS EXACTLY ONE WRITE PATH ONTO A ROW, AND IT IS THREE OPS, NOT ONE
// (MOTIR-1995). A row is MATERIALIZED by {@link ciContainerUsageRepository.
// createIfAbsent}, LOCKED by {@link ciContainerUsageRepository.lockAccruedState},
// then written by {@link ciContainerUsageRepository.accrue} — in that order, in one
// transaction, because the write derives the period rollup's increment from what
// the row already held (`notes.html` #35). A plain `create` no longer exists on
// purpose: it was MOTIR-1924's single settle-time insert, and leaving it beside the
// accrual path would leave a second, unlocked way to write the same record — which
// is precisely the divergence the shared-record rule exists to prevent.

/** Which fleet workload a container ran. The fleet org is SHARED — CI runners,
 *  code-graph index containers (MOTIR-1981) and, later, Epic 9's hosted agents
 *  all bill one uncapped Fly account — so every row must say which it was, or
 *  three margins collapse into one number. Required (not defaulted) on the way
 *  in: a writer that will not name its workload is a writer that will be
 *  mis-attributed silently. */
export type CiContainerWorkload = 'ci' | 'index' | 'agent' | 'instance' | 'image_build';
// `instance` (MOTIR-6872): a user AGENT INSTANCE's running intervals
// (`docs/decisions/agent-instances.md` §5) — its own line, not `agent`, because an
// instance is not a hosted run and the two margins must not merge into one number.
// `image_build` (MOTIR-13493): the container that builds a directly built app's
// release image. The column is plain text, so a new line needs no migration.

export interface CiContainerUsageCreateInput {
  containerProvider: string;
  handleId: string;
  containerRegion: string;
  workspaceId: string;
  organizationId: string;
  projectId: string | null;
  workload: CiContainerWorkload;
  /**
   * `owner/name`, or NULL for a handle that served an ORG rather than a repo
   * (MOTIR-3255 — the warm sync worker, `code-graph-index-fleet.md` §16).
   *
   * ⚠️ THE COLUMN IS PERMISSIVE; THE WRITER IS NOT. Every one-container-one-repo
   * workload still names its repo, and a null from one of those would be a bug
   * rather than a shape. What the null buys is that a multi-repo handle does not
   * have to name the last repo it happened to serve — which would read as a fact.
   * Which repos it served is in `ci_container_usage_slice`.
   */
  repoFullName: string | null;
  /** NULL for any workload that is not `ci` — only a CI container has a GitHub
   *  job. Required in practice when `workload === 'ci'`. */
  workflowJobId: string | null;
  cpuKind: string;
  cpus: number;
  memoryMb: number;
  containerCreatedAt: Date;
  containerStartedAt: Date | null;
  /**
   * NULL for a container that is still RUNNING — a checkpoint row (MOTIR-1995).
   * A settled row always carries it, together with both terminal fields below;
   * the writer enforces that pairing, not the column.
   */
  containerStoppedAt: Date | null;
  billableSeconds: number;
  periodStart: Date;
  usdPerSecond: string;
  costUsd: string;
  rateEffectiveFrom: Date | null;
  /** NULL while the container is still running — it has no terminal state and no
   *  teardown reason yet. */
  terminalState: string | null;
  teardownReason: string | null;
  /** The dispatch run a hosted-agent container served (MOTIR-6448); NULL for a CI
   *  runner and an index container, which serve no run. */
  dispatchRunId: string | null;
}

/** What the row for a handle holds RIGHT NOW, read under a lock so the caller can
 *  derive the rollup delta from it (MOTIR-1995). */
export interface CiContainerUsageAccruedState {
  /** Seconds this container has ALREADY contributed to its period rollup. */
  billableSeconds: number;
  /** The money it has already contributed. Decimal string, never floated. */
  costUsd: string;
  /** The period the row was FIRST written into — the rollup the delta must land
   *  in, whatever period the settle instant now falls in. */
  periodStart: Date;
  /** The workload line the row was written under, so the delta reaches the same
   *  rollup row rather than a sibling workload's. */
  workload: string;
  /** True once the container has ended. A settled row is FINAL: a later arrival
   *  (the reaper reaching the same handle, a replayed settle step) must change
   *  nothing. */
  settled: boolean;
}

/** The absolute figures one accrual or settle writes onto an existing row. */
export interface CiContainerUsageAccrueInput {
  containerProvider: string;
  handleId: string;
  /** TOTAL seconds to date — never a delta. See the model's own comment. */
  billableSeconds: number;
  costUsd: string;
  usdPerSecond: string;
  rateEffectiveFrom: Date | null;
  /** NULL only ever means "never started" — a settle can report it, a checkpoint
   *  cannot (a container that has not started has accrued nothing). */
  containerStartedAt: Date | null;
  /** Set ONLY by a settle; null keeps the row open for further checkpoints. */
  containerStoppedAt: Date | null;
  terminalState: string | null;
  teardownReason: string | null;
  /** The dispatch run the container served. A NON-NULL value is written; a null
   *  leaves whatever the row holds, so a record that does not carry the run (a
   *  reaper-built settle) can never un-name a row an earlier write named. */
  dispatchRunId: string | null;
}

/** One dispatch run's machine time (MOTIR-6448) — summed over every usage row that
 *  names the run. A run normally has one row; a retried boot can have two. */
export interface DispatchRunMachineTime {
  billableSeconds: number;
  /** Decimal string, never floated — the same discipline as the row's own
   *  `cost_usd`. `'0'` for a run with no container row. */
  costUsd: string;
  /** True only when the run HAS a row and every one of its rows is settled.
   *  False while any row is still accruing, and false for a run with none. */
  settled: boolean;
}

/** A live hosted-agent container's row, as the reaper reads it (MOTIR-6524). */
export interface LiveAgentUsage {
  dispatchRunId: string;
  organizationId: string;
  workspaceId: string;
  projectId: string | null;
  /** Null for a handle that served more than one repository (MOTIR-3255). */
  repoFullName: string | null;
  cpuKind: string;
  cpus: number;
  memoryMb: number;
  containerStartedAt: Date | null;
}

/** One repository's container totals for a period — the fleet reconciliation's
 *  own side of the comparison (`ci-minutes-allowance.md` §Q.2). */
/** A handle's newest usage row, narrowed to what attribution reads (MOTIR-6925). */
export interface HandleUsage {
  id: string;
  workload: string;
  organizationId: string;
  projectId: string | null;
  repoFullName: string | null;
  dispatchRunId: string | null;
  containerCreatedAt: Date;
  containerStoppedAt: Date | null;
}

export interface RepoContainerTotal {
  repoName: string;
  billableSeconds: number;
  containerCount: number;
}

export const ciContainerUsageRepository = {
  /**
   * Create the row for a handle IF IT DOES NOT EXIST YET, and say whether this
   * call is the one that created it (MOTIR-1995).
   *
   * ⚠️ THIS IS HALF OF THE LOCK-BEFORE-A-READ-DERIVED-UPDATE PATTERN
   * (`notes.html` #35), and the half that is easy to miss. Accrual IS a
   * read-derived write — *read what this container already contributed → subtract
   * → increment the rollup by the difference* — so it has to serialize on the
   * row. But `SELECT … FOR UPDATE` on a row that does not exist yet locks
   * NOTHING: two first checkpoints for the same container would both read "no
   * prior", both treat their whole figure as new, and the rollup would count the
   * container's seconds twice. So the row is MATERIALIZED first, unconditionally
   * and idempotently, and only then locked — which gives {@link lockAccruedState}
   * something real to contend on in every case, first arrival included.
   *
   * ⚠️ `createMany({ skipDuplicates })` FOR ONE ROW, deliberately — it is Prisma's
   * only `INSERT … ON CONFLICT DO NOTHING`, and the count it returns is exactly the
   * "did I create it?" answer. A plain `create` in a `try/catch` on P2002 would
   * abort the surrounding Postgres transaction (25P02) and take the lock and the
   * rollup write down with it; hand-written raw SQL would work, but naming the
   * machine-class columns in one place trips the port-boundary guard, which reads
   * `cpu_kind`/`cpus`/`memory_mb` together as a Fly guest config
   * (`tests/ciFleet/orchestratorPortBoundary.test.ts`) — and the guard is right to
   * be blunt about that. The typed delegate has neither problem.
   *
   * DO NOTHING rather than an upsert: the existing row may already hold a LARGER
   * figure (a later checkpoint, or a settle), and overwriting it with this arrival's
   * would move the meter backwards. Every value written here is provisional; the
   * locked update is what decides the row's contents.
   *
   * The boolean is the `container_count` signal — a container is counted once, when
   * its row appears, never once per checkpoint (which would make the count a poll
   * tally rather than a container tally).
   */
  async createIfAbsent(
    data: CiContainerUsageCreateInput,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.ciContainerUsage.createMany({
      data: [
        {
          containerProvider: data.containerProvider,
          handleId: data.handleId,
          containerRegion: data.containerRegion,
          workspaceId: data.workspaceId,
          organizationId: data.organizationId,
          projectId: data.projectId,
          workload: data.workload,
          repoFullName: data.repoFullName,
          workflowJobId: data.workflowJobId,
          cpuKind: data.cpuKind,
          cpus: data.cpus,
          memoryMb: data.memoryMb,
          containerCreatedAt: data.containerCreatedAt,
          containerStartedAt: data.containerStartedAt,
          containerStoppedAt: data.containerStoppedAt,
          billableSeconds: data.billableSeconds,
          periodStart: data.periodStart,
          usdPerSecond: new Prisma.Decimal(data.usdPerSecond),
          costUsd: new Prisma.Decimal(data.costUsd),
          rateEffectiveFrom: data.rateEffectiveFrom,
          terminalState: data.terminalState,
          teardownReason: data.teardownReason,
          dispatchRunId: data.dispatchRunId,
        },
      ],
      skipDuplicates: true,
    });
    return count === 1;
  },

  /**
   * LOCK the row for a handle and report what it has already contributed —
   * `SELECT … FOR UPDATE`, so two concurrent accruals for the same container
   * serialize here instead of both deriving a delta from the same stale figure
   * (`notes.html` #35: a transaction guarantees atomicity, not isolation against
   * a sibling writer on the same row).
   *
   * Returns null only when the row genuinely does not exist. Callers that are
   * about to derive a delta call {@link createIfAbsent} first, precisely so this
   * can never be that case for them.
   *
   * Raw SQL because Prisma has no `FOR UPDATE` — the same reason
   * `workItemsService`'s `lockById` is raw, and the pattern this mirrors.
   */
  async lockAccruedState(
    containerProvider: string,
    handleId: string,
    tx: Prisma.TransactionClient,
  ): Promise<CiContainerUsageAccruedState | null> {
    const rows = await tx.$queryRaw<
      Array<{
        billableSeconds: number;
        costUsd: Prisma.Decimal;
        periodStart: Date;
        workload: string;
        containerStoppedAt: Date | null;
      }>
    >`
      SELECT
        "billable_seconds"     AS "billableSeconds",
        "cost_usd"             AS "costUsd",
        "period_start"         AS "periodStart",
        "workload"             AS "workload",
        "container_stopped_at" AS "containerStoppedAt"
      FROM "ci_container_usage"
      WHERE "container_provider" = ${containerProvider}
        AND "handle_id" = ${handleId}
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) return null;
    return {
      billableSeconds: Number(row.billableSeconds),
      costUsd: new Prisma.Decimal(row.costUsd).toFixed(),
      periodStart: row.periodStart,
      workload: row.workload,
      settled: row.containerStoppedAt !== null,
    };
  },

  /**
   * Write one accrual's ABSOLUTE figures onto the locked row.
   *
   * ⚠️ `period_start` IS NOT IN THE SET LIST, and its absence is load-bearing. The
   * row is bucketed at its first write and stays there: the rollup it has already
   * been added to is the one a later settle must reconcile against, so a container
   * that runs across a month boundary keeps its original period. Re-bucketing it
   * would leave the first period's rollup permanently overstated by everything the
   * container had accrued — with no row left pointing at the discrepancy.
   *
   * The caller MUST hold {@link lockAccruedState}'s lock on this row; this method
   * makes no decision of its own and cannot serialize anything by itself.
   */
  async accrue(
    data: CiContainerUsageAccrueInput,
    tx: Prisma.TransactionClient,
  ): Promise<CiContainerUsage> {
    return tx.ciContainerUsage.update({
      where: {
        containerProvider_handleId: {
          containerProvider: data.containerProvider,
          handleId: data.handleId,
        },
      },
      data: {
        billableSeconds: data.billableSeconds,
        costUsd: new Prisma.Decimal(data.costUsd),
        usdPerSecond: new Prisma.Decimal(data.usdPerSecond),
        rateEffectiveFrom: data.rateEffectiveFrom,
        containerStartedAt: data.containerStartedAt,
        containerStoppedAt: data.containerStoppedAt,
        terminalState: data.terminalState,
        teardownReason: data.teardownReason,
        ...(data.dispatchRunId ? { dispatchRunId: data.dispatchRunId } : {}),
      },
    });
  },

  /**
   * The LIVE hosted-agent row for a handle, with the attribution its checkpoint
   * already carries (MOTIR-6524) — what the reaper settles a hosted-agent machine
   * against when no supervisor is left to: a row with no `container_stopped_at`
   * that names a dispatch run. Null for any other container.
   */
  async findLiveAgentUsageByHandle(
    containerProvider: string,
    handleId: string,
    tx: Prisma.TransactionClient,
  ): Promise<LiveAgentUsage | null> {
    const row = await tx.ciContainerUsage.findFirst({
      where: {
        containerProvider,
        handleId,
        workload: 'agent',
        containerStoppedAt: null,
        dispatchRunId: { not: null },
      },
      select: {
        dispatchRunId: true,
        organizationId: true,
        workspaceId: true,
        projectId: true,
        repoFullName: true,
        cpuKind: true,
        cpus: true,
        memoryMb: true,
        containerStartedAt: true,
      },
    });
    if (!row?.dispatchRunId) return null;
    return { ...row, dispatchRunId: row.dispatchRunId };
  },

  /**
   * The NEWEST usage row for a handle, of any workload, live or settled — the
   * attribution reconciler's read (MOTIR-6925). A live checkpoint (no
   * `container_stopped_at`) is a container still in flight; a settled row is a
   * container whose record has ended.
   */
  async findLatestByHandle(
    containerProvider: string,
    handleId: string,
    tx: Prisma.TransactionClient,
  ): Promise<HandleUsage | null> {
    return tx.ciContainerUsage.findFirst({
      where: { containerProvider, handleId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        workload: true,
        organizationId: true,
        projectId: true,
        repoFullName: true,
        dispatchRunId: true,
        containerCreatedAt: true,
        containerStoppedAt: true,
      },
    });
  },

  /**
   * ONE container's figure as the platform meter report needs it (Story MOTIR-727 ·
   * MOTIR-5286): its id (the receiver's idempotency key), tenant path, workload,
   * seconds, cost and settle instant. Read by provider + handle, the key the settle
   * path knows. The rows are RLS-gated; the caller supplies the context.
   */
  async findForMeterReport(
    containerProvider: string,
    handleId: string,
    tx: Prisma.TransactionClient,
  ) {
    return tx.ciContainerUsage.findFirst({
      where: { containerProvider, handleId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        organizationId: true,
        workspaceId: true,
        projectId: true,
        workload: true,
        billableSeconds: true,
        costUsd: true,
        containerStoppedAt: true,
      },
    });
  },

  /**
   * The next SETTLED containers motir-ai's rollup has not accepted yet, in id order
   * after `afterId` — one bounded batch of the platform meter backfill (MOTIR-7294).
   */
  async listUnreportedSettled(afterId: string | null, take: number, tx: Prisma.TransactionClient) {
    return tx.ciContainerUsage.findMany({
      where: {
        containerStoppedAt: { not: null },
        platformMeterReportedAt: null,
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      orderBy: { id: 'asc' },
      take,
      select: { id: true, containerProvider: true, handleId: true },
    });
  },

  /** Stamp a container's report as accepted (MOTIR-7294). Only the first stamp lands. */
  async markMeterReported(id: string, at: Date, tx: Prisma.TransactionClient): Promise<number> {
    const result = await tx.ciContainerUsage.updateMany({
      where: { id, platformMeterReportedAt: null },
      data: { platformMeterReportedAt: at },
    });
    return result.count;
  },

  /**
   * INDEX rows created before `createdBefore` that never reached a terminal state
   * (MOTIR-8913), oldest first — the candidates of the stranded-usage repair.
   *
   * Created-before rather than last-touched, because the row carries no
   * `updated_at`: a container older than the fleet reaper's window is destroyed
   * whatever this row says, so age alone is what makes a row repairable.
   */
  async listStrandedIndexUsage(createdBefore: Date, take: number, tx: Prisma.TransactionClient) {
    return tx.ciContainerUsage.findMany({
      where: { workload: 'index', containerStoppedAt: null, createdAt: { lt: createdBefore } },
      orderBy: { createdAt: 'asc' },
      take,
      select: {
        id: true,
        containerProvider: true,
        handleId: true,
        containerCreatedAt: true,
        containerStartedAt: true,
        billableSeconds: true,
      },
    });
  },

  /**
   * Write the terminal fields onto a row that never got them (MOTIR-8913). Only
   * the first settle lands — the `container_stopped_at IS NULL` guard is what makes
   * a repair that races the real settle a no-op instead of an overwrite — and the
   * figures are left alone, because the rollup already holds them.
   */
  async settleStranded(
    id: string,
    settle: { stoppedAt: Date; terminalState: string; teardownReason: string },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.ciContainerUsage.updateMany({
      where: { id, containerStoppedAt: null },
      data: {
        containerStoppedAt: settle.stoppedAt,
        terminalState: settle.terminalState,
        teardownReason: settle.teardownReason,
      },
    });
    return result.count;
  },

  /**
   * ONE dispatch run's machine time (MOTIR-6448) — Σ `billable_seconds` and
   * Σ `cost_usd` over every row naming the run, and whether all of them are
   * settled. Live while the container runs (a checkpoint row's figure is its
   * absolute-to-date total, so the sum is the run's time so far), final once it
   * has settled.
   *
   * A run with NO row answers zeroes and `settled: false` — never a throw, and not
   * "settled", which would claim a run had finished its spend when nothing was
   * ever metered for it.
   *
   * Raw SQL because it is one aggregate (SUM + COUNT + a settled count) the
   * delegate cannot express as a single op. The caller supplies the context (the
   * rows are RLS-gated; the fleet reads under `withSystemContext`).
   */
  async getMachineTimeForDispatchRun(
    dispatchRunId: string,
    tx: Prisma.TransactionClient,
  ): Promise<DispatchRunMachineTime> {
    const rows = await tx.$queryRaw<
      Array<{
        billableSeconds: bigint | number | null;
        costUsd: Prisma.Decimal | string | null;
        rowCount: bigint | number;
        openCount: bigint | number;
      }>
    >`
      SELECT
        COALESCE(SUM("billable_seconds"), 0)                          AS "billableSeconds",
        COALESCE(SUM("cost_usd"), 0)                                  AS "costUsd",
        COUNT(*)                                                      AS "rowCount",
        COUNT(*) FILTER (WHERE "container_stopped_at" IS NULL)        AS "openCount"
      FROM "ci_container_usage"
      WHERE "dispatch_run_id" = ${dispatchRunId}
    `;
    const row = rows[0];
    const rowCount = Number(row?.rowCount ?? 0);
    return {
      billableSeconds: Number(row?.billableSeconds ?? 0),
      costUsd: new Prisma.Decimal(row?.costUsd ?? 0).toFixed(),
      settled: rowCount > 0 && Number(row?.openCount ?? 0) === 0,
    };
  },

  // ⚠️ `findByHandle` IS GONE (MOTIR-1995), and its removal is part of the write
  // path becoming one path. It was MOTIR-1924's CHEAP PRE-CHECK — an unlocked read
  // that let the service skip the insert on an obvious second teardown, explicitly
  // "NOT the correctness guard". {@link lockAccruedState} now reads the same row
  // for real, under `FOR UPDATE`, on every write, so the pre-check saves nothing
  // and its only remaining effect would be to offer a caller an unlocked answer to
  // exactly the question that must never be answered without the lock.

  /**
   * Per-REPOSITORY container totals for one period across EVERY tenant, for one
   * repo owner — the fleet reconciliation's read (§Q.2).
   *
   * ⚠️ `workload = 'ci'` ONLY, AND THAT FILTER IS THE POINT OF ITS BEING HERE
   * (MOTIR-1995). This read is one side of an audit whose OTHER side is
   * `ci_workflow_run_usage` — GitHub Actions job wall-clock. An index container
   * produces no Actions run at all (`code-graph-index-fleet.md` §11: "no runner
   * registers, no `runs-on` resolves, no `workflow_job` fires"), so every index
   * second counted here would appear on one side and never the other: pure
   * one-directional drift, in the same repositories the fleet builds, growing with
   * index volume and attributable to nothing. That is exactly the phantom drift
   * §Q.2's audit was created to REMOVE — reintroduced by a second workload rather
   * than by a vendor's billing report (`notes.html` #185, one quantity over).
   *
   * The filter lives in the SQL rather than in the reconciliation service because
   * the constraint is a property of what this read means, not of one caller's
   * intent: any future consumer comparing containers against Actions jobs needs
   * the same restriction, and a filter a caller must remember is one a caller will
   * forget.
   *
   * Cross-tenant on purpose, and safe for the reason the minute meter's
   * owner-scoped read is: this compares Motir's own two records of its own
   * infrastructure, which is org-wide by construction. The caller runs it under
   * `withSystemContext`, the shipped context for exactly this kind of
   * operator-tier, cross-workspace read.
   *
   * The port carries ONE `repoFullName` string, so the owner filter and the
   * repo key are both derived from it with `split_part` rather than from two
   * columns — the metered side keys on `repo_name`, and these have to meet.
   *
   * Raw SQL because this is an aggregate the Prisma delegate cannot express as
   * one op (a grouped SUM + COUNT over a derived key), which CLAUDE.md lists as
   * a legal single repository operation. Every column is aliased to camelCase.
   */
  async sumByRepoForOwnerPeriod(
    repoOwner: string,
    periodStart: Date,
    periodEnd: Date,
    tx: Prisma.TransactionClient,
  ): Promise<RepoContainerTotal[]> {
    const rows = await tx.$queryRaw<
      Array<{
        repoName: string;
        billableSeconds: bigint | number;
        containerCount: bigint | number;
      }>
    >`
      SELECT
        split_part("repo_full_name", '/', 2)   AS "repoName",
        COALESCE(SUM("billable_seconds"), 0)   AS "billableSeconds",
        COUNT(*)                               AS "containerCount"
      FROM "ci_container_usage"
      WHERE LOWER(split_part("repo_full_name", '/', 1)) = LOWER(${repoOwner})
        AND "period_start" >= ${periodStart}
        AND "period_start" < ${periodEnd}
        AND "workload" = 'ci'
      GROUP BY split_part("repo_full_name", '/', 2)
      ORDER BY split_part("repo_full_name", '/', 2) ASC
    `;
    return rows.map((row) => ({
      repoName: row.repoName,
      billableSeconds: Number(row.billableSeconds),
      containerCount: Number(row.containerCount),
    }));
  },
};
