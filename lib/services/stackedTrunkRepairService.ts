import { stackedMergesCarriedBy, type StackedPullRequest } from '@/lib/workItems/trunkReach';
import { githubPullRequestRepository } from '@/lib/repositories/githubPullRequestRepository';
import { githubRepoRepository } from '@/lib/repositories/githubRepoRepository';
import { bindWorkspaceContext, withSystemContext } from '@/lib/workspaces/context';
import { resyncMergedPullRequest } from './changeRequestStatusSync';

// REPAIR OF THE STACKED MERGES ALREADY LEFT BEHIND (MOTIR-13056) — the service behind
// `pnpm db:backfill:stacked-trunk`.
//
// `stackedTrunkService.settleCarriedBy` stamps new merges as they happen. Every pull request
// merged into another's branch BEFORE it shipped is still unstamped, its Development row still
// says "Not on trunk" and its card is still held. This sweeps each repository once: for every
// merged pull request onto the default branch it walks the stack under it, in `settled` mode —
// only a pull request whose recorded merge time PRECEDES the one that carried it counts, so a
// merge into a branch after that branch had merged stays stranded, and a row with no recorded
// merge time is counted as undecided and left alone rather than guessed — then stamps the
// result and decides the cards again through the merge delivery's own path.
//
// Idempotent: a stamped row is not a candidate again, so a second run writes nothing.

export interface StackedTrunkRepairOptions {
  dryRun: boolean;
  /** Narrow to one workspace. */
  workspaceId?: string;
  /** Narrow to one repository, `owner/name`, case-insensitive. */
  repoRef?: string;
}

export interface StackedTrunkRepoReport {
  repoRef: string;
  /** Pull requests stamped (or, on a dry run, that would be). */
  carried: number[];
  /** Merged side-branch pull requests the walk did not carry — stranded, or lacking the merge
   *  time that would decide them. Reported, never written. */
  leftStranded: number;
}

export interface StackedTrunkRepairReport {
  dryRun: boolean;
  repos: StackedTrunkRepoReport[];
  /** Cards decided again, per pull request, as the merge delivery's outcome. */
  redecided: Array<{ repoRef: string; number: number; outcome: string }>;
}

export const stackedTrunkRepairService = {
  async repair(opts: StackedTrunkRepairOptions): Promise<StackedTrunkRepairReport> {
    const wanted = opts.repoRef?.toLowerCase();
    const repos = (
      await withSystemContext((tx) =>
        githubRepoRepository.listWithInstallation(
          tx,
          opts.workspaceId ? { workspaceId: opts.workspaceId } : {},
        ),
      )
    ).filter(
      (r) =>
        r.provider === 'github' && (!wanted || `${r.owner}/${r.name}`.toLowerCase() === wanted),
    );

    const report: StackedTrunkRepairReport = { dryRun: opts.dryRun, repos: [], redecided: [] };
    for (const repo of repos) {
      const repoRef = `${repo.owner}/${repo.name}`;
      const stampedIds: Array<{ id: string; number: number }> = [];
      const outcome = await withSystemContext(async (tx) => {
        await bindWorkspaceContext(tx, repo.workspaceId);
        const candidates: Array<StackedPullRequest & { id: string }> = (
          await githubPullRequestRepository.listMergedStackCandidates(repo.id, tx)
        ).map((c) => ({ ...c }));
        const sideBranch = candidates.filter((c) => c.baseRef !== repo.defaultBranch);
        if (sideBranch.every((c) => c.trunkViaPullRequest !== null))
          return { carried: [] as number[], leftStranded: 0 };

        const carried: number[] = [];
        for (const outer of candidates.filter((c) => c.baseRef === repo.defaultBranch)) {
          for (const pr of stackedMergesCarriedBy(outer, candidates, { mode: 'settled' })) {
            const row = candidates.find((c) => c.number === pr.number)!;
            // Marked in memory so a deeper outer does not claim it twice.
            row.trunkViaPullRequest = outer.number;
            carried.push(row.number);
            stampedIds.push({ id: row.id, number: row.number });
            if (!opts.dryRun)
              await githubPullRequestRepository.setTrunkViaPullRequest([row.id], outer.number, tx);
          }
        }
        return {
          carried,
          leftStranded: sideBranch.filter((c) => c.trunkViaPullRequest === null).length,
        };
      });
      report.repos.push({ repoRef, carried: outcome.carried, leftStranded: outcome.leftStranded });

      if (opts.dryRun) continue;
      for (const { id, number } of stampedIds) {
        const result = await resyncMergedPullRequest(id).catch((err: unknown) => ({
          outcome: `failed: ${err instanceof Error ? err.message : err}`,
        }));
        report.redecided.push({ repoRef, number, outcome: result?.outcome ?? 'skipped' });
      }
    }
    return report;
  },
};
