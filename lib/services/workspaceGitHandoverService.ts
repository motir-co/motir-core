import type { GithubInstallation, Prisma } from '@/generated/prisma/client';
import { githubInstallationOrgLinkRepository } from '@/lib/repositories/githubInstallationOrgLinkRepository';
import { githubInstallationRepository } from '@/lib/repositories/githubInstallationRepository';
import { githubRepoRepository } from '@/lib/repositories/githubRepoRepository';
import { organizationRepository } from '@/lib/repositories/organizationRepository';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { withSystemReach } from '@/lib/workspaces/context';

// THE GIT CONNECTIONS OUTLIVE THE WORKSPACE THEY WERE MADE FROM (Bugs MOTIR-13760 and
// MOTIR-13764).
//
// A Git account and its repositories are connected once, to the ORGANISATION. Their rows
// also record the workspace they were connected from, and those foreign keys cascade, so
// deleting that workspace used to disconnect every other workspace of the organisation and
// take the pull request records with it. This service moves the rows to a workspace that
// remains, inside the delete's own transaction: the two either both happen or neither does.
//
// WHERE EACH ROW GOES
//   · the connection and the organisation's link to it → the organisation's oldest
//     remaining workspace;
//   · a repository → the workspace whose project used it first, because a delivery on the
//     repository is attributed to the workspace its row names; unused → the oldest remaining
//     workspace;
//   · a repository Motir hosts that no other workspace uses → nowhere. The shared
//     installation is no organisation's connection, so it leaves with its workspace.
//
// A handed-over repository's INDEX does not move: its run and its queued job belong to the
// leaving workspace and cascade with it. The handover records that the index is still owed,
// and the catch-up sweep sends it again from the new workspace. The leaving workspace may
// also have been indexing a repository whose row names ANOTHER workspace (the migrate wizard
// indexes every repository of the organisation). That row stays where it is, and the same
// record is made for it (MOTIR-13772).
//
// THE LAST WORKSPACE has no sibling to hand to, and every row must name a workspace, so the
// organisation's rows go with it. Nothing is left that could use them, and connecting again
// recreates them. An account ANOTHER organisation also uses is handed to that organisation
// instead: its connection was never the leaving workspace's to end.
//
// GITLAB FOLLOWS THE SAME RULE. Its connection carries its tokens in its own row, so moving the
// row moves them. When the last workspace takes a GitLab connection with it, Motir's webhooks
// are still on the projects: `handOverInTx` returns them, to be taken off after the commit.

/** GitLab projects that left with the organisation's last workspace, and the stored token that
 *  can still take Motir's webhook off them once the connection's row is gone. */
export interface ReleasedGitlabProjects {
  installationId: string;
  accessTokenEncrypted: string | null;
  projectIds: string[];
}

interface Leaving {
  workspaceId: string;
  organizationId: string;
}

/** Hold everything the handover decides from: the connections first and then the
 *  organisation, which is the order connecting a GitHub account takes them in, then the
 *  workspace, so nothing more can be connected from it. Two workspaces of one organisation
 *  deleted together take turns here, so neither hands its rows to the other. */
async function lockTenancy(leaving: Leaving, tx: Prisma.TransactionClient): Promise<void> {
  const reachable = await githubInstallationRepository.listForWorkspaceHandover(
    leaving.workspaceId,
    leaving.organizationId,
    tx,
  );
  for (const { installationId } of reachable) {
    await githubInstallationRepository.lockByInstallationId(installationId, tx);
  }
  await organizationRepository.lockByIdForUpdate(leaving.organizationId, tx);
  await workspaceRepository.lockByIdForUpdate(leaving.workspaceId, tx);
}

/** The organisation other than the leaving one that keeps this connection, and the workspace
 *  that holds it there: the one the row already names, else the longest-linked. */
async function findOtherHolder(
  installation: GithubInstallation,
  organizationId: string,
  tx: Prisma.TransactionClient,
): Promise<Leaving | null> {
  const links = await githubInstallationOrgLinkRepository.listByInstallationId(installation.id, tx);
  const others = links.filter((link) => link.organizationId !== organizationId);
  const named = installation.organizationId;
  if (named === null || named === organizationId) return others[0] ?? null;
  const link = others.find((candidate) => candidate.organizationId === named);
  if (link) return link;
  const [oldest] = await workspaceRepository.listByOrganization(named, tx);
  return oldest ? { workspaceId: oldest.id, organizationId: named } : null;
}

async function handOverInstallations(
  leaving: Leaving,
  heirId: string | null,
  tx: Prisma.TransactionClient,
): Promise<void> {
  const { workspaceId, organizationId } = leaving;
  const installations = await githubInstallationRepository.listForWorkspaceHandover(
    workspaceId,
    organizationId,
    tx,
  );
  for (const installation of installations) {
    if (installation.workspaceId !== workspaceId) continue;
    const ours = (installation.organizationId ?? organizationId) === organizationId;
    const holder =
      ours && heirId !== null
        ? { workspaceId: heirId, organizationId }
        : await findOtherHolder(installation, organizationId, tx);
    if (!holder) continue;
    await githubInstallationRepository.restampTenancy(
      installation.id,
      holder.workspaceId,
      holder.organizationId,
      tx,
    );
  }
}

