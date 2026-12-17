import { workItemRepository } from '@/lib/repositories/workItemRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { repairDoubleWrappedContextRefs } from '@/lib/workItems/sections/contextRef';
import { bindWorkspaceContext, withSystemContext } from '@/lib/workspaces/context';

// MOTIR-12921 — repair the Context refs bullets the renderer wrapped a second time.
//
// The renderer only runs on write, so a body stored with `` `[`name`](https://…)` `` stays that way
// after the renderer is fixed. This sweep rewrites exactly those bullets to what the fixed renderer
// writes (`repairDoubleWrappedContextRefs` holds the rule) and nothing else in a description.
// IDEMPOTENT: a repaired body no longer matches, so a second run writes 0.

export interface ContextRefRepairOptions {
  dryRun: boolean;
  workspaceId?: string;
  signal?: AbortSignal;
}

export interface ContextRefRepairReport {
  dryRun: boolean;
  /** Candidate bodies read (they look like one; most are not). */
  examined: number;
  /** Bodies rewritten, or that a real run would rewrite. */
  repaired: number;
  repairedIdentifiers: string[];
  failed: Array<{ identifier: string; error: string }>;
  interrupted: boolean;
}

export const contextRefRepairService = {
  async repair(opts: ContextRefRepairOptions): Promise<ContextRefRepairReport> {
    const report: ContextRefRepairReport = {
      dryRun: opts.dryRun,
      examined: 0,
      repaired: 0,
      repairedIdentifiers: [],
      failed: [],
      interrupted: false,
    };
    const workspaceIds = await withSystemContext((tx) =>
      workspaceRepository.listIds(tx, opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
    );
    for (const workspaceId of workspaceIds) {
      const candidates = await withSystemContext(async (tx) => {
        await bindWorkspaceContext(tx, workspaceId);
        return workItemRepository.listBodiesWithWrappedRefOpening(workspaceId, tx);
      });
      for (const candidate of candidates) {
        if (opts.signal?.aborted) {
          report.interrupted = true;
          return report;
        }
        report.examined += 1;
        const fixed = repairDoubleWrappedContextRefs(candidate.descriptionMd);
        if (fixed === candidate.descriptionMd) continue;
        try {
          if (!opts.dryRun) {
            await withSystemContext(async (tx) => {
              await bindWorkspaceContext(tx, workspaceId);
              await workItemRepository.update(candidate.id, { descriptionMd: fixed }, tx);
            });
          }
          report.repaired += 1;
          report.repairedIdentifiers.push(candidate.identifier);
        } catch (err) {
          report.failed.push({
            identifier: candidate.identifier,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    return report;
  },
};
