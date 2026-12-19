import { dbRead } from '@/lib/db';
import type {
  GithubBranchApprovalRule,
  GithubBranchApprovalState,
  Prisma,
} from '@/generated/prisma/client';

// BRANCH APPROVAL RULE repository — single Prisma operations on
// `github_branch_approval_rule` (MOTIR-13012). One row per `(repo_id, branch)`: the
// cached number of approvals GitHub requires into that branch. A leaf: no business
// logic, no call to another repository.

export interface BranchRef {
  repoId: string;
  branch: string;
}

export interface BranchApprovalRuleWrite extends BranchRef {
  workspaceId: string;
  state: GithubBranchApprovalState;
  requiredCount: number | null;
  /** When the host last ANSWERED. */
  readAt: Date;
  /** When Motir last TRIED. */
  attemptedAt: Date;
}

export const githubBranchApprovalRuleRepository = {
  /** The rows for these `(repo, branch)` pairs — one query for a whole card. A read
   *  inside a workspace context: the table is policy-gated on `app.workspace_id`. */
  async listForBranches(
    refs: readonly BranchRef[],
    tx?: Prisma.TransactionClient,
  ): Promise<GithubBranchApprovalRule[]> {
    if (refs.length === 0) return [];
    const client = tx ?? dbRead;
    return client.githubBranchApprovalRule.findMany({
      where: { OR: refs.map((ref) => ({ repoId: ref.repoId, branch: ref.branch })) },
    });
  },

  async findByRepoAndBranch(
    ref: BranchRef,
    tx: Prisma.TransactionClient,
  ): Promise<GithubBranchApprovalRule | null> {
    return tx.githubBranchApprovalRule.findUnique({
      where: { repoId_branch: { repoId: ref.repoId, branch: ref.branch } },
    });
  },

  /** Every cached branch of one repository — what a ruleset or protection change on the
   *  host re-asks about. */
  async listByRepo(
    repoId: string,
    tx: Prisma.TransactionClient,
  ): Promise<GithubBranchApprovalRule[]> {
    return tx.githubBranchApprovalRule.findMany({ where: { repoId } });
  },

  /** Record an ANSWER (conclusive, or a definite refusal). Write → `tx`. */
  async upsertRead(input: BranchApprovalRuleWrite, tx: Prisma.TransactionClient): Promise<void> {
    const data = {
      state: input.state,
      requiredCount: input.requiredCount,
      readAt: input.readAt,
      attemptedAt: input.attemptedAt,
    };
    await tx.githubBranchApprovalRule.upsert({
      where: { repoId_branch: { repoId: input.repoId, branch: input.branch } },
      create: {
        workspaceId: input.workspaceId,
        repoId: input.repoId,
        branch: input.branch,
        ...data,
      },
      update: data,
    });
  },

  /** Record a failed ATTEMPT without touching what is known: the number already held is
   *  kept, and the row is not asked again until it is stale again. `updateMany`, because
   *  a branch never answered has no row to move. Write → `tx`. */
  async touchAttempt(ref: BranchRef, at: Date, tx: Prisma.TransactionClient): Promise<number> {
    const result = await tx.githubBranchApprovalRule.updateMany({
      where: { repoId: ref.repoId, branch: ref.branch },
      data: { attemptedAt: at },
    });
    return result.count;
  },
};
