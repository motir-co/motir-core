import type { CiRunnerProvisioningIntent, Prisma } from '@/generated/prisma/client';
import { withSystemContext } from '@/lib/workspaces/context';
import {
  ciRunnerProvisioningIntentRepository as intents,
  type CiRunnerSettleRecord,
} from '@/lib/repositories/ciRunnerProvisioningIntentRepository';
import {
  actionsRunsClient,
  ActionsRunsError,
  type ActionsRerunRef,
  type RerunResolution,
} from '@/lib/github/actionsRuns';
import { runnerJitConfigClient, RunnerJitApiError } from '@/lib/github/runnerJitConfig';
import { fleetRunnerTargetFor } from '@/lib/ciFleet/runnerTarget';
import { ciSpotRerunPinRepository as pins } from '@/lib/repositories/ciSpotRerunPinRepository';
import { ciSpotRerunPinService } from '@/lib/services/ciSpotRerunPinService';
import { ciSpotSettingReader } from '@/lib/services/ciSpotSettingReader';
import {
  githubRunnerCallLedgerService as runnerCallLedger,
  runnerCallReachedGithub,
} from '@/lib/services/githubRunnerCallLedgerService';

// THE RE-RUN OF A JOB A SPOT RECLAIM CUT OFF (MOTIR-11728).
//
// A CI runner EC2 reclaimed for Spot capacity settles `spot_interrupted`. When
// the runner had TAKEN a job, that job is re-run on GitHub — once at any
// capacity, a second time with the re-run's intent booted on-demand, and never
// a third time. The count crosses the re-run by repository + run id + job NAME,
// because a re-run is a new run attempt with new job ids. The repository is the
// TAKEN job's own (MOTIR-12266): a fleet runner is org-level, so it may have
// been booted for a job in another repository than the one it took.
//
//   1 · {@link planSpotRerun}, read BEFORE the supervisor's settle, decides the
//       taken job's count and the re-run's starting state. The settle writes it
//       in the same statement, so it lands only when that settle WINS — an org
//       stop or the reaper that settled first never leads to a re-run, and a
//       replayed step (whose settle loses) asks GitHub nothing.
//   2 · {@link requestSpotRerun} asks GitHub once, right after the winning
//       settle, and records the answer.
//   3 · {@link retryPendingSpotReruns}, on the reconcile pass, asks again for a
//       re-run GitHub refused for a reason that may clear (the run not finished
//       yet), until it accepts, refuses for good, or 24 hours pass.
//
// JOBS OF ONE RUN ARE RE-RUN TOGETHER (MOTIR-12887). A re-run is a new attempt of
// the whole run, and GitHub refuses another while it is going. Asked for one job
// at a time, N jobs a reclaim cut off are N attempts end to end — codegraph run
// 49562179015 took attempts 2 to 5, over 100 minutes, for four jobs. So when the
// run owes more than one, {@link rerunTogether} asks GitHub once to re-run the
// run's failed jobs, and every owed job among them is recorded `requested`.
//
// THE SECOND RE-RUN IS PINNED TO ON-DEMAND (MOTIR-11732). Before it is asked
// for, {@link pinAndWithdraw} writes the org's on-demand pin hold and withdraws
// every jobless Spot runner registered there — in that order, so no Spot
// runner can be registered after the sweep without its boot having read the
// hold (see `ciRunnerBootService`'s `requestedCapacity` for the race argument).
// A withdrawal that failed for any reason but the runner having gone busy
// leaves the re-run `pending`, to be asked for again with a fresh sweep.
//
// Nothing here throws into supervision or the reconcile, and nothing logged or
// stored carries GitHub's response body — only its status.

/** The most re-runs one job gets: a third interruption is recorded, not re-run. */
export const MAX_SPOT_RERUNS = 2;

/** The carried count at which the re-run's intent boots on-demand. */
export const ON_DEMAND_AT_SPOT_INTERRUPTIONS = 2;

