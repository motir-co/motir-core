import { withSystemContext } from '@/lib/workspaces/context';
import { githubRepoRepository } from '@/lib/repositories/githubRepoRepository';
import { motirOwnedOrgLogins } from '@/lib/ciMetering/ownedOrgs';
import { isMotirHostedOwner } from '@/lib/git/hostOwnership';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { codeGraphOffboardingService } from '@/lib/services/codeGraphOffboardingService';
import type { GithubRepo } from '@/generated/prisma/client';

// A MOTIR-HOSTED REPOSITORY LEAVES THE CONNECTED SET WITH ITS LAST PROJECT
// (bug MOTIR-12192).
//
// A repository Motir hosts lives in Motir's provisioning organisation and
// belongs to the project it was created for. `persistProvisionedRepo` stamps
// that project's organisation onto its `github_repo` mirror so the tenant can
// dispatch into it — and every read keyed on `github_repo.organization_id` used
// to take that stamp as ownership. So when the project removed the repository,
// `projectRepoSetService.removeRow` un-claimed the mirror the way it un-claims an
// organisation's own repository, and the mirror stayed: listed in Settings ›
// Organisation › Git, in the first-index pass's population, and in the inventory
// motir-ai's code-graph reconcile subtracts from — for good, because no
// organisation-level door removes a repository the organisation never had.
//
// ⚠️ RETIRED, NOT DELETED. `github_pull_request` cascades from `github_repo`, so
// deleting the mirror would take every work item's linked pull requests with it.
// The mirror keeps its row and is stamped `retired_at`; every connected-set read
// in `githubRepoRepository` leaves a retired row out, and motir-ai's reconcile
// removes its mapping and graph once the inventory stops listing it.
//
// ⚠️ ONLY A REPOSITORY MOTIR HOSTS, AND ONLY ONCE NOBODY HOLDS IT. An
// organisation's own repository stays connected when a project removes it — it
// can be linked to another project, and the organisation disconnects it on
// purpose. And a hosted repository still held by a `project_repository` row is
// still that project's (a takeover in flight, a second project that linked it
// before the picker stopped offering hosted ones). The hold test runs in the
// same statement as the stamp (`retireIfUnheld`), across every workspace.
//
// ⚠️ RETIRING THE MIRROR SCHEDULES ITS GRAPH'S REMOVAL (bug MOTIR-12962). A hosted
// repository that leaves the organisation takes its derived code graph's retention
// with it: the same `repo_disconnected` removal, after the same 30-day window,
// that `organizationRepoService`, `githubAccountDisconnectService` and
// `githubInstallationService` queue. It is queued only when THIS call retired the
// mirror, so a repository another project still holds keeps its graph. The queue
// write is quiet (the delete already committed) and the mirror is stamped
// `code_graph_offboarding_scheduled_at` once it lands; `sweep` schedules every
// retired mirror still unstamped, which is how a write that failed — and every
// hosted repository deleted before this fix — gets its graph queued.

/** One mirror the sweep retired, or would retire on a dry run. */
export interface RetiredMirror {
  id: string;
  repoRef: string;
  organizationId: string;
  workspaceId: string;
}

export interface HostedMirrorSweepReport {
  dryRun: boolean;
  /** Connected mirrors no project row holds, hosted or not. */
  scanned: number;
  /** The Motir-hosted ones among them — retired, or listed on a dry run. */
  retired: RetiredMirror[];
  /** The retired hosted mirrors whose graph removal was scheduled, or would be on
   *  a dry run — the ones just retired plus the ones retired earlier and never
   *  scheduled (bug MOTIR-12962). */
  scheduled: RetiredMirror[];
}

/** What scheduling a mirror's graph removal needs. */
type HostedMirror = Pick<GithubRepo, 'id' | 'owner' | 'name' | 'workspaceId'>;

