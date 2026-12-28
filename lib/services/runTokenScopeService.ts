import type { Prisma } from '@/generated/prisma/client';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { dispatchRunRepository } from '@/lib/repositories/dispatchRunRepository';
import { dispatchRunCardRepository } from '@/lib/repositories/dispatchRunCardRepository';
import { DispatchRunTokenOutOfScopeError } from '@/lib/dispatchRuns/errors';
import type { ServiceContext } from '@/lib/workItems/serviceContext';

// WHICH CARDS a hosted run's own credential may touch (MOTIR-6557,
// `docs/decisions/hosted-run-runs-the-cli-as-the-app.md` §4).
//
// The container runs the CLI's own `motir run` / `motir continue`, which claims,
// prompts, transitions, integrates and links pull requests across EVERY card the
// run covers — for a parent run, all of its children. So a run token reaches the
// run's LEGS (`dispatch_run_card`) and the SCOPE it was opened for
// (`DispatchRun.scopeWorkItemId`, the container a parent run closes out) — and
// no other card, whatever its grant says.
//
// `ctx.tokenDispatchRunId` is set only when a RUN token reached a route that
// opted in (`withV1Route`'s `acceptsRunToken`, the table in
// `lib/hostedRuns/runTokenRoutes.ts`). Every other caller passes straight
// through, so the services that call this behave exactly as before for a person
// or an ordinary PAT.
//
// ⚠️ ONE READ REACHES FURTHER, AND ONLY FOR A REPAIR (MOTIR-13643). A `fix` run is
// opened with one leg, the card under repair, but a story's contracts are written on
// the cards under it, so its token may READ those cards' detail
// (`assertReadsWorkItem`). Every write, and every other read, stays on
// `assertReachesWorkItems` — a repair can never change a card under the one it repairs.
//
// ⚠️ A refusal is the same 403 whether the card exists or not, and whether the
// run exists or not — a run token cannot probe the project through it.

/** The card being read, as the caller's own read of its row has it. */
export interface ReadableWorkItem {
  id: string;
  parentId: string | null;
  archivedAt: Date | null;
}

/** The token's run with the cards it reaches: its legs and its scope. */
async function reachOf(
  runId: string,
  tx: Prisma.TransactionClient,
): Promise<{ command: string | null; cards: Set<string> }> {
  const cards = new Set<string>();
  const run = await dispatchRunRepository.findById(runId, tx);
  if (!run) return { command: null, cards };
  if (run.scopeWorkItemId) cards.add(run.scopeWorkItemId);
  const legs = await dispatchRunCardRepository.listByRun(runId, tx);
  for (const leg of legs) if (leg.workItemId) cards.add(leg.workItemId);
  return { command: run.command, cards };
}

export const runTokenScopeService = {
  /**
   * Refuse (`DISPATCH_RUN_TOKEN_OUT_OF_SCOPE`, 403) unless every one of
   * `workItemIds` is a leg of the token's run or the run's scope. A no-op for a
   * caller that is not a run token.
   */
  async assertReachesWorkItems(workItemIds: readonly string[], ctx: ServiceContext): Promise<void> {
    if (ctx.tokenDispatchRunId === undefined) return;
    await withWorkspaceContext({ userId: ctx.userId, workspaceId: ctx.workspaceId }, (tx) =>
      runTokenScopeService.assertReachesWorkItemsIn(workItemIds, ctx, tx),
    );
  },

  /**
   * {@link assertReachesWorkItems} inside a transaction the caller already holds
   * — for a read that resolves its card within one (the design verdicts).
   */
  async assertReachesWorkItemsIn(
    workItemIds: readonly string[],
    ctx: ServiceContext,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const runId = ctx.tokenDispatchRunId;
    if (runId === undefined) return;
    const { cards } = await reachOf(runId, tx);
    for (const id of workItemIds) {
      if (!cards.has(id)) throw new DispatchRunTokenOutOfScopeError();
    }
  },

  /**
   * {@link assertReachesWorkItems} for READING one card's detail: a run token also reads
   * the live direct children of a card its run REPAIRS — exactly the children that card's
   * own detail lists. ⚠️ Never call it on a path that writes. A no-op for a caller that is
   * not a run token.
   */
  async assertReadsWorkItem(item: ReadableWorkItem, ctx: ServiceContext): Promise<void> {
    const runId = ctx.tokenDispatchRunId;
    if (runId === undefined) return;
    const { command, cards } = await withWorkspaceContext(
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      (tx) => reachOf(runId, tx),
    );
    if (cards.has(item.id)) return;
    const underRepairedCard =
      command === 'fix' &&
      item.archivedAt === null &&
      item.parentId !== null &&
      cards.has(item.parentId);
    if (!underRepairedCard) throw new DispatchRunTokenOutOfScopeError();
  },
};