/** How long a refused re-run is retried, measured from the interruption. */
export const SPOT_RERUN_RETRY_WINDOW_MS = 24 * 60 * 60_000;

/** The least gap between two asks for one re-run — also what keeps the reconcile
 *  pass off a re-run the settling supervisor is asking for at that moment. */
export const SPOT_RERUN_RETRY_GAP_MS = 2 * 60_000;

/** Re-runs one reconcile pass asks for at most. */
const RERUNS_PER_PASS = 50;

type RerunIntent = Pick<
  CiRunnerProvisioningIntent,
  | 'id'
  | 'repoOwner'
  | 'repoName'
  | 'installationId'
  | 'takenRepoOwner'
  | 'takenRepoName'
  | 'takenRunId'
  | 'takenRunAttempt'
  | 'takenJobId'
  | 'takenJobName'
  | 'takenJobSpotInterruptions'
  | 'runnerName'
>;

/** A re-run that can be asked for now: the job's id in the run's latest attempt. */
type ResolvedRerun = Extract<RerunResolution, { kind: 'rerun' }>;

/** What one ask of GitHub came to. */
export type SpotRerunAsk = 'requested' | 'refused' | 'superseded' | 'pending';

/** One ask, and how many OTHER owed jobs of the run the same attempt re-runs. */
interface RerunAsked {
  ask: SpotRerunAsk;
  alongside: number;
}

/**
 * The re-run bookkeeping a `spot_interrupted` settle writes, or `undefined` when
 * the runner took no job (the job it was booted for is still queued, and the
 * reconcile covers it like any lost runner) or the job it took had already
 * finished its work (`success` / `skipped`). A job GitHub reported `failure` or
 * `cancelled` is the one the reclaim cut off, and is re-run. A third interruption is written `capped` and warned about.
 */
export async function planSpotRerun(
  intentId: string,
  settledAt: Date,
  tx: Prisma.TransactionClient,
): Promise<CiRunnerSettleRecord['spotRerun']> {
  const intent = await intents.findById(intentId, tx);
  if (!intent?.takenJobId || !intent.takenRunId || intent.takenRunAttempt === null) {
    return undefined;
  }
  const taken = {
    runId: intent.takenRunId,
    runAttempt: intent.takenRunAttempt,
    jobId: intent.takenJobId,
  };
  if (await intents.isJobFinishedWork(taken, tx)) {
    console.warn('[ciSpotRerun] the reclaimed runner’s job had already passed — no re-run', {
      intentId,
      ...jobLabel(intent),
    });
    return undefined;
  }
  if (!intent.takenJobName) {
    console.warn('[ciSpotRerun] the interrupted job has no name — its count cannot be carried', {
      intentId,
      ...jobLabel(intent),
    });
  }
  const prior = await intents.findCarriedSpotInterruptions(
    {
      ...takenRepositoryOf(intent),
      runId: intent.takenRunId,
      jobName: intent.takenJobName,
      runAttempt: intent.takenRunAttempt,
    },
    tx,
  );
  const count = prior + 1;
  if (count > MAX_SPOT_RERUNS) {
    console.warn('[ciSpotRerun] a job was interrupted by Spot a third time — not re-run', {
      intentId,
      interruptions: count,
      ...jobLabel(intent),
    });
    return { takenJobSpotInterruptions: count, rerunState: 'capped', rerunAttemptedAt: null };
  }
  return { takenJobSpotInterruptions: count, rerunState: 'pending', rerunAttemptedAt: settledAt };
}

/**
 * Ask GitHub to re-run the job a reclaimed runner took, ONCE, and record the
 * answer: `requested` on 201; `refused` for good; `superseded` when a later
 * attempt of the run already ran the job again; `pending` (to be retried by the
 * reconcile pass) while the run is still going, on a refusal that may clear or
 * on a call that failed. NEVER THROWS.
 *
 * THE JOB IS RESOLVED IN THE RUN'S LATEST ATTEMPT FIRST (MOTIR-12788). A re-run
 * starts a new attempt with new job ids, so when one reclaim cuts off several
 * jobs of a run, every re-run after the first is asked for once the attempt the
 * first one started has ended — against that attempt's copy of the job, never
 * the id the runner took. Otherwise only the first job of the run is re-run.
 *
 * WHEN THE RUN OWES OTHER RE-RUNS TOO, they are asked for with this one, in one
 * attempt (MOTIR-12887) — see {@link rerunTogether}.
 */