async function handOverLinks(
  leaving: Leaving,
  heirId: string,
  tx: Prisma.TransactionClient,
): Promise<void> {
  const links = await githubInstallationOrgLinkRepository.listByOrganizationId(
    leaving.organizationId,
    tx,
  );
  for (const link of links) {
    if (link.workspaceId !== leaving.workspaceId) continue;
    await githubInstallationOrgLinkRepository.upsert(
      {
        installationId: link.installationId,
        organizationId: leaving.organizationId,
        workspaceId: heirId,
      },
      tx,
    );
  }
}

/** Which remaining workspace used each repository first. A repository none of them uses is
 *  absent. */
async function findFirstUsers(
  repoIds: string[],
  remaining: ReadonlySet<string>,
  tx: Prisma.TransactionClient,
): Promise<Map<string, string>> {
  const uses = await projectRepoRepository.listByGithubRepoIds(repoIds, tx);
  uses.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const first = new Map<string, string>();
  for (const { githubRepoId, workspaceId } of uses) {
    if (githubRepoId === null || !remaining.has(workspaceId) || first.has(githubRepoId)) continue;
    first.set(githubRepoId, workspaceId);
  }
  return first;
}

/** Motir's shared provisioning installation: the one connection no tenant owns. */
const isSharedInstallation = (installation: GithubInstallation): boolean =>
  installation.workspaceId === null && installation.organizationId === null;

async function handOverRepositories(
  leaving: Leaving,
  remaining: { id: string }[],
  heirId: string,
  tx: Prisma.TransactionClient,
): Promise<void> {
  const repos = await githubRepoRepository.listForWorkspaceHandover(leaving.workspaceId, tx);
  const users = await findFirstUsers(
    repos.map((repo) => repo.id),
    new Set(remaining.map((workspace) => workspace.id)),
    tx,
  );
  const byHeir = new Map<string, string[]>();
  for (const repo of repos) {
    const heir = users.get(repo.id) ?? (isSharedInstallation(repo.installation) ? null : heirId);
    if (heir !== null) byHeir.set(heir, [...(byHeir.get(heir) ?? []), repo.id]);
  }
  const now = new Date();
  for (const [workspaceId, ids] of byHeir) {
    await githubRepoRepository.keepIndexOwed(ids, leaving.workspaceId, now, tx);
    await githubRepoRepository.handToWorkspace(ids, leaving.organizationId, workspaceId, tx);
  }
}

/** Release what the leaving workspace's index runs hold and keep what they still owed, on
 *  every repository of the organisation (MOTIR-13772). */
async function releaseIndexing(leaving: Leaving, tx: Prisma.TransactionClient): Promise<void> {
  const { workspaceId, organizationId } = leaving;
  const ids = await githubRepoRepository.lockIndexedFromWorkspace(organizationId, workspaceId, tx);
  await githubRepoRepository.keepIndexOwed(ids, workspaceId, new Date(), tx);
}

/** What the last workspace takes with it on GitLab. */
async function listReleasedGitlab(
  organizationId: string,
  tx: Prisma.TransactionClient,
): Promise<ReleasedGitlabProjects[]> {
  const connections = await githubInstallationRepository.listGitlabByOrganization(
    organizationId,
    tx,
  );
  const released: ReleasedGitlabProjects[] = [];
  for (const { id, installationId, accessTokenEncrypted } of connections) {
    const repos = await githubRepoRepository.listByInstallation(id, tx);
    const projectIds = repos.map((repo) => repo.repoId);
    released.push({ installationId, accessTokenEncrypted, projectIds });
  }
  return released;
}

export const workspaceGitHandoverService = {
  /**
   * Move the organisation's Git connections and repositories off a workspace that is about
   * to be deleted. Call it inside the delete's transaction, right before the row goes, and
   * after the caller's authorisation: it decides nothing about who may delete.
   *
   * Returns the GitLab projects that leave with the organisation's last workspace, and
   * nothing for any other. Hand them to `gitlabConnectionService.removeReleasedWebhooks`
   * once the delete has committed.
   */
  async handOverInTx(
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<ReleasedGitlabProjects[]> {
    const organizationId = await workspaceRepository.findOrganizationId(workspaceId, tx);
    if (organizationId === null) return [];
    const leaving = { workspaceId, organizationId };
    // The rows end up naming ANOTHER workspace, which the leaving workspace's own binding
    // may not write, and the links have no tenant write policy at all.
    return withSystemReach(tx, async () => {
      await lockTenancy(leaving, tx);
      const workspaces = await workspaceRepository.listByOrganization(organizationId, tx);
      const remaining = workspaces.filter((workspace) => workspace.id !== workspaceId);
      const heirId = remaining[0]?.id ?? null;
      await handOverInstallations(leaving, heirId, tx);
      if (heirId === null) return listReleasedGitlab(organizationId, tx);
      await releaseIndexing(leaving, tx);
      await handOverLinks(leaving, heirId, tx);
      await handOverRepositories(leaving, remaining, heirId, tx);
      return [];
    });
  },
};
