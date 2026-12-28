import type { RecordRunCreditState } from '@/lib/dto/directRunCredit';
import { generationJobRepository } from '@/lib/repositories/generationJobRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { directRunCreditService } from '@/lib/services/directRunCreditService';
import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';

// THE RUN-CREDIT SWEEP of directly built apps (Story MOTIR-8367 · MOTIR-13657): what keeps a
// live run's figure moving with no page open, and what finishes a run whose reading at its
// settle failed, whose worker died before taking it, or which has no row at all because no
// reading of it ever answered.
//
// ⚠️ IT WALKS GENERATION JOBS, NOT RUN ROWS: a run with no row yet can only be found by its
// job. Nothing is marked. A fixed run drops out of the list by itself, and reading any other
// one again is safe because the recording service moves a row only when the figure does.

/** One run of the pass. The workspace travels beside the id: every read needs it bound. */
export interface RunCreditSweepRun {
  generationJobId: string;
  workspaceId: string;
}

/** `unread`: the gateway did not answer, so the run stands as it was until the next fire. */
export type RunCreditSweepOutcome = 'recorded' | 'unchanged' | 'unread' | 'failed';

const OUTCOME: Record<RecordRunCreditState | 'failed', RunCreditSweepOutcome> = {
  recorded: 'recorded',
  unchanged: 'unchanged',
  gateway_unavailable: 'unread',
  // The build went away between the listing and the reading: there is no run to move.
  not_a_directly_built_run: 'unchanged',
  failed: 'failed',
};

/** One workspace's open runs. A workspace that cannot be read is logged and skipped. */
async function listWorkspace(workspaceId: string): Promise<RunCreditSweepRun[]> {
  try {
    const ids = await withWorkspaceServiceContext(workspaceId, (tx) =>
      generationJobRepository.listIdsWithoutFinalRunCredit(workspaceId, tx),
    );
    return ids.map((generationJobId) => ({ generationJobId, workspaceId }));
  } catch (err) {
    console.error('[directRunCreditSweep] a workspace could not be listed', {
      workspaceId,
      error: err instanceof Error ? err.name : 'unknown',
    });
    return [];
  }
}

/** Every run whose credits are not fixed yet, in every workspace. */
async function listDue(): Promise<RunCreditSweepRun[]> {
  const workspaceIds = await withSystemContext((tx) => workspaceRepository.listIds(tx));
  const due: RunCreditSweepRun[] = [];
  for (const workspaceId of workspaceIds) due.push(...(await listWorkspace(workspaceId)));
  return due;
}

/** Take one reading of one run. Never throws, so one run never ends the pass. */
async function recordOne(run: RunCreditSweepRun): Promise<{ outcome: RunCreditSweepOutcome }> {
  return { outcome: OUTCOME[await directRunCreditService.tryRecordRunCredit(run)] };
}

export const directRunCreditSweepService = { listDue, recordOne };