export async function requestSpotRerun(
  intent: RerunIntent,
  now: Date = new Date(),
): Promise<SpotRerunAsk> {
  return (await askForRerun(intent, now)).ask;
}

async function askForRerun(intent: RerunIntent, now: Date): Promise<RerunAsked> {
  const alone = (ask: SpotRerunAsk): RerunAsked => ({ ask, alongside: 0 });
  if (!intent.takenJobId || !intent.takenRunId || intent.takenRunAttempt === null) {
    return alone('refused');
  }
  const ref = rerunRefOf(intent);
  const resolved = await resolveQuietly(intent, ref);
  if (resolved.kind === 'wait') return alone('pending');
  if (resolved.kind === 'gone') return alone(await refuse(intent, 404, now));
  if (resolved.kind === 'stale') {
    return alone(await supersedeStale(intent, resolved.headSha, now));
  }
  if (resolved.kind === 'superseded') {
    return alone(await supersede(intent, resolved.runAttempt, now));
  }
  const others = await othersOwed(intent, ref, resolved);
  if (others.length > 0) {
    const together = await rerunTogether(intent, others, ref, now);
    if (together !== null) return together;
  }
  return alone(await rerunAlone(intent, ref, resolved, now));
}

/** Ask for the ONE job, by its id in the run's latest attempt. */
async function rerunAlone(
  intent: RerunIntent,
  ref: ActionsRerunRef,
  resolved: ResolvedRerun,
  now: Date,
): Promise<SpotRerunAsk> {
  if (pinsTheRerun(intent) && (await pinAndWithdraw(intent, now)) === 'blocked') {
    return 'pending';
  }
  let answer: Awaited<ReturnType<typeof actionsRunsClient.rerunJob>>;
  try {
    answer = await actionsRunsClient.rerunJob(ref, resolved.jobId, intent.takenRunId!);
  } catch (err) {
    console.warn('[ciSpotRerun] the re-run could not be asked for — left pending', {
      intentId: intent.id,
      status: err instanceof ActionsRunsError ? err.status : null,
      ...jobLabel(intent),
    });
    return 'pending';
  }
  if (answer === true) {
    await recordOutcome(intent.id, 'requested');
    console.warn('[ciSpotRerun] a Spot-interrupted job was re-run', {
      intentId: intent.id,
      interruptions: intent.takenJobSpotInterruptions,
      rerunJobId: resolved.jobId,
      fromAttempt: resolved.runAttempt,
      ...jobLabel(intent),
    });
    return 'requested';
  }
  if (answer.mayClear) {
    console.warn('[ciSpotRerun] GitHub refused the re-run for now — left pending', {
      intentId: intent.id,
      status: answer.status,
      ...jobLabel(intent),
    });
    return 'pending';
  }
  return refuse(intent, answer.status, now);
}

/**
 * The OTHER re-runs this run still owes that "re-run failed jobs" covers
 * (MOTIR-12887): pending, still the interrupted copy in the run's latest attempt,
 * and concluded `failure` there. Empty unless this job is a `failure` too. A job
 * GitHub shows as `cancelled` is left out, because GitHub documents the call for
 * failed jobs only: it stays pending and is resolved against the new attempt on a
 * later pass. Empty too when a failed job of the run is `capped`: the call would
 * re-run it a third time. NEVER THROWS — a read that failed answers none, and the one job is
 * asked for by itself.
 */