export const hostedMirrorRetirementService = {
  /**
   * The removal path's half — called once a project row is gone. Retires the
   * mirror when its owner is one Motir hosts under and no other row holds it;
   * otherwise (an organisation's own repository, a row that was never realized,
   * a repository still held elsewhere) it does nothing. Idempotent. Returns
   * whether the mirror was retired by this call.
   */
  async retireIfHostedAndUnheld(
    mirror: HostedMirror | null,
    now: Date = new Date(),
  ): Promise<boolean> {
    if (!mirror) return false;
    if (!isMotirHostedOwner(mirror.owner, await motirOwnedOrgLogins())) return false;
    const count = await withSystemContext((tx) =>
      githubRepoRepository.retireIfUnheld(mirror.id, now, tx),
    );
    if (count === 0) return false;
    await this.scheduleGraphRemoval(mirror, now);
    return true;
  },

  /**
   * Queue the removal of a RETIRED mirror's code graph — `repo_disconnected`, the
   * 30-day window — across every project of its workspace (motir-ai keys a graph
   * per project × repo), then stamp the mirror so no later run queues it again.
   * Idempotent on the queue's `(workspace, project, repoRef)` key, so a retry
   * leaves one row.
   *
   * QUIET: the removal that led here has already committed, so a failure is
   * logged and returns false, leaving the stamp null for `sweep` to find. The
   * stamp is written only after the queue write landed.
   */
  async scheduleGraphRemoval(mirror: HostedMirror, now: Date = new Date()): Promise<boolean> {
    try {
      const coreProjectIds = await withSystemContext((tx) =>
        projectRepository.findAllIdsByWorkspace(mirror.workspaceId, tx),
      );
      if (coreProjectIds.length > 0) {
        await codeGraphOffboardingService.enqueue({
          coreWorkspaceId: mirror.workspaceId,
          coreProjectIds,
          repoRefs: [`${mirror.owner}/${mirror.name}`],
          reason: 'repo_disconnected',
          now,
        });
      }
      await withSystemContext((tx) =>
        githubRepoRepository.markCodeGraphOffboardingScheduled(mirror.id, now, tx),
      );
      return true;
    } catch (err) {
      console.error(
        `[hostedMirrorRetirement] could not schedule the code graph removal of ${mirror.owner}/${mirror.name} ` +
          `(github_repo ${mirror.id}); the retire-hosted-mirrors data script schedules it:`,
        err,
      );
      return false;
    }
  },

  /**
   * THE DATA MIGRATION — every hosted mirror already left behind (the removals
   * made before the retire existed, and a removal whose post-commit step did not
   * land) retired the same way, and every retired hosted mirror whose graph
   * removal was never scheduled (the removals before MOTIR-12962, and a queue
   * write that failed) scheduled. Safe to re-run: a retired mirror is no longer a
   * retire candidate, a scheduled one is stamped, and an imported repository or a
   * held hosted one is never either.
   */
  async sweep(opts: { dryRun: boolean; now?: Date }): Promise<HostedMirrorSweepReport> {
    const now = opts.now ?? new Date();
    const hostOwners = await motirOwnedOrgLogins();
    const candidates = await withSystemContext((tx) =>
      githubRepoRepository.listConnectedUnheld(tx),
    );
    const hosted = candidates.filter((row) => isMotirHostedOwner(row.owner, hostOwners));

    const retired: RetiredMirror[] = [];
    for (const row of hosted) {
      const entry = toEntry(row);
      if (opts.dryRun) {
        retired.push(entry);
        continue;
      }
      // Re-tested per row: a project may have linked it since the list was read.
      const count = await withSystemContext((tx) =>
        githubRepoRepository.retireIfUnheld(row.id, now, tx),
      );
      if (count > 0) retired.push(entry);
    }

    // Everything retired and not yet scheduled — read AFTER the retire loop, so a
    // mirror this run just retired is in it. A dry run has retired nothing, so the
    // would-be retired ones are added by hand.
    const unscheduled = await withSystemContext((tx) =>
      githubRepoRepository.listRetiredUnscheduled(tx),
    );
    const byId = new Map<string, RetiredMirror>();
    for (const row of unscheduled) {
      if (isMotirHostedOwner(row.owner, hostOwners)) byId.set(row.id, toEntry(row));
    }
    if (opts.dryRun) for (const entry of retired) byId.set(entry.id, entry);

    const scheduled: RetiredMirror[] = [];
    for (const entry of byId.values()) {
      if (opts.dryRun) {
        scheduled.push(entry);
        continue;
      }
      const [owner, name] = splitRef(entry.repoRef);
      const done = await this.scheduleGraphRemoval(
        { id: entry.id, owner, name, workspaceId: entry.workspaceId },
        now,
      );
      if (done) scheduled.push(entry);
    }
    return { dryRun: opts.dryRun, scanned: candidates.length, retired, scheduled };
  },
};

function toEntry(
  row: Pick<GithubRepo, 'id' | 'owner' | 'name' | 'organizationId' | 'workspaceId'>,
): RetiredMirror {
  return {
    id: row.id,
    repoRef: `${row.owner}/${row.name}`,
    organizationId: row.organizationId,
    workspaceId: row.workspaceId,
  };
}

/** `owner/name` → `[owner, name]`; a name never holds a `/`. */
function splitRef(repoRef: string): [string, string] {
  const slash = repoRef.indexOf('/');
  return [repoRef.slice(0, slash), repoRef.slice(slash + 1)];
}
