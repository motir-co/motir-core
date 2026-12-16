import {
  type CiRunnerCapacity,
  type CiRunnerProvisioningIntent,
  type FleetShardMoveReason,
  type Prisma,
} from '@/generated/prisma/client';
import type { TeardownReason } from '@motir/orchestrator';
import { requestsArm64Runner, requestsOnDemandRunner } from '@/lib/ciFleet/config';

// Data access for the runner-fleet provisioning INTENTS (Story MOTIR-1916 ·
// MOTIR-1920). Single-op methods only (CLAUDE.md 4-layer); every write requires
// a `tx`, and the reads that guard a write take one too.

/** The intent lifecycle. MOTIR-1920 only ever writes `pending`; the transitions
 *  out of it belong to the provisioner (MOTIR-1921) and the gate (MOTIR-1922),
 *  which extend this vocabulary rather than migrate an enum. */
export const CI_RUNNER_INTENT_PENDING = 'pending';
/** CLAIMED by a provisioner: the JIT config is being minted and a container
 *  booted. The claim itself is what this status IS — see {@link claimPending}. */
export const CI_RUNNER_INTENT_PROVISIONING = 'provisioning';
/** The container is up and holding a registered runner. The state the reaper
 *  ages containers out of. */
export const CI_RUNNER_INTENT_RUNNING = 'running';
/** Terminal: the container ran and was torn down. */
export const CI_RUNNER_INTENT_COMPLETED = 'completed';
/** Terminal: no runner ever served this job, and nothing is still running for
 *  it. `teardownReason` says which path got here. */
export const CI_RUNNER_INTENT_FAILED = 'failed';

/** The teardowns a runner reaches only after it ran a job (MOTIR-11437). */
const RUNNER_SERVED_A_JOB_TEARDOWNS: readonly string[] = ['job_completed', 'job_timed_out'];

/** The statuses that mean "a container may still exist for this intent" — the
 *  reaper's and the in-flight count's window. */
export const CI_RUNNER_INTENT_IN_FLIGHT: readonly string[] = [
  CI_RUNNER_INTENT_PROVISIONING,
  CI_RUNNER_INTENT_RUNNING,
];

/** What a provisioner records once the container is up. */
export interface CiRunnerBootRecord {
  containerProvider: string;
  containerId: string;
  containerRegion: string;
  githubRunnerId: number | null;
  runnerName: string | null;
  bootedAt: Date;
  /** The fleet account the container was booted in (MOTIR-8964); null or
   *  absent = the process-wide fleet. */
  fleetShardId?: string | null;
  /** The capacity the container got (MOTIR-11716) — the handle's, `on_demand`
   *  when it reported none. Absent leaves the column as it is. */
  capacity?: CiRunnerCapacity;
}

/** What a provisioner records once the container is gone. */
export interface CiRunnerSettleRecord {
  status: string;
  teardownReason: string | null;
  settledAt: Date;
  failureDetail: string | null;
  startedAt?: Date | null;
  bootLatencyMs?: number | null;
  /**
   * A Spot reclaim's re-run bookkeeping (MOTIR-11728), written IN the settle so
   * it lands only when this settle wins: the taken job's interruption count and
   * the re-run's state (`pending`, or `capped` at a third interruption).
   * `rerunAttemptedAt` marks the settling supervisor's own request as in hand,
   * so the reconcile pass does not ask at the same moment.
   */
  spotRerun?: {
    takenJobSpotInterruptions: number;
    rerunState: CiRunnerRerunState;
    rerunAttemptedAt: Date | null;
  };
}

/**
 * The state of a Spot-interrupted job's re-run (MOTIR-11728):
 *   - `pending` — to request, or refused for a reason that may clear;
 *   - `requested` — GitHub accepted it (201);
 *   - `refused` — refused for good (403 on a finished run, 404, 422);
 *   - `superseded` — a later attempt of the run already ran the job again
 *     (MOTIR-12788), so it is not re-run a second time;
 *   - `expired` — still refused 24 hours after the interruption;
 *   - `capped` — a third interruption of the same job, never re-run.
 */
export type CiRunnerRerunState =
  | 'pending'
  | 'requested'
  | 'refused'
  | 'superseded'
  | 'expired'
  | 'capped';

/** The `workflow_job` conclusions that mean the job FINISHED ITS WORK
 *  (MOTIR-11728) — the only ones that spare a Spot-interrupted job its re-run.
 *  A reclaimed runner's job completes `failure` or `cancelled`. */
export const FINISHED_WORK_CONCLUSIONS = ['success', 'skipped'] as const;

/** The re-run states the next run attempt's intent carries a count from: the
 *  re-run was asked for (or is being asked for) — see `findCarriedSpotInterruptions`. */
const RERUN_CARRIES_COUNT: readonly CiRunnerRerunState[] = ['pending', 'requested'];

/** The job a runner took, as the `in_progress` delivery names it (MOTIR-11728),
 *  with its OWN repository (MOTIR-12266) — not necessarily the one the runner's
 *  intent was booted for. */
export interface CiRunnerTakenJob {
  repoOwner: string;
  repoName: string;
  runId: string;
  runAttempt: number;
  jobId: string;
  jobName: string | null;
}

export interface CiRunnerProvisioningIntentCreateInput {
  workspaceId: string;
  organizationId: string;
  projectId: string | null;
  githubRepoId: string | null;
  installationId: string;
  runId: string;
  runAttempt: number;
  jobId: string;
  jobName: string | null;
  workflowName: string | null;
  repoOwner: string;
  repoName: string;
  requestedLabels: string[];
  queuedAt: Date;
  /** 0 for the intent a delivery records; N+1 for a reconcile (MOTIR-8976). */
  reconcileGeneration?: number;
  /** The job's carried Spot-interruption count (MOTIR-11728); 0 when absent. */
  spotInterruptionCount?: number;
}

/** The teardown reason a Spot-reclaimed CI runner settles with (MOTIR-11728). */
export const SPOT_INTERRUPTED_REASON = 'spot_interrupted' satisfies TeardownReason;

/**
 * How the CI runners BOOTED in a window ran (MOTIR-11729): by the capacity the
 * boot recorded (MOTIR-11716) and how many of them EC2 reclaimed. Raw counts;
 * `launched` is every booted runner, `notRecorded` the ones with no capacity —
 * never folded into `onDemand`.
 */