async function othersOwed(
  intent: RerunIntent,
  ref: ActionsRerunRef,
  resolved: ResolvedRerun,
): Promise<RerunIntent[]> {
  try {
    const unasked = await withSystemContext((tx) =>
      intents.listUnaskedRerunsOfRun(
        { ...takenRepositoryOf(intent), runId: intent.takenRunId! },
        tx,
      ),
    );
    const others = unasked.filter(
      (other) => other.id !== intent.id && other.takenJobId && other.takenRunAttempt !== null,
    );
    if (!others.some((other) => other.rerunState === 'pending')) return [];
    const failed = await actionsRunsClient.listFailedJobIds(
      ref,
      intent.takenRunId!,
      resolved.runAttempt,
    );
    if (!failed.has(resolved.jobId)) return [];
    const owed: RerunIntent[] = [];
    for (const other of others) {
      const its = await resolveQuietly(other, ref);
      if (its.kind !== 'rerun' || !failed.has(its.jobId)) continue;
      if (other.rerunState === 'capped') return [];
      owed.push(other);
    }
    return owed;
  } catch (err) {
    console.warn('[ciSpotRerun] the run’s other re-runs could not be read — asking for one job', {
      intentId: intent.id,
      detail: detailOf(err),
      ...jobLabel(intent),
    });
    return [];
  }
}

/**
 * Ask GitHub ONCE to re-run the run's failed jobs — this one and `others` — in
 * one attempt, and record each `requested` (MOTIR-12887). A job of the run that
 * failed on its own is re-run with them; GitHub has no call that re-runs a chosen
 * few. Every job on its second re-run is pinned to on-demand first, and one that
 * cannot be holds the whole ask back, as it does on its own.
 *
 * `null` when GitHub refused for good: the caller then asks for the one job.
 */
async function rerunTogether(
  intent: RerunIntent,
  others: readonly RerunIntent[],
  ref: ActionsRerunRef,
  now: Date,
): Promise<RerunAsked | null> {
  const all = [intent, ...others];
  for (const owed of all) {
    if (pinsTheRerun(owed) && (await pinAndWithdraw(owed, now)) === 'blocked') {
      return { ask: 'pending', alongside: 0 };
    }
  }
  let answer: Awaited<ReturnType<typeof actionsRunsClient.rerunFailedJobs>>;
  try {
    answer = await actionsRunsClient.rerunFailedJobs(ref, intent.takenRunId!);
  } catch (err) {
    console.warn('[ciSpotRerun] the run’s re-runs could not be asked for — left pending', {
      intentId: intent.id,
      status: err instanceof ActionsRunsError ? err.status : null,
      ...jobLabel(intent),
    });
    return { ask: 'pending', alongside: 0 };
  }
  if (answer !== true) {
    console.warn('[ciSpotRerun] GitHub refused to re-run the run’s failed jobs together', {
      intentId: intent.id,
      status: answer.status,
      mayClear: answer.mayClear,
      ...jobLabel(intent),
    });
    return answer.mayClear ? { ask: 'pending', alongside: 0 } : null;
  }
  let alongside = 0;
  for (const owed of all) {
    const recorded = await recordOutcome(owed.id, 'requested');
    if (recorded && owed.id !== intent.id) alongside += 1;
  }
  console.warn('[ciSpotRerun] a run’s Spot-interrupted jobs were re-run together', {
    intentId: intent.id,
    jobNames: all.map((owed) => owed.takenJobName),
    ...jobLabel(intent),
  });
  return { ask: 'requested', alongside };
}

/** Where the re-run is asked: the TAKEN job's repository (MOTIR-12266), never
 *  the one the runner was booted for — the run and job ids are the taken job's.
 *  The org, and so the installation and the target, is the same, since a fleet
 *  runner is org-level. */
function rerunRefOf(intent: RerunIntent): ActionsRerunRef {
  const taken = takenRepositoryOf(intent);
  return { owner: taken.repoOwner, repo: taken.repoName, target: fleetRunnerTargetFor(intent) };
}

