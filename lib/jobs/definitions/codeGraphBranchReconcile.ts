import { defineJob } from '../defineJob';

// THE CODE-GRAPH BRANCH RECONCILE (MOTIR-13543 · bug MOTIR-13537) — the clock that
// re-sends a pull-request state or a branch deletion the code graph never applied.
//
// The webhook forward tells motir-codegraph a pull request merged or closed, or a
// branch was deleted, ONCE. A report that is lost leaves the branch live for its
// whole 30-day window. Every pass of this job asks the code graph, through motir-ai,
// which branches it holds with no pull-request report, asks GitHub what is true of
// each now, and enqueues the existing `system.code-graph-forward`
// (`lib/services/codeGraphBranchReconcileService.ts`). It also reports every open draft
// pull request again, so one the code graph stored as ready is put right without a new
// event from GitHub (MOTIR-13832).
//
// SYSTEM-scoped: it spans every organisation's connected repositories, so the
// service reads under `withSystemContext` and the ledger row is untenanted.
//
// `retryPolicy: 'idempotent'`: the pass keeps no state and writes no row of its own,
// and a forward sent twice is answered `stale` by the code graph's newest-wins rule,
// so a re-run converges. One repository's outage is recorded on that repository and
// the pass moves on; what throws out of the step is what is wrong for every
// repository at once (an unauthorised or misconfigured motir-ai client), and that is
// worth the policy's retry budget and then a visibly failed run.
//
// `catchUp: 'latest'`: a missed pass costs only the delay until the next one, and
// one pass re-reads every list from its first page, so the slots between are not
// replayed.

/**
 * Every six hours, at minute 45. More often than daily because each hour a lost
 * report stays unretired costs derive turns; no more often because after the first
 * pass the lists hold only lost reports and live branches with no pull request, at
 * one or two GitHub reads each, plus one read per repository of its open pull
 * requests. Minute 45 keeps it off the hour and the half hour, where the nightly
 * sweeps sit.
 */
export const CODE_GRAPH_BRANCH_RECONCILE_CRON = '45 */6 * * *';

export const codeGraphBranchReconcile = defineJob(
  {
    id: 'system.code-graph-branch-reconcile',
    cron: CODE_GRAPH_BRANCH_RECONCILE_CRON,
    catchUp: 'latest',
    retryPolicy: 'idempotent',
  },
  async (ctx, services) => {
    // The pass report IS the return value, kept on the run's `job_run` ledger row:
    // which repositories were reconciled, which could not be, and what was forwarded.
    return ctx.step.run('reconcile-branches-v2', () =>
      services.codeGraphBranchReconcile.reconcile(),
    );
  },
);
