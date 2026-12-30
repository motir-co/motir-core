import type { GithubRepo, Prisma } from '@/generated/prisma/client';
import { motirOwnedOrgLogins, ownedOrgTargetFor } from '@/lib/ciMetering/ownedOrgs';
import { isMotirHostedOwner } from '@/lib/git/hostOwnership';
import { repoDeletionClient } from '@/lib/github/repoDeletion';
import { githubRepoRepository } from '@/lib/repositories/githubRepoRepository';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { deleteHostedRepository } from '@/lib/services/organizationGitOffboardingService';
import { hostInstallationIdOf } from '@/lib/services/projectRepoTakeoverService';
import { withSystemContext } from '@/lib/workspaces/context';
import { WorkspaceHostingBusyError, WorkspaceHostingTeardownError } from '@/lib/workspaces/errors';

// THE GITHUB REPOSITORIES MOTIR HOSTS FOR ONE WORKSPACE, DELETED BEFORE THE
// WORKSPACE IS (bug MOTIR-13741). `github_repo` cascades on `workspace_id`, so a
// workspace deleted first leaves its repositories in Motir's organisation, the
// customer's code in them, with nothing left that names them.
//
// It is the hosted half of the organization Git offboarding for a single workspace,
// under the same rules: `isMotirHostedOwner` asserted per repository right before the
// call, a 404 counts as done, and each row goes only after its own remote delete, so
// a retry finishes what a failure left. Two rules are this delete's own, because here
// the organization lives on:
//
//   * A repository ANOTHER WORKSPACE'S PROJECT still uses is kept, and its row is
//     handed to that workspace. Left where it is, the row would cascade away and
//     take the only record of the repository, and that project's link, with it.
//   * A repository a takeover TRANSFERRED is its owner's, even while the mirror has
//     not caught up with the new owner.
//
// A connected repository is never touched here, on the host or in the database.

/** The workspace's rows whose repository is still Motir's to delete. */
async function listHosted(
  workspaceId: string,
  owners: readonly string[],
  tx: Prisma.TransactionClient,
): Promise<GithubRepo[]> {
  const rows = await githubRepoRepository.listGithubRowsByWorkspace(workspaceId, tx);
  const hosted = rows.filter((row) => isMotirHostedOwner(row.owner, owners));
  if (hosted.length === 0) return [];
  const transferred = new Set(
    await projectRepoRepository.listTransferredMirrorIds(workspaceId, tx),
  );
  return hosted.filter((row) => !transferred.has(row.id));
}

/** Pass the row to another workspace whose project uses the repository. Returns
 *  whether there was one. */
async function handToOtherUser(repo: GithubRepo): Promise<boolean> {
  return withSystemContext(async (tx) => {
    const heir = await projectRepoRepository.findOtherWorkspaceUsing(
      repo.repoId,
      repo.workspaceId,
      tx,
    );
    if (heir === null) return false;
    // Its index run and queued job stay behind and go with the workspace, so the
    // index it still owes is recorded first, as the connection handover does.
    await githubRepoRepository.keepIndexOwed([repo.id], repo.workspaceId, new Date(), tx);
    await githubRepoRepository.handToWorkspace([repo.id], repo.organizationId, heir, tx);
    return true;
  });
}

async function deleteOne(repo: GithubRepo): Promise<void> {
  await deleteHostedRepository(repo, await hostInstallationIdOf(repo.installationId), {
    deleteRepo: (input) => repoDeletionClient.deleteRepo(input),
    ownedOrgTarget: ownedOrgTargetFor,
  });
  await withSystemContext((tx) => githubRepoRepository.deleteById(repo.id, tx));
}

export const workspaceHostedRepositoryService = {
  /**
   * Delete every repository Motir hosts for the workspace. The caller has authorised
   * the delete and removed the workspace's hosting. Idempotent, and no GitHub call
   * for a workspace with none. Returns the owners it judged by, for
   * {@link assertNoneLeft}.
   *
   * @throws WorkspaceHostingTeardownError when a repository could not be deleted;
   *   its row, and every later one, is kept.
   */
  async deleteForWorkspace(workspaceId: string): Promise<readonly string[]> {
    const owners = await motirOwnedOrgLogins();
    const repos = await withSystemContext((tx) => listHosted(workspaceId, owners, tx));
    for (const repo of repos) {
      try {
        if (!(await handToOtherUser(repo))) await deleteOne(repo);
      } catch (err) {
        console.error('[workspaceHostedRepository] a delete failed; the workspace is kept', {
          workspaceId,
          repoRowId: repo.id,
          err,
        });
        throw new WorkspaceHostingTeardownError(
          workspaceId,
          'repositories',
          err instanceof Error ? err.message : 'unknown',
        );
      }
    }
    return owners;
  },

  /**
   * How many repositories {@link deleteForWorkspace} would delete for each of these
   * workspaces, for the remove dialog to say before anybody presses it (MOTIR-13767).
   * It judges by the same rules, so the number is the one that goes. A workspace with
   * none has no entry. The caller has authorised reading every one of them.
   */
  async countDeletable(workspaceIds: readonly string[]): Promise<Map<string, number>> {
    const owners = await motirOwnedOrgLogins();
    if (owners.length === 0 || workspaceIds.length === 0) return new Map();
    return withSystemContext(async (tx) => {
      const hosted: GithubRepo[] = [];
      for (const id of workspaceIds) hosted.push(...(await listHosted(id, owners, tx)));
      if (hosted.length === 0) return new Map();
      const uses = await projectRepoRepository.listWorkspacesUsing(
        hosted.map((repo) => repo.repoId),
        tx,
      );
      // By the host's own id: two mirrors of one repository are one deletion.
      const deletable = new Map<string, Set<string>>();
      for (const { repoId, workspaceId } of hosted) {
        const kept = uses.some((use) => use.repoId === repoId && use.workspaceId !== workspaceId);
        if (kept) continue;
        deletable.set(workspaceId, (deletable.get(workspaceId) ?? new Set()).add(repoId));
      }
      return new Map([...deletable].map(([id, repoIds]) => [id, repoIds.size]));
    });
  },

  /** The last look, inside the transaction that deletes the workspace: a repository
   *  created after {@link deleteForWorkspace} read keeps the workspace. */
  async assertNoneLeft(
    workspaceId: string,
    owners: readonly string[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    if ((await listHosted(workspaceId, owners, tx)).length > 0) {
      throw new WorkspaceHostingBusyError(workspaceId, 'restarted');
    }
  },
};