export interface CiSpotWindowCounts {
  launched: number;
  spot: number;
  onDemand: number;
  notRecorded: number;
  interrupted: number;
}

type CiSpotWindowGroup = {
  capacity: CiRunnerCapacity | null;
  teardownReason: string | null;
  _count: { _all: number };
};

/** Fold one population's `capacity × teardownReason` groups into its counts. */
function foldCiSpotWindow(groups: readonly CiSpotWindowGroup[]): CiSpotWindowCounts {
  const counts: CiSpotWindowCounts = {
    launched: 0,
    spot: 0,
    onDemand: 0,
    notRecorded: 0,
    interrupted: 0,
  };
  for (const group of groups) {
    const n = group._count._all;
    counts.launched += n;
    if (group.capacity === 'spot') counts.spot += n;
    else if (group.capacity === 'on_demand') counts.onDemand += n;
    else counts.notRecorded += n;
    if (group.teardownReason === SPOT_INTERRUPTED_REASON) counts.interrupted += n;
  }
  return counts;
}

/**
 * The rows whose TAKEN job is in this repository (MOTIR-12266): the taken job's
 * own repository where it was recorded, and — for a row written before those
 * columns existed — the intent's own repository, which is what such a row was
 * always read as. `insensitive` compares as GitHub logins and names do.
 */
function takenInRepository(
  repo: { repoOwner: string; repoName: string },
  insensitive: boolean,
): Prisma.CiRunnerProvisioningIntentWhereInput {
  const eq = (value: string) =>
    insensitive ? { equals: value, mode: 'insensitive' as const } : value;
  return {
    OR: [
      { takenRepoOwner: eq(repo.repoOwner), takenRepoName: eq(repo.repoName) },
      { takenRepoOwner: null, repoOwner: eq(repo.repoOwner), repoName: eq(repo.repoName) },
    ],
  };
}