/** {@link actionsRunsClient.resolveRerunJob}, with a read that failed answered
 *  as `wait`: the re-run stays pending and is resolved again on the next pass. */
async function resolveQuietly(intent: RerunIntent, ref: ActionsRerunRef): Promise<RerunResolution> {
  try {
    const resolved = await actionsRunsClient.resolveRerunJob(ref, {
      runId: intent.takenRunId!,
      runAttempt: intent.takenRunAttempt!,
      jobId: intent.takenJobId!,
      jobName: intent.takenJobName,
      runnerName: intent.runnerName,
    });
    if (resolved.kind === 'wait') {
      console.warn('[ciSpotRerun] the run is still going — the re-run waits for it to end', {
        intentId: intent.id,
        ...jobLabel(intent),
      });
    }
    return resolved;
  } catch (err) {
    console.warn('[ciSpotRerun] the run could not be read — the re-run is left pending', {
      intentId: intent.id,
      status: err instanceof ActionsRunsError ? err.status : null,
      ...jobLabel(intent),
    });
    return { kind: 'wait' };
  }
}

/** A re-run GitHub will never take: recorded `refused`, its pin closed. */
async function refuse(intent: RerunIntent, status: number, now: Date): Promise<'refused'> {
  await recordOutcome(intent.id, 'refused');
  await ciSpotRerunPinService.closePinForRerun(intent.id, 'rerun_refused', now);
  console.warn('[ciSpotRerun] GitHub refused the re-run — not retried', {
    intentId: intent.id,
    status,
    ...jobLabel(intent),
  });
  return 'refused';
}

/** A job a later attempt already ran again: recorded `superseded`, its pin
 *  closed, and nothing asked of GitHub. */
async function supersede(
  intent: RerunIntent,
  runAttempt: number,
  now: Date,
): Promise<'superseded'> {
  await recordOutcome(intent.id, 'superseded');
  await ciSpotRerunPinService.closePinForRerun(intent.id, 'rerun_superseded', now);
  console.warn('[ciSpotRerun] a later attempt already ran the job again — not re-run', {
    intentId: intent.id,
    latestAttempt: runAttempt,
    ...jobLabel(intent),
  });
  return 'superseded';
}

/** A run of a commit that is no longer the head (MOTIR-12861): recorded
 *  `superseded` — the head has its own run — its pin closed, nothing asked of
 *  GitHub. Re-running it would take the branch's `cancel-in-progress` slot and
 *  cancel the head's run. */
async function supersedeStale(
  intent: RerunIntent,
  headSha: string,
  now: Date,
): Promise<'superseded'> {
  await recordOutcome(intent.id, 'superseded');
  await ciSpotRerunPinService.closePinForRerun(intent.id, 'rerun_superseded', now);
  console.warn('[ciSpotRerun] the run is of a commit that is no longer the head — not re-run', {
    intentId: intent.id,
    runCommit: headSha,
    ...jobLabel(intent),
  });
  return 'superseded';
}

export interface SpotRerunRetryOutcome {
  requested: number;
  refused: number;
  superseded: number;
  expired: number;
  pending: number;
}

/**
 * The reconcile pass's retry of every PENDING re-run not asked for in the last
 * {@link SPOT_RERUN_RETRY_GAP_MS}: `expired` once 24 hours have passed since the
 * interruption, otherwise asked again — each claimed first, so two passes never
 * ask for the same re-run at once. NEVER THROWS.
 */
