import type {
  BuildRecord,
  DirectChange,
  DirectRunCredit,
  DirectRunCreditOutcome,
  GenerationJob,
  Prisma,
} from '@/generated/prisma/client';
import { creditsFromAppQuota } from '@/lib/appSurface/appCredits';
import type { RecordRunCreditResultDTO, RecordRunCreditState } from '@/lib/dto/directRunCredit';
import { readGatewayAppKeyRunDebit } from '@/lib/gateway/appKeyClient';
import { GatewayAppKeyError } from '@/lib/gateway/errors';
import { limitsFor } from '@/lib/hosting/buildDirectlyLimits';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { directChangeRepository } from '@/lib/repositories/directChangeRepository';
import {
  directRunCreditRepository,
  type DirectRunCreditInsert,
} from '@/lib/repositories/directRunCreditRepository';
import { generationJobRepository } from '@/lib/repositories/generationJobRepository';
import { directChangeService } from '@/lib/services/directChangeService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// WHAT ONE BUILD-DIRECTLY RUN COST (Story MOTIR-8367 · MOTIR-13656): the one place a run's
// credits figure is written. A run is one generation job of a directly built app, its first
// build or one change, and it holds one row.
//
// ⚠️ TRUSTED VALUES, NOT CALLER VALUES. A caller names the job. The build, the kind of run,
// the use case, the builder's standing, the key reference, the stretch of time and the
// outcome are all read from the run's own records, so no caller can hand in a figure.
//
// ⚠️ THE GATEWAY IS READ BEFORE THE WRITING TRANSACTION OPENS. No row lock is held across an
// outbound call.
//
// ⚠️ EVERY WRITE IS GUARDED. A live figure only rises and a final one never moves, so two
// readings that race leave one row at the higher figure, and a repeat moves nothing.
//
// The figure is the gateway's debit and nothing else: no token count, no price. A debit that
// could not be read is an answer, never a zero and never a throw, because this runs beside a
// job's settle. Only the gateway's numeric key id is held here, never a key value.

type Tx = Prisma.TransactionClient;

export interface RecordRunCreditInput {
  workspaceId: string;
  /** The run's generation job. */
  generationJobId: string;
}

/** A run as its own records describe it. */
interface ResolvedRun {
  job: GenerationJob;
  build: BuildRecord;
  /** The change record that names the job; null for a first build. */
  change: DirectChange | null;
  /** The run's row, when a reading has already written one. */
  row: DirectRunCredit | null;
}

/**
 * The build a job belongs to: the record that names the job, else the one of the job's own
 * repository, else the project's. A first build whose container never booted has no record
 * naming it, because the launch writes the job's id only once the start has answered.
 */
async function buildOf(
  job: GenerationJob,
  change: DirectChange | null,
  tx: Tx,
): Promise<BuildRecord | null> {
  const repositoryId = change?.projectRepositoryId ?? job.projectRepositoryId;
  return (
    (await buildRecordRepository.findByGenerationJobId(job.id, tx)) ??
    (await buildRecordRepository.findByRepositoryId(repositoryId, tx)) ??
    (await buildRecordRepository.findByProjectId(change?.projectId ?? job.projectId, tx))
  );
}

/** {@link buildOf} for a caller that holds only the job. */
export async function buildOfJob(job: GenerationJob, tx: Tx): Promise<BuildRecord | null> {
  return buildOf(job, await directChangeRepository.findByGenerationJobId(job.id, tx), tx);
}

async function resolveRun(input: RecordRunCreditInput): Promise<ResolvedRun | null> {
  return withWorkspaceServiceContext(input.workspaceId, async (tx) => {
    const job = await generationJobRepository.findById(input.generationJobId, tx);
    if (!job) return null;
    const change = await directChangeRepository.findByGenerationJobId(job.id, tx);
    const build = await buildOf(job, change, tx);
    if (!build) return null;
    const row = await directRunCreditRepository.findByGenerationJobId(job.id, tx);
    return { job, build, change, row };
  });
}

/** What a log line may say of a failure: its code or its name, never its message. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : 'unknown';
}

/** How the run ended, by its job's own status; null while it is queued, running or paused. */
function outcomeOf(job: GenerationJob): DirectRunCreditOutcome | null {
  return job.status === 'queued' || job.status === 'running' || job.status === 'paused'
    ? null
    : job.status;
}

/** The key the run spends from: the one its row was opened with, else the build's. */
const keyRefOf = ({ row, build }: ResolvedRun): number | null =>
  row ? row.gatewayKeyRef : build.gatewayKeyRef;

/**
 * What the run has spent, in whole credits, or null when the gateway did not say. A run with
 * no key, one whose job never started and one that ended the moment it started spent nothing,
 * so none of them asks the gateway.
 */