export const ciRunnerProvisioningIntentRepository = {
  /**
   * Record one queued job as a pending provisioning intent. The
   * `(run_id, run_attempt, job_id)` unique index is the real idempotency guard —
   * a webhook redelivery raises P2002 here, which the service translates to a
   * `duplicate` outcome. A RE-RUN (a new attempt) and every sibling job of the
   * same run each insert their own row, because each needs its own ephemeral
   * runner.
   */
  async create(
    data: CiRunnerProvisioningIntentCreateInput,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent> {
    return tx.ciRunnerProvisioningIntent.create({
      data: {
        workspaceId: data.workspaceId,
        organizationId: data.organizationId,
        projectId: data.projectId,
        githubRepoId: data.githubRepoId,
        installationId: data.installationId,
        runId: data.runId,
        runAttempt: data.runAttempt,
        jobId: data.jobId,
        jobName: data.jobName,
        workflowName: data.workflowName,
        repoOwner: data.repoOwner,
        repoName: data.repoName,
        requestedLabels: data.requestedLabels,
        queuedAt: data.queuedAt,
        reconcileGeneration: data.reconcileGeneration ?? 0,
        spotInterruptionCount: data.spotInterruptionCount ?? 0,
        status: CI_RUNNER_INTENT_PENDING,
      },
    });
  },

  /**
   * The intent for one job of one run attempt, if it exists — the cheap
   * redelivery pre-check. NOT the correctness guard: two concurrent deliveries
   * would both miss it, and the unique index above is what guarantees once.
   */
  async findByJobKey(
    runId: string,
    runAttempt: number,
    jobId: string,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent | null> {
    return tx.ciRunnerProvisioningIntent.findUnique({
      where: {
        runId_runAttempt_jobId_reconcileGeneration: {
          runId,
          runAttempt,
          jobId,
          reconcileGeneration: 0,
        },
      },
    });
  },

  /**
   * The highest reconcile generation recorded for one job of one run attempt, or
   * -1 when it has no intent at all (MOTIR-8976). The next reconcile writes this
   * plus one, and never less than 1: generation 0 is the delivery's (MOTIR-11460).
   * Two sweeps that read the same value collide on the unique index.
   */
  async maxReconcileGeneration(
    runId: string,
    runAttempt: number,
    jobId: string,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const r = await tx.ciRunnerProvisioningIntent.aggregate({
      where: { runId, runAttempt, jobId },
      _max: { reconcileGeneration: true },
    });
    return r._max.reconcileGeneration ?? -1;
  },

  /**
   * How many RECONCILE generations of one job (generation ≥ 1) have not been seen
   * serving any job (MOTIR-11437) — the count the reconcile's generation cap is
   * judged on. A generation whose runner took a job is excluded: the job being
   * reconciled is still queued on GitHub, so that runner served a DIFFERENT job —
   * it was taken, not lost, and a boot plainly works. "Took a job" is either
   * signal the fleet records: `jobPickedUpAt` (a delivery or supervision saw the
   * runner busy), or a container that ended `job_completed` / `job_timed_out`,
   * which it does only after running one. Every other generation — failed,
   * retired idle, still on its way — counts.
   */
  async countUnservedReconcileGenerations(
    runId: string,
    runAttempt: number,
    jobId: string,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    return tx.ciRunnerProvisioningIntent.count({
      where: {
        runId,
        runAttempt,
        jobId,
        reconcileGeneration: { gte: 1 },
        jobPickedUpAt: null,
        OR: [
          { teardownReason: null },
          { teardownReason: { notIn: [...RUNNER_SERVED_A_JOB_TEARDOWNS] } },
        ],
      },
    });
  },

  /**
   * The newest intent of each repository the fleet served since `since` — the
   * reconcile sweep's list of where to ask GitHub what is queued, and the
   * attribution (workspace, org, project) a reconcile intent copies (MOTIR-8976).
   *
   * DELIVERY intents only (generation 0): a repo listed here is one whose
   * `workflow_job` deliveries arrive, and the reconcile reads it as delivered. Its
   * own reconcile intents must not put a repo here, or a repo with no deliveries
   * would count as delivered from the tick after its first mint (MOTIR-11460).
   */
  async listLatestPerRepoSince(
    since: Date,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent[]> {
    return tx.ciRunnerProvisioningIntent.findMany({
      where: { createdAt: { gte: since }, reconcileGeneration: 0 },
      orderBy: { createdAt: 'desc' },
      distinct: ['repoOwner', 'repoName'],
    });
  },

  /**
   * Intents of one GitHub org that already stand for a runner that is not yet
   * visible as an idle runner there: `pending` (awaiting admission or dispatch)
   * and `provisioning` (booting). Owner compared case-insensitively, as GitHub
   * logins are (MOTIR-8976).
   *
   * Split by whether the intent's job asked for the on-demand label
   * (MOTIR-11727): such an intent boots a runner carrying that label, which can
   * serve either kind of job, while any other intent's runner cannot serve a job
   * that asked for it. The split is read off the stored `requestedLabels` with
   * {@link requestsOnDemandRunner} — the same exact, case-insensitive comparison
   * the boot makes — rather than an array filter in SQL, which would compare
   * case-sensitively and could disagree with what the boot registers.
   *
   * An intent whose job asked for the ARM64 label (MOTIR-11781) is counted in
   * `arm64` and in neither x86 bucket: its runner carries only that label, so
   * it can serve no x86 job, and no x86 runner can serve its job.
   */
  async countAwaitingRunnerForOwner(
    owner: string,
    tx: Prisma.TransactionClient,
  ): Promise<{ arm64: number; onDemand: number; other: number; otherNotSpot: number }> {
    const rows = await tx.ciRunnerProvisioningIntent.findMany({
      where: {
        repoOwner: { equals: owner, mode: 'insensitive' },
        status: { in: [CI_RUNNER_INTENT_PENDING, CI_RUNNER_INTENT_PROVISIONING] },
        // A runner withdrawn for an on-demand pin (MOTIR-11732) is coming to
        // nobody: its registration is gone.
        runnerWithdrawnAt: null,
      },
      select: { requestedLabels: true, capacity: true },
    });
    // The arm64 partition is cut first (MOTIR-11781): what is left is x86.
    const x86 = rows.filter((row) => !requestsArm64Runner(row.requestedLabels));
    const other = x86.filter((row) => !requestsOnDemandRunner(row.requestedLabels));
    return {
      arm64: rows.length - x86.length,
      onDemand: x86.length - other.length,
      other: other.length,
      // The ordinary intents whose machine is not KNOWN to be Spot (MOTIR-11732):
      // not booted yet, or booted on-demand. While an on-demand pin is open in
      // the org, a boot not yet made reads it and comes up on-demand, so these
      // are the ordinary intents able to take a pinned job.
      otherNotSpot: other.filter((row) => row.capacity !== 'spot').length,
    };
  },

  /**
   * The org's REGISTERED runners an on-demand pin must withdraw (MOTIR-11732):
   * a runner GitHub knows (`githubRunnerId` set) on an intent still holding a
   * claim or a container, that has taken no job and is not withdrawn yet, whose
   * machine is Spot or not known yet (`capacity` NULL — minted, still launching,
   * and it may come up Spot). An intent whose own job asked for the on-demand
   * label, or carries `onDemandAtInterruptions` Spot interruptions, boots
   * on-demand whatever the setting says, so it is left alone. Owner compared
   * case-insensitively, as GitHub logins are.
   */
  async listWithdrawableRunnersForOwner(
    owner: string,
    onDemandAtInterruptions: number,
    tx: Prisma.TransactionClient,
  ): Promise<
    Pick<
      CiRunnerProvisioningIntent,
      'id' | 'githubRunnerId' | 'repoOwner' | 'installationId' | 'requestedLabels'
    >[]
  > {
    const rows = await tx.ciRunnerProvisioningIntent.findMany({
      where: {
        repoOwner: { equals: owner, mode: 'insensitive' },
        status: { in: [CI_RUNNER_INTENT_PROVISIONING, CI_RUNNER_INTENT_RUNNING] },
        githubRunnerId: { not: null },
        jobPickedUpAt: null,
        runnerWithdrawnAt: null,
        spotInterruptionCount: { lt: onDemandAtInterruptions },
        OR: [{ capacity: null }, { capacity: 'spot' }],
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        githubRunnerId: true,
        repoOwner: true,
        installationId: true,
        requestedLabels: true,
      },
    });
    // An arm64 runner is never Spot and never takes an x86 job (MOTIR-11781), so a
    // pin has nothing to gain from withdrawing one: it is left alone, as an
    // on-demand-label runner is.
    return rows.filter(
      (row) =>
        !requestsOnDemandRunner(row.requestedLabels) && !requestsArm64Runner(row.requestedLabels),
    );
  },

  /**
   * Record that this intent's runner was WITHDRAWN from GitHub for an on-demand
   * pin (MOTIR-11732). Write-once; supervision retires the container as idle.
   */
  async markRunnerWithdrawn(id: string, at: Date, tx: Prisma.TransactionClient): Promise<boolean> {
    const { count } = await tx.ciRunnerProvisioningIntent.updateMany({
      where: { id, runnerWithdrawnAt: null },
      data: { runnerWithdrawnAt: at },
    });
    return count === 1;
  },

  /**
   * The CAPACITY each of these registered runners' machines got (MOTIR-11732),
   * keyed by GitHub runner id — the reconcile's way to tell an idle on-demand
   * machine, which may take a pinned job, from an idle Spot one. A runner with no
   * intent here, or whose capacity was never recorded, is absent.
   */
  async findCapacityByRunnerIds(
    runnerIds: number[],
    tx: Prisma.TransactionClient,
  ): Promise<Map<number, 'spot' | 'on_demand'>> {
    if (runnerIds.length === 0) return new Map();
    const rows = await tx.ciRunnerProvisioningIntent.findMany({
      where: { githubRunnerId: { in: runnerIds }, capacity: { not: null } },
      select: { githubRunnerId: true, capacity: true },
    });
    const byRunner = new Map<number, 'spot' | 'on_demand'>();
    for (const row of rows) {
      if (row.githubRunnerId !== null && row.capacity !== null) {
        byRunner.set(row.githubRunnerId, row.capacity);
      }
    }
    return byRunner;
  },

  /**
   * Whether a runner has TAKEN a later run attempt of this job (MOTIR-11732):
   * an intent whose taken job is the same repository (the taken job's own —
   * MOTIR-12266), run and job NAME at an
   * attempt after `afterAttempt`. A re-run is a new attempt with a new job id,
   * so the name is the key, exactly as the interruption count is carried.
   */
  async hasTakenLaterAttempt(
    job: { repoOwner: string; repoName: string; runId: string; jobName: string },
    afterAttempt: number,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const taken = await tx.ciRunnerProvisioningIntent.findFirst({
      where: {
        ...takenInRepository(job, true),
        takenRunId: job.runId,
        takenJobName: job.jobName,
        takenRunAttempt: { gt: afterAttempt },
      },
      select: { id: true },
    });
    return taken !== null;
  },

  /**
   * The oldest intents still awaiting a runner — the provisioner's (MOTIR-1921)
   * work queue, and the read that makes this table a seam rather than a
   * write-only log. Oldest-first by the job's own QUEUE time, not by insertion:
   * a redelivered or delayed webhook must not let a fresh job jump ahead of one
   * GitHub has already been holding.
   */
  async listPending(
    limit: number,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent[]> {
    return tx.ciRunnerProvisioningIntent.findMany({
      where: { status: CI_RUNNER_INTENT_PENDING },
      orderBy: { queuedAt: 'asc' },
      take: limit,
    });
  },

  /**
   * The oldest intent still awaiting a runner FOR ONE PROJECT — the read behind
   * the admission WAKE (MOTIR-2852).
   *
   * Scoped to a project, the wake's cheapest useful guess: the freed slot is the
   * ORG's (MOTIR-6907), so a completion in project A may also let the org's
   * project B boot — that one is left to the provisioning sweep. Ordered by `queuedAt`
   * exactly as {@link listPending} is, and for the same reason — the slot goes to
   * the job GitHub has been holding longest, not to whichever row was written
   * last.
   *
   * ⚠️ IT DOES NOT CLAIM. The row it returns is still `pending` and may be
   * claimed by the sweep, by the webhook's hot path, or by another wake before
   * the boot this feeds ever runs. {@link claimPending}'s compare-and-set is what
   * decides, and a wake that loses resolves as `already_claimed` with no second
   * container.
   */
  async findNextPendingForProject(
    projectId: string,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent | null> {
    return tx.ciRunnerProvisioningIntent.findFirst({
      where: { projectId, status: CI_RUNNER_INTENT_PENDING },
      orderBy: { queuedAt: 'asc' },
    });
  },

  /** The two job-progress stamps of one intent (MOTIR-11230) — the row read a
   *  supervision poll makes to decide whether its runner is idle. Narrow on
   *  purpose: it runs on every poll of a live container. */
  async findJobProgress(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<{
    jobPickedUpAt: Date | null;
    jobCompletedAt: Date | null;
    runnerWithdrawnAt: Date | null;
  } | null> {
    return tx.ciRunnerProvisioningIntent.findUnique({
      where: { id },
      select: { jobPickedUpAt: true, jobCompletedAt: true, runnerWithdrawnAt: true },
    });
  },

  /** One intent by id, whatever its status. */
  async findById(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent | null> {
    return tx.ciRunnerProvisioningIntent.findUnique({ where: { id } });
  },

  /**
   * CLAIM a pending intent — an atomic compare-and-set from `pending` to
   * `provisioning`, returning whether THIS caller won.
   *
   * ⚠️ THE `status: PENDING` PREDICATE IS THE CONCURRENCY GUARD, not decoration.
   * Two sweeps overlapping — a slow one still running when the next fires, or two
   * instances behind a load balancer — would otherwise both read the same pending
   * intent and both boot a runner for it. The second runner has no job to claim
   * (GitHub hands the job to whichever registers first) and would idle until its
   * timeout, billing the tenant's org for a container that did nothing. Postgres
   * evaluates the predicate under the row lock `UPDATE` takes, so exactly one
   * caller sees `count === 1`.
   *
   * A conditional UPDATE rather than `SELECT … FOR UPDATE` + write: there is
   * nothing to read between the two, so the compare-and-set is both shorter and
   * strictly harder to get wrong — no transaction has to be held open across the
   * GitHub and provider calls that follow.
   */
  async claimPending(
    id: string,
    tx: Prisma.TransactionClient,
    placement: { fleetShardId?: string | null; installFleet?: boolean } = {},
  ): Promise<boolean> {
    const result = await tx.ciRunnerProvisioningIntent.updateMany({
      where: { id, status: CI_RUNNER_INTENT_PENDING },
      // The ACCOUNT is written in the same compare-and-set (MOTIR-8968): the
      // per-account count is read-derived, so it is exact only if the account
      // lands in the transaction that counted it. The install fleet (MOTIR-11232)
      // has no account row: its intent keeps a null account and the flag.
      data: {
        status: CI_RUNNER_INTENT_PROVISIONING,
        fleetShardId: placement.fleetShardId ?? null,
        installFleet: placement.installFleet ?? false,
        fleetShardMoveReason: null,
        // A booted job is not waiting (MOTIR-9666): cleared in the same
        // compare-and-set, so no reader ever sees a claimed intent with a reason.
        waitingReason: null,
        waitingSince: null,
      },
    });
    return result.count === 1;
  },

  /** The CI containers in flight on one account — `provisioning` + `running`,
   *  the same in-flight set as `FLEET_WORKLOADS.ci_runner` (MOTIR-8968). */
  async countInFlightForShardInTx(shardId: string, tx: Prisma.TransactionClient): Promise<number> {
    return tx.ciRunnerProvisioningIntent.count({
      where: {
        fleetShardId: shardId,
        status: { in: [CI_RUNNER_INTENT_PROVISIONING, CI_RUNNER_INTENT_RUNNING] },
      },
    });
  },

  /**
   * The CI containers in flight on the INSTALL FLEET (MOTIR-11232) —
   * `provisioning` + `running` with the install-fleet flag, the set the Fleet
   * status page's install card counts. `organizationIds` narrows it to the
   * install's own orgs (the meta orgs on cloud); null counts every org (cloud
   * off, where the install's one org is any org).
   */
  async countInFlightOnInstallFleetInTx(
    organizationIds: readonly string[] | null,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    return tx.ciRunnerProvisioningIntent.count({
      where: {
        installFleet: true,
        status: { in: [CI_RUNNER_INTENT_PROVISIONING, CI_RUNNER_INTENT_RUNNING] },
        ...(organizationIds === null ? {} : { organizationId: { in: [...organizationIds] } }),
      },
    });
  },

  /**
   * The Fleet status page's CI Spot read for add-shard accounts (MOTIR-11729):
   * every intent BOOTED in `[since, until]` on one of `fleetShardIds`, counted
   * per account by capacity and by Spot interruption, in ONE grouped query
   * (`[fleetShardId, bootedAt]` serves it). A runner that never booted has no
   * capacity and is not a launch. An account with no booted intent in the
   * window is ABSENT from the map — the caller says what that means.
   *
   * Reads every tenant's rows only under a system context; under a workspace
   * context the counts come back smaller and still look believable.
   */
  async countCiSpotWindowByShardInTx(
    fleetShardIds: readonly string[],
    since: Date,
    until: Date,
    tx: Prisma.TransactionClient,
  ): Promise<Map<string, CiSpotWindowCounts>> {
    if (fleetShardIds.length === 0) return new Map();
    const groups = await tx.ciRunnerProvisioningIntent.groupBy({
      by: ['fleetShardId', 'capacity', 'teardownReason'],
      where: { fleetShardId: { in: [...fleetShardIds] }, bootedAt: { gte: since, lte: until } },
      _count: { _all: true },
    });
    const byShard = new Map<string, CiSpotWindowGroup[]>();
    for (const group of groups) {
      if (group.fleetShardId === null) continue;
      const list = byShard.get(group.fleetShardId) ?? [];
      list.push(group);
      byShard.set(group.fleetShardId, list);
    }
    return new Map([...byShard].map(([id, list]) => [id, foldCiSpotWindow(list)]));
  },

  /**
   * The same read over the INSTALL FLEET (MOTIR-11729): intents carrying the
   * install-fleet flag, booted in `[since, until]`, of the install's own orgs —
   * the population `countInFlightOnInstallFleetInTx` counts in flight.
   * `organizationIds` null counts every org (cloud off).
   */
  async countCiSpotWindowOnInstallFleetInTx(
    organizationIds: readonly string[] | null,
    since: Date,
    until: Date,
    tx: Prisma.TransactionClient,
  ): Promise<CiSpotWindowCounts> {
    const groups = await tx.ciRunnerProvisioningIntent.groupBy({
      by: ['capacity', 'teardownReason'],
      where: {
        installFleet: true,
        bootedAt: { gte: since, lte: until },
        ...(organizationIds === null ? {} : { organizationId: { in: [...organizationIds] } }),
      },
      _count: { _all: true },
    });
    return foldCiSpotWindow(groups);
  },

  /** Move a claimed intent to another account mid-boot, with why it left its
   *  first choice (MOTIR-8968). Guarded on `provisioning`. */
  async reassignShardInTx(
    id: string,
    fleetShardId: string,
    moveReason: FleetShardMoveReason,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const result = await tx.ciRunnerProvisioningIntent.updateMany({
      where: { id, status: CI_RUNNER_INTENT_PROVISIONING },
      data: { fleetShardId, fleetShardMoveReason: moveReason },
    });
    return result.count === 1;
  },

  /** Stamp the intent's FIRST `shard_capacity` deferral; a later one leaves it
   *  (MOTIR-8968). */
  async markShardCapacityDeferredInTx(
    id: string,
    at: Date,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.ciRunnerProvisioningIntent.updateMany({
      where: { id, shardCapacityDeferredAt: null },
      data: { shardCapacityDeferredAt: at },
    });
  },

  /** Record why a PENDING intent waits now (MOTIR-9666) — the reason the
   *  admission gate gave it on its latest pass. CURRENT, unlike
   *  {@link markShardCapacityDeferredInTx}: written only when the reason CHANGED,
   *  so a job waiting an hour under one reason is one write and `waitingSince`
   *  keeps the instant that reason was first given. Guarded on `pending`, so a
   *  claim that won the race is never marked waiting. */
  async recordWaitingReasonInTx(
    id: string,
    reason: string,
    at: Date,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const result = await tx.ciRunnerProvisioningIntent.updateMany({
      where: {
        id,
        status: CI_RUNNER_INTENT_PENDING,
        OR: [{ waitingReason: null }, { waitingReason: { not: reason } }],
      },
      data: { waitingReason: reason, waitingSince: at },
    });
    return result.count === 1;
  },

  /** The org's PENDING intents, grouped by why each waits now (MOTIR-9660) — the
   *  tenant's Fleet use reading. `waitingReason` null = not judged yet. */
  async countPendingForOrganizationByWaitingReason(
    organizationId: string,
    tx: Prisma.TransactionClient,
  ): Promise<Array<{ waitingReason: string | null; count: number }>> {
    const rows = await tx.ciRunnerProvisioningIntent.groupBy({
      by: ['waitingReason'],
      where: { organizationId, status: CI_RUNNER_INTENT_PENDING },
      _count: { _all: true },
    });
    return rows.map((row) => ({ waitingReason: row.waitingReason, count: row._count._all }));
  },

  /**
   * The inverse of {@link claimPending} — hand a claimed slot back to the pending
   * pool, for a refusal about the ENVIRONMENT (unconfigured, rate-limited) or one
   * the admission gate makes AFTER taking the slot (`ci_credits_exhausted`).
   *
   * Guarded on `status = provisioning` for the same reason the claim is guarded
   * on `pending`: this must never resurrect an intent that has since booted or
   * settled. `settledAt` is cleared because a row going back into the queue has
   * not settled — leaving a stale instant there would make a re-queued intent
   * read, in the table and in every report over it, as one that already finished.
   */
  async releaseClaim(id: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const result = await tx.ciRunnerProvisioningIntent.updateMany({
      where: { id, status: CI_RUNNER_INTENT_PROVISIONING },
      // The account goes with the claim, so a re-admission chooses again.
      data: {
        status: CI_RUNNER_INTENT_PENDING,
        settledAt: null,
        teardownReason: null,
        fleetShardId: null,
        installFleet: false,
        fleetShardMoveReason: null,
      },
    });
    return result.count === 1;
  },

  /**
   * {@link releaseClaim} for a boot that FAILED transiently (MOTIR-8941): the
   * intent goes back to `pending` and the attempt is counted, so the bound on
   * retries survives the process. Same `provisioning` guard as the plain release.
   */
  async releaseClaimForRetry(id: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const result = await tx.ciRunnerProvisioningIntent.updateMany({
      where: { id, status: CI_RUNNER_INTENT_PROVISIONING },
      data: {
        status: CI_RUNNER_INTENT_PENDING,
        settledAt: null,
        teardownReason: null,
        fleetShardId: null,
        installFleet: false,
        fleetShardMoveReason: null,
        bootAttempts: { increment: 1 },
      },
    });
    return result.count === 1;
  },

  /**
   * Record the GitHub runner a JIT mint just registered — BEFORE the container
   * exists.
   *
   * ⚠️ THE ORDERING IS THE POINT, not an implementation detail. §7.4's verified
   * finding is that `generate-jitconfig` registers the runner at MINT time: the
   * `201` returns a runner row before any container is created. So between the
   * mint and the boot there is a window in which GitHub holds a registered runner
   * and Motir holds nothing — and a crash in that window leaves a dangling
   * registered runner NOBODY CAN NAME, because the only id was in the dead
   * process's memory. Writing the id first closes it: the stale-claim sweep reads
   * this column and de-registers.
   */
  async recordMintedRunner(
    id: string,
    data: { githubRunnerId: number; runnerName: string },
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.ciRunnerProvisioningIntent.update({
      where: { id },
      data: { githubRunnerId: data.githubRunnerId, runnerName: data.runnerName },
    });
  },

  /**
   * Intents CLAIMED but never booted, older than `claimedBefore` — the
   * stale-claim sweep's read.
   *
   * These are the crash-in-the-window rows above: status `provisioning`, no
   * container. They are found by `updatedAt` because the claim is the last thing
   * that touched them, and they carry the `githubRunnerId` that has to be
   * de-registered.
   */
  async listStaleClaims(
    claimedBefore: Date,
    limit: number,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent[]> {
    return tx.ciRunnerProvisioningIntent.findMany({
      where: {
        status: CI_RUNNER_INTENT_PROVISIONING,
        containerId: null,
        updatedAt: { lt: claimedBefore },
      },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  },

  /**
   * In-flight intents that booted a container before `bootedBefore` — past their
   * own end, so a container they still own has outlived the job timeout. The
   * attribution reconciler reaches an intent only THROUGH a listed machine, so
   * one whose machine is already gone is found here instead (MOTIR-9347).
   */
  async listInFlightBootedBefore(
    bootedBefore: Date,
    limit: number,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent[]> {
    return tx.ciRunnerProvisioningIntent.findMany({
      where: {
        status: { in: [...CI_RUNNER_INTENT_IN_FLIGHT] },
        containerId: { not: null },
        bootedAt: { lt: bootedBefore },
      },
      orderBy: { bootedAt: 'asc' },
      take: limit,
    });
  },

  /** Record the container this intent booted, and flip it to `running`. Written
   *  as ONE statement so a handle never exists without the status that tells the
   *  reaper to watch it. */
  async recordBoot(
    id: string,
    data: CiRunnerBootRecord,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.ciRunnerProvisioningIntent.update({
      where: { id },
      data: {
        status: CI_RUNNER_INTENT_RUNNING,
        containerProvider: data.containerProvider,
        containerId: data.containerId,
        containerRegion: data.containerRegion,
        githubRunnerId: data.githubRunnerId,
        runnerName: data.runnerName,
        bootedAt: data.bootedAt,
        fleetShardId: data.fleetShardId ?? null,
        capacity: data.capacity,
      },
    });
  },

  /** Record when the container was observed running, and the boot latency that
   *  implies — ADR §6's budget made measurable. */
  async recordStarted(
    id: string,
    startedAt: Date,
    bootLatencyMs: number,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.ciRunnerProvisioningIntent.update({
      where: { id },
      data: { startedAt, bootLatencyMs },
    });
  },

  /**
   * Stamp that this intent's RUNNER has taken a job (MOTIR-11230). The first
   * stamp wins — a later observation of the same fact moves nothing. Answers
   * whether this call wrote it.
   */
  async markJobPickedUp(id: string, at: Date, tx: Prisma.TransactionClient): Promise<boolean> {
    const { count } = await tx.ciRunnerProvisioningIntent.updateMany({
      where: { id, jobPickedUpAt: null },
      data: { jobPickedUpAt: at },
    });
    return count === 1;
  },

  /**
   * Stamp `jobPickedUpAt` on the intent whose RUNNER GitHub assigned a job to
   * (MOTIR-11230). Keyed on the runner id ALONE, not on the job: a fleet runner
   * takes whichever queued job carries its label, so the job it runs is often
   * not the one its intent was booted for. GitHub's runner ids are unique, so
   * this matches at most one row; `@@index([githubRunnerId])` serves it.
   */
  async markJobPickedUpByRunner(
    githubRunnerId: number,
    at: Date,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const { count } = await tx.ciRunnerProvisioningIntent.updateMany({
      where: { githubRunnerId, jobPickedUpAt: null },
      data: { jobPickedUpAt: at },
    });
    return count;
  },

  /**
   * Store the job a runner TOOK on its intent (MOTIR-11728) — its repository
   * (MOTIR-12266), run id, attempt, job id and name — keyed on the runner id alone, exactly as
   * {@link markJobPickedUpByRunner} is, and WRITE-ONCE: an ephemeral runner runs
   * one job, so a later delivery naming the same runner never moves it.
   */
  async markTakenJobByRunner(
    githubRunnerId: number,
    job: CiRunnerTakenJob,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const { count } = await tx.ciRunnerProvisioningIntent.updateMany({
      where: { githubRunnerId, takenJobId: null },
      data: {
        takenRepoOwner: job.repoOwner,
        takenRepoName: job.repoName,
        takenRunId: job.runId,
        takenRunAttempt: job.runAttempt,
        takenJobId: job.jobId,
        takenJobName: job.jobName,
      },
    });
    return count;
  },

  /**
   * The Spot-interruption count a newly queued job carries (MOTIR-11728): the
   * taken-job count of the latest intent, at an EARLIER run attempt of the same
   * repository (the TAKEN job's own, MOTIR-12266), run and job NAME, whose runner was reclaimed while working it
   * and whose re-run was asked for. A re-run gives the job a new id but keeps
   * its name, so the name is the key. 0 when there is none, or no name.
   *
   * `pending` counts as asked for: the queued delivery of an accepted re-run can
   * arrive before the supervisor has written `requested`.
   */
  async findCarriedSpotInterruptions(
    job: {
      repoOwner: string;
      repoName: string;
      runId: string;
      jobName: string | null;
      runAttempt: number;
    },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    if (!job.jobName) return 0;
    const earlier = await tx.ciRunnerProvisioningIntent.findFirst({
      where: {
        ...takenInRepository(job, false),
        takenRunId: job.runId,
        takenJobName: job.jobName,
        takenRunAttempt: { lt: job.runAttempt },
        rerunState: { in: [...RERUN_CARRIES_COUNT] },
        takenJobSpotInterruptions: { not: null },
      },
      orderBy: [{ takenRunAttempt: 'desc' }, { settledAt: 'desc' }],
      select: { takenJobSpotInterruptions: true },
    });
    return earlier?.takenJobSpotInterruptions ?? 0;
  },

  /**
   * Whether GitHub has reported ONE job as having FINISHED ITS WORK — completed
   * with a {@link FINISHED_WORK_CONCLUSIONS} conclusion — on any intent booted
   * for it (MOTIR-11728). Only such a job is spared a Spot re-run. A job the
   * reclaim cut off ALSO completes, usually before the supervisor settles, but
   * as `failure` / `cancelled`; and a completion whose conclusion is unknown is
   * not proof the work was done, so it is re-run too.
   */
  async isJobFinishedWork(
    job: { runId: string; runAttempt: number; jobId: string },
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const row = await tx.ciRunnerProvisioningIntent.findFirst({
      where: {
        ...job,
        jobCompletedAt: { not: null },
        jobConclusion: { in: [...FINISHED_WORK_CONCLUSIONS] },
      },
      select: { id: true },
    });
    return row !== null;
  },

  /**
   * Re-runs still to request (MOTIR-11728): `pending`, and not asked for since
   * `askedBefore` — the reconcile pass's read, oldest interruption first.
   */
  async listPendingReruns(
    askedBefore: Date,
    limit: number,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent[]> {
    return tx.ciRunnerProvisioningIntent.findMany({
      where: {
        rerunState: 'pending',
        OR: [{ rerunAttemptedAt: null }, { rerunAttemptedAt: { lt: askedBefore } }],
      },
      orderBy: { settledAt: 'asc' },
      take: limit,
    });
  },

  /**
   * The Spot-interrupted jobs of ONE workflow run whose re-run is still `pending`,
   * or `capped` (MOTIR-12887), oldest interruption first: the ones one attempt can
   * re-run together, and the ones that must not run again. The repository is the
   * TAKEN job's own.
   */
  async listUnaskedRerunsOfRun(
    run: { repoOwner: string; repoName: string; runId: string },
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent[]> {
    return tx.ciRunnerProvisioningIntent.findMany({
      where: {
        ...takenInRepository(run, false),
        takenRunId: run.runId,
        rerunState: { in: ['pending', 'capped'] },
      },
      orderBy: { settledAt: 'asc' },
    });
  },

  /**
   * Claim ONE pending re-run for a request (MOTIR-11728): stamps
   * `rerunAttemptedAt` only while the row still reads as it was listed, so two
   * passes that listed the same row cannot both ask GitHub.
   */
  async claimRerunAttempt(
    id: string,
    previousAttemptAt: Date | null,
    at: Date,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.ciRunnerProvisioningIntent.updateMany({
      where: { id, rerunState: 'pending', rerunAttemptedAt: previousAttemptAt },
      data: { rerunAttemptedAt: at },
    });
    return count === 1;
  },

  /**
   * Move a PENDING re-run to its outcome (MOTIR-11728). Only a `pending` row
   * moves, so a settled outcome is never overwritten.
   */
  async recordRerunOutcome(
    id: string,
    state: Exclude<CiRunnerRerunState, 'pending' | 'capped'>,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.ciRunnerProvisioningIntent.updateMany({
      where: { id, rerunState: 'pending' },
      data: { rerunState: state },
    });
    return count === 1;
  },

  /**
   * Stamp `jobCompletedAt` on every intent booted for ONE job (MOTIR-11230) —
   * every reconcile generation, whatever its status, because the delivery can
   * arrive before an intent's container has even booted.
   */
  async markJobCompleted(
    job: { runId: string; runAttempt: number; jobId: string },
    at: Date,
    conclusion: string | null,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const { count } = await tx.ciRunnerProvisioningIntent.updateMany({
      where: { ...job, jobCompletedAt: null },
      data: { jobCompletedAt: at, jobConclusion: conclusion },
    });
    return count;
  },

  /**
   * Move an intent to a terminal status with the reason it got there.
   *
   * ⚠️ THE FIRST SETTLE WINS (MOTIR-6908). An intent already `completed` or
   * `failed` is left as it is, and the answer is `false`. Two paths can reach the
   * same intent: an org STOP settles it with `credits_exhausted` / `admin_stop`
   * while its supervisor is still polling, and the supervisor's own settle a
   * moment later must not overwrite why the container really ended.
   */
  async settle(
    id: string,
    data: CiRunnerSettleRecord,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.ciRunnerProvisioningIntent.updateMany({
      where: {
        id,
        status: { notIn: [CI_RUNNER_INTENT_COMPLETED, CI_RUNNER_INTENT_FAILED] },
      },
      data: {
        status: data.status,
        teardownReason: data.teardownReason,
        settledAt: data.settledAt,
        failureDetail: data.failureDetail,
        ...(data.startedAt === undefined ? {} : { startedAt: data.startedAt }),
        ...(data.bootLatencyMs === undefined ? {} : { bootLatencyMs: data.bootLatencyMs }),
        ...(data.spotRerun ? data.spotRerun : {}),
      },
    });
    return count === 1;
  },

  /**
   * Intents still holding a container — the REAPER's read, and the read that
   * recovers attribution for a container the provider reports.
   *
   * Keyed on `containerId` rather than on the intent id because the reaper starts
   * from what the PROVIDER says exists, which is the only source that is still
   * right after the orchestrator has crashed.
   */
  async findByContainerId(
    provider: string,
    containerId: string,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent | null> {
    return tx.ciRunnerProvisioningIntent.findFirst({
      where: { containerProvider: provider, containerId },
    });
  },

  /**
   * How many runners are IN FLIGHT for one ORGANISATION — the `ci_runner` term of
   * the org's pool (MOTIR-6907, `docs/decisions/fleet-per-org-pool.md` §2).
   *
   * ⚠️ Read UNDER THE FLEET ADMISSION LOCK and inside the same transaction as the
   * claim it guards, never on its own: it is the read half of a read-derived
   * write, and a count taken outside the lock is a snapshot two racers can both
   * act on. See `ciFleetAdmissionLockRepository.lockScope`.
   *
   * "In flight" is `provisioning` + `running` — the same window the reaper uses,
   * and the reason completion frees a slot with no extra bookkeeping: settling an
   * intent to `completed`/`failed` drops it out of this set in the same write
   * that ends the container. Rides `[organization_id, status]`.
   */
  async countInFlightForOrganization(
    organizationId: string,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    return tx.ciRunnerProvisioningIntent.count({
      where: { organizationId, status: { in: [...CI_RUNNER_INTENT_IN_FLIGHT] } },
    });
  },

  /**
   * Every intent ONE ORGANISATION has open — waiting for a container or in
   * flight — OLDEST QUEUED FIRST: the org Fleet page's CI jobs, one row each.
   * Unbounded for the same reason as {@link listInFlightForOrganization}: the
   * org's pool bounds what is in flight, and its plan figure what waits. Rides
   * `[organization_id, status]`.
   */
  async listOpenForOrganization(
    organizationId: string,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent[]> {
    return tx.ciRunnerProvisioningIntent.findMany({
      where: {
        organizationId,
        status: { in: [CI_RUNNER_INTENT_PENDING, ...CI_RUNNER_INTENT_IN_FLIGHT] },
      },
      orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
    });
  },

  /**
   * Every intent ONE ORGANISATION has in flight — the input of an org STOP
   * (MOTIR-6908, `fleetStopService.stopOrganization`). Unbounded on purpose: the
   * org's pool bounds it (500 by default), and a stop that tore down only the
   * first page would leave the rest running on a zero balance. Rides
   * `[organization_id, status]`.
   */
  async listInFlightForOrganization(
    organizationId: string,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent[]> {
    return tx.ciRunnerProvisioningIntent.findMany({
      where: { organizationId, status: { in: [...CI_RUNNER_INTENT_IN_FLIGHT] } },
      orderBy: { createdAt: 'asc' },
    });
  },

  /**
   * Every CI container whose JOB HAS STARTED and has not settled — the input of
   * the live charge (MOTIR-6910). A container still booting has run nothing
   * GitHub would bill, so it accrues nothing yet. Rides `[status, bootedAt]`.
   */
  async listStartedInFlight(tx: Prisma.TransactionClient): Promise<CiRunnerProvisioningIntent[]> {
    return tx.ciRunnerProvisioningIntent.findMany({
      where: { status: { in: [...CI_RUNNER_INTENT_IN_FLIGHT] }, startedAt: { not: null } },
      orderBy: { createdAt: 'asc' },
    });
  },

  /**
   * Lock ONE intent for the live charge's read-derived write (MOTIR-6910) and
   * re-read what the decision needs. `FOR UPDATE`, because two ticks that
   * overlap (a slow one and the next) would otherwise both read the same
   * checkpoint and both add the minutes since it. Null when the row is gone.
   */
  async lockForAccrual(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<{ status: string; startedAt: Date | null } | null> {
    const rows = await tx.$queryRaw<{ status: string; started_at: Date | null }[]>`
      SELECT "status", "started_at" FROM "ci_runner_provisioning_intent"
      WHERE "id" = ${id}
      FOR UPDATE
    `;
    const row = rows[0];
    return row ? { status: row.status, startedAt: row.started_at } : null;
  },

  /**
   * How many CI RUNNERS are in flight across the whole fleet — the `ci_runner`
   * term of the fleet-wide census (`fleetCeilingService.census`).
   *
   * Since MOTIR-6907 no admission decides on this number: capacity is the
   * ORGANISATION's pool ({@link countInFlightForOrganization}), and the
   * fleet-wide total is an operator's reading, not a limit. Read the census from
   * `lib/ciFleet/workloads.ts`, where this is registered as `ci_runner`.
   */
  async countInFlightFleetWide(tx: Prisma.TransactionClient): Promise<number> {
    return tx.ciRunnerProvisioningIntent.count({
      where: { status: { in: [...CI_RUNNER_INTENT_IN_FLIGHT] } },
    });
  },

  /**
   * The DISTINCT organisations holding at least one intent in flight — the CI
   * term of the fleet monitor's "who is running anything" (MOTIR-7316). Ids only,
   * never the rows. Rides `[organization_id, status]`.
   */
  async listOrganizationsInFlight(tx: Prisma.TransactionClient): Promise<string[]> {
    const rows = await tx.ciRunnerProvisioningIntent.findMany({
      where: { status: { in: [...CI_RUNNER_INTENT_IN_FLIGHT] } },
      distinct: ['organizationId'],
      select: { organizationId: true },
    });
    return rows.map((row) => row.organizationId);
  },

  /**
   * How many of one organisation's intents SETTLED at or after `since` — the
   * fleet monitor's "was any CI running in the window" for an org with nothing
   * in flight now (MOTIR-7316).
   */
  async countSettledForOrganizationSince(
    organizationId: string,
    since: Date,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    return tx.ciRunnerProvisioningIntent.count({
      where: { organizationId, settledAt: { gte: since } },
    });
  },

  /** Every intent whose container is still supposed to be alive. Used to settle
   *  the rows a reap destroyed, so the table cannot keep claiming a container
   *  exists after the sweeper has removed it. */
  async listInFlight(
    limit: number,
    tx: Prisma.TransactionClient,
  ): Promise<CiRunnerProvisioningIntent[]> {
    return tx.ciRunnerProvisioningIntent.findMany({
      where: { status: { in: [...CI_RUNNER_INTENT_IN_FLIGHT] } },
      orderBy: { bootedAt: 'asc' },
      take: limit,
    });
  },

  /**
   * When ONE organisation's newest intent settled with `teardownReason`, or null
   * — the platform Fleet card's "last stopped by an organisation admin" moment.
   */
  async latestSettledForOrganization(
    organizationId: string,
    teardownReason: string,
    tx: Prisma.TransactionClient,
  ): Promise<Date | null> {
    const agg = await tx.ciRunnerProvisioningIntent.aggregate({
      where: { organizationId, teardownReason, settledAt: { not: null } },
      _max: { settledAt: true },
    });
    return agg._max.settledAt ?? null;
  },

  /** How many of ONE organisation's intents settled with `teardownReason` in `[from, to]`. */
  async countSettledForOrganizationBetween(
    organizationId: string,
    teardownReason: string,
    from: Date,
    to: Date,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    return tx.ciRunnerProvisioningIntent.count({
      where: { organizationId, teardownReason, settledAt: { gte: from, lte: to } },
    });
  },
};
