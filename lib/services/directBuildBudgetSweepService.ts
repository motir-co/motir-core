import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import {
  buildDirectlyExpiryService,
  type BudgetAction,
} from '@/lib/services/buildDirectlyExpiryService';
import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';

// THE BUDGET SWEEP of directly built apps (Story MOTIR-13447 · MOTIR-13556): the pass that
// makes sure an app's own credit budget goes away once its organisation holds a plan, however
// the plan arrived. The billing push lifts budgets when it runs; a push that was lost, or a
// lift the gateway refused then, is finished here on the next fire.
//
// It walks every live build record that holds a gateway key and asks the one home of the
// budget rule, `buildDirectlyExpiryService.reapplyBudgetForStanding`, about each. That call
// reads the builder's limits and, only where they carry no per-app budget, asks the gateway to
// lift the ceiling of the app's EXISTING key. A plan that cannot be read keeps the budget.
//
// ⚠️ NOTHING IS MARKED. A lifted key cannot be told from a finite one by reading records, and
// the gateway's lift changes nothing on a key already lifted, so the whole pass is safe to
// repeat and a run that dies part-way leaves nothing to repair: the next fire lists the same
// records again. The pass writes no column of any build record, and never mints, revokes,
// rebuilds or redeploys.
//
// ⚠️ NO FILTER BY EXPIRY OR BY WHO BUILT THE APP. A member's or a paying builder's record
// carries no expiry, and it is in the pass like any other.

/** One record of the pass. The workspace travels beside the id: every read needs it bound. */
export interface BudgetSweepRecord {
  recordId: string;
  workspaceId: string;
}

/** Every live build record that holds a gateway key, in every workspace. */
async function listDue(): Promise<BudgetSweepRecord[]> {
  const workspaceIds = await withSystemContext((tx) => workspaceRepository.listIds(tx));
  const due: BudgetSweepRecord[] = [];
  for (const workspaceId of workspaceIds) {
    const records = await withWorkspaceServiceContext(workspaceId, (tx) =>
      buildRecordRepository.listWithKeyRef(workspaceId, tx),
    );
    due.push(...records.map(({ id }) => ({ recordId: id, workspaceId })));
  }
  return due;
}

/**
 * Re-apply the budget rule to one record. Never throws: a failure is logged with the record
 * and the error's name, and answered, so one record never ends the run.
 */
async function tryLiftOne(due: BudgetSweepRecord): Promise<{ outcome: BudgetAction }> {
  try {
    const { action } = await buildDirectlyExpiryService.reapplyBudgetForStanding(due.recordId, {
      workspaceId: due.workspaceId,
    });
    return { outcome: action };
  } catch (err) {
    console.error('[directBuildBudgetSweep] a record failed; the next sweep walks it again', {
      recordId: due.recordId,
      detail: err instanceof Error ? err.name : 'unknown',
    });
    return { outcome: 'failed' };
  }
}

export interface BudgetSweepResult {
  selected: number;
  lifted: number;
  unchanged: number;
  failed: number;
}

/** One whole pass, for a caller that is not the job engine. */
async function sweep(): Promise<BudgetSweepResult> {
  const due = await listDue();
  const result: BudgetSweepResult = { selected: due.length, lifted: 0, unchanged: 0, failed: 0 };
  for (const record of due) {
    const { outcome } = await tryLiftOne(record);
    result[outcome] += 1;
  }
  return result;
}

export const directBuildBudgetSweepService = { listDue, tryLiftOne, sweep };