async function readCredits(run: ResolvedRun): Promise<number | null> {
  const { job } = run;
  const keyRef = keyRefOf(run);
  const { startedAt: from, endedAt: to } = job;
  if (keyRef === null || from === null) return 0;
  if (to !== null && to.getTime() <= from.getTime()) return 0;
  try {
    const { debitedQuota } = await readGatewayAppKeyRunDebit(keyRef, { from, to });
    return creditsFromAppQuota(debitedQuota);
  } catch (err) {
    if (!(err instanceof GatewayAppKeyError)) throw err;
    console.warn('[directRunCredit] the gateway debit of a run was not read', {
      workspaceId: job.workspaceId,
      runCreditId: run.row?.id ?? null,
      generationJobId: job.id,
      error: codeOf(err),
    });
    return null;
  }
}

/** The row a run opens with. The standing is read once, here, and never rewritten. */
async function insertFor(run: ResolvedRun): Promise<DirectRunCreditInsert> {
  const { job, build, change } = run;
  const { workspaceId } = job;
  const { standing } = await limitsFor({ userId: build.userId, workspaceId });
  return {
    workspaceId,
    buildRecordId: build.id,
    runKind: change ? 'change' : job.mode,
    generationJobId: job.id,
    // A record whose launch derived no use case has none of its own; its job always does.
    hostingUseCase: build.hostingUseCase ?? job.hostingUseCase,
    segment: standing,
    gatewayKeyRef: build.gatewayKeyRef,
  };
}

/** Write one reading in one transaction and answer the row as it then stands. */
async function writeReading(run: ResolvedRun, credits: number): Promise<RecordRunCreditResultDTO> {
  const { job, change } = run;
  const outcome = outcomeOf(job);
  const insert = run.row ? null : await insertFor(run);
  return withWorkspaceServiceContext(job.workspaceId, async (tx) => {
    let moved = insert ? await directRunCreditRepository.createIfAbsent(insert, tx) : 0;
    const opened = await directRunCreditRepository.findByGenerationJobId(job.id, tx);
    if (!opened) throw new Error('the run credit row is not readable in its own workspace');
    moved += await directRunCreditRepository.raiseIfHigher(opened.id, credits, tx);
    const settled = outcome
      ? await directRunCreditRepository.markFinalIfLive(opened.id, outcome, tx)
      : 0;
    const row = (await directRunCreditRepository.findById(opened.id, tx)) ?? opened;
    // Only a fixed figure reaches the Change history, whose own write is once and for good.
    if (settled === 1 && change) {
      await directChangeService.recordChangeCredits(
        change.id,
        row.creditsSpent,
        { workspaceId: job.workspaceId },
        tx,
      );
    }
    const changed = moved + settled > 0;
    return {
      credits: row.creditsSpent,
      final: row.isFinal,
      changed,
      state: changed ? 'recorded' : 'unchanged',
    };
  });
}

export const directRunCreditService = {
  /**
   * Take one reading of a run and record it. Called while the run's job is live it records
   * or raises the figure; called once the job has ended it also writes the outcome and fixes
   * the figure, and for a change writes that figure on the change record. A run already fixed
   * is answered as it stands with no gateway read. A gateway that does not answer leaves
   * every stored figure as it was, for a later reading to finish.
   */
  async recordRunCredit(input: RecordRunCreditInput): Promise<RecordRunCreditResultDTO> {
    const run = await resolveRun(input);
    if (!run) {
      return { credits: 0, final: false, changed: false, state: 'not_a_directly_built_run' };
    }
    const stored = {
      credits: run.row?.creditsSpent ?? 0,
      final: run.row?.isFinal ?? false,
      changed: false,
    };
    if (stored.final) return { ...stored, state: 'unchanged' };
    const credits = await readCredits(run);
    if (credits === null) return { ...stored, state: 'gateway_unavailable' };
    return writeReading(run, credits);
  },

  /**
   * {@link directRunCreditService.recordRunCredit} for a caller whose own work has already
   * committed: a job's start, its settle and the sweep. Never throws. A failure is logged by
   * ids and a code and answered, and the sweep reads the run again.
   */
  async tryRecordRunCredit(input: RecordRunCreditInput): Promise<RecordRunCreditState | 'failed'> {
    try {
      return (await directRunCreditService.recordRunCredit(input)).state;
    } catch (err) {
      console.error(
        '[directRunCredit] a run could not be recorded; the next sweep reads it again',
        {
          workspaceId: input.workspaceId,
          generationJobId: input.generationJobId,
          error: codeOf(err),
        },
      );
      return 'failed';
    }
  },
};
