import { defineJob } from '../defineJob';
import type { GithubBranchApprovalsRefreshData } from '../types';

// THE REQUIRED-APPROVAL READ (MOTIR-13012) — one run per `(repository, branch)` per
// occasion. The policy is all in `githubBranchApprovalService.refreshBranch`; this file
// is the trigger, the retry budget and the dedup key.
//
// `idempotency` on `<repoId>:<branch>:<occasion>`: thirty pull requests into `main` that
// each noticed the stored answer was stale enqueue ONE read. `retryPolicy: 'idempotent'`:
// a read overwrites the row with the same answer, and the service never throws for the
// host's behaviour (a non-answer keeps the number already known), so a retry is only for
// the engine's own failures.

export const githubBranchApprovalsRefresh = defineJob(
  {
    id: 'github-branch-approvals/refresh.requested',
    retryPolicy: 'idempotent',
    idempotency: 'event.data.idempotencyKey',
  },
  async (ctx, services) => {
    const data = ctx.event.data as GithubBranchApprovalsRefreshData;
    return ctx.step.run('refresh-branch-v1', () =>
      services.githubBranchApproval.refreshBranch({
        workspaceId: data.workspaceId,
        repoId: data.repoId,
        branch: data.branch,
      }),
    );
  },
);