export async function retryPendingSpotReruns(now: Date): Promise<SpotRerunRetryOutcome> {
  const outcome: SpotRerunRetryOutcome = {
    requested: 0,
    refused: 0,
    superseded: 0,
    expired: 0,
    pending: 0,
  };
  let due: CiRunnerProvisioningIntent[];
  try {
    due = await withSystemContext((tx) =>
      intents.listPendingReruns(
        new Date(now.getTime() - SPOT_RERUN_RETRY_GAP_MS),
        RERUNS_PER_PASS,
        tx,
      ),
    );
  } catch (err) {
    console.error('[ciSpotRerun] could not read the pending re-runs', {
      detail: detailOf(err),
    });
    return outcome;
  }
  for (const intent of due) {
    // A pending re-run is only ever written by a settle, so it has a settle instant.
    const interruptedAt = intent.settledAt ?? now;
    if (now.getTime() - interruptedAt.getTime() >= SPOT_RERUN_RETRY_WINDOW_MS) {
      if (await recordOutcome(intent.id, 'expired')) {
        outcome.expired += 1;
        await ciSpotRerunPinService.closePinForRerun(intent.id, 'rerun_expired', now);
        console.warn('[ciSpotRerun] a re-run was still refused 24 hours on — given up', {
          intentId: intent.id,
          ...jobLabel(intent),
        });
      }
      continue;
    }
    let claimed = false;
    try {
      claimed = await withSystemContext((tx) =>
        intents.claimRerunAttempt(intent.id, intent.rerunAttemptedAt, now, tx),
      );
    } catch (err) {
      console.error('[ciSpotRerun] could not claim a re-run', {
        intentId: intent.id,
        detail: detailOf(err),
      });
    }
    if (!claimed) continue;
    const { ask, alongside } = await askForRerun(intent, now);
    outcome[ask] += 1;
    // Re-run by the same attempt: no longer pending, so their own turn in this
    // loop claims nothing.
    outcome.requested += alongside;
  }
  return outcome;
}

/** Whether this re-run is the one pinned to on-demand capacity: the taken job's
 *  count has reached {@link ON_DEMAND_AT_SPOT_INTERRUPTIONS}. A job with no name
 *  never carries a count, so it never gets here. */
function pinsTheRerun(intent: RerunIntent): boolean {
  return (
    (intent.takenJobSpotInterruptions ?? 0) >= ON_DEMAND_AT_SPOT_INTERRUPTIONS &&
    intent.takenJobName !== null &&
    intent.takenRunAttempt !== null
  );
}

/**
 * THE PIN, THEN THE SWEEP (MOTIR-11732) — what must have happened before the
 * second re-run is asked for:
 *
 *   1 · the org's on-demand pin hold is written (or found, on a retry);
 *   2 · every jobless registered Spot runner there — idle, or minted with its
 *       machine still starting — is withdrawn from GitHub, and its intent marked
 *       so supervision settles it as an idle runner.
 *
 * A DELETE GitHub refuses with 422 is a runner that took a job a moment ago: it
 * is left alone and does not hold the re-run back. Any other failure — the hold
 * or the runners unreadable, a DELETE that failed otherwise — answers `blocked`,
 * and the re-run stays pending: asking for it with a Spot runner still
 * registered is exactly what the pin exists to prevent. With the Spot setting
 * OFF every boot is on-demand already, so nothing is pinned or withdrawn; a
 * setting that cannot be read counts as ON here, the safe direction for the job.
 * NEVER THROWS.
 */
async function pinAndWithdraw(intent: RerunIntent, now: Date): Promise<'clear' | 'blocked'> {
  let spotOn: boolean;
  try {
    spotOn = (await ciSpotSettingReader.read()).enabled;
  } catch (err) {
    console.warn('[ciSpotRerun] the CI Spot setting could not be read — pinning anyway', {
      intentId: intent.id,
      detail: detailOf(err),
    });
    spotOn = true;
  }
  if (!spotOn) return 'clear';

  let candidates: Awaited<ReturnType<typeof intents.listWithdrawableRunnersForOwner>>;
  try {
    await withSystemContext((tx) =>
      pins.open(
        {
          sourceIntentId: intent.id,
          ...takenRepositoryOf(intent),
          runId: intent.takenRunId!,
          runAttempt: intent.takenRunAttempt!,
          jobName: intent.takenJobName!,
        },
        now,
        tx,
      ),
    );
    // Read in its OWN transaction, after the hold's has committed: a boot that
    // recorded its runner before this read is withdrawn by it, and one that
    // records later reads the hold first.
    candidates = await withSystemContext((tx) =>
      intents.listWithdrawableRunnersForOwner(
        intent.repoOwner,
        ON_DEMAND_AT_SPOT_INTERRUPTIONS,
        tx,
      ),
    );
  } catch (err) {
    console.error('[ciSpotRerun] could not pin the re-run to on-demand — left pending', {
      intentId: intent.id,
      detail: detailOf(err),
      ...jobLabel(intent),
    });
    return 'blocked';
  }

  let withdrawn = 0;
  let busy = 0;
  let failed = 0;
  for (const runner of candidates) {
    const target = fleetRunnerTargetFor(runner);
    let removed: 'removed' | 'gone';
    try {
      removed = await runnerJitConfigClient.removeRunner(runner.githubRunnerId!, target);
    } catch (err) {
      if (runnerCallReachedGithub(err)) {
        await runnerCallLedger.recordForTargetQuietly(target, 'delete', null);
      }
      if (err instanceof RunnerJitApiError && err.status === 422) {
        busy += 1;
        continue;
      }
      failed += 1;
      console.warn('[ciSpotRerun] could not withdraw a Spot runner', {
        intentId: runner.id,
        runnerId: runner.githubRunnerId,
        status: err instanceof RunnerJitApiError ? err.status : null,
      });
      continue;
    }
    await runnerCallLedger.recordForTargetQuietly(target, 'delete', null);
    // 'gone': GitHub no longer knows the runner — it can take nothing.
    if (removed !== 'removed') continue;
    try {
      await withSystemContext((tx) => intents.markRunnerWithdrawn(runner.id, now, tx));
      withdrawn += 1;
    } catch (err) {
      // The runner is gone from GitHub whatever this row says; supervision
      // retires its container when the runner never comes up.
      console.error('[ciSpotRerun] could not record a withdrawn runner', {
        intentId: runner.id,
        detail: detailOf(err),
      });
      withdrawn += 1;
    }
  }
  console.warn('[ciSpotRerun] pinned a second re-run to on-demand', {
    intentId: intent.id,
    withdrawn,
    busy,
    failed,
    ...jobLabel(intent),
  });
  return failed > 0 ? 'blocked' : 'clear';
}

async function recordOutcome(
  intentId: string,
  state: 'requested' | 'refused' | 'superseded' | 'expired',
): Promise<boolean> {
  try {
    return await withSystemContext((tx) => intents.recordRerunOutcome(intentId, state, tx));
  } catch (err) {
    console.error('[ciSpotRerun] could not record a re-run outcome', {
      intentId,
      state,
      detail: detailOf(err),
    });
    return false;
  }
}

/**
 * The repository of the job the runner TOOK (MOTIR-12266) — where its re-run is
 * asked for, its count carried and its on-demand pin keyed. A row written before
 * the taken repository was recorded reads as the intent's own repository, which
 * is what it was always read as.
 */
export function takenRepositoryOf(
  intent: Pick<RerunIntent, 'repoOwner' | 'repoName' | 'takenRepoOwner' | 'takenRepoName'>,
): { repoOwner: string; repoName: string } {
  if (intent.takenRepoOwner !== null && intent.takenRepoName !== null) {
    return { repoOwner: intent.takenRepoOwner, repoName: intent.takenRepoName };
  }
  return { repoOwner: intent.repoOwner, repoName: intent.repoName };
}

/** The job, named for a log line — ids and the name, never a body. */
function jobLabel(intent: RerunIntent) {
  const taken = takenRepositoryOf(intent);
  return {
    repo: `${taken.repoOwner}/${taken.repoName}`,
    runId: intent.takenRunId,
    runAttempt: intent.takenRunAttempt,
    jobId: intent.takenJobId,
    jobName: intent.takenJobName,
  };
}

/** An error's own message — never a response body, which no error here carries. */
function detailOf(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown';
}
