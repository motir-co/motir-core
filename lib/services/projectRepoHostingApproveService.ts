import { hostingValuesProblem, type HostingChoice } from '@/lib/projectRepos/hostingChoice';
import type { ApprovedProposal } from '@/lib/services/projectRepoInitApproveRoutingService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';

// ── Save the hosting target a plan chose, when the plan is approved (MOTIR-12927) ──
//
// The planner picks where a Motir repo's app runs and carries the choice on a proposed
// card (`hostingChoice`). Two places save it:
//   * an INIT card's repository does not exist at approve — the card stores the choice
//     (`work_item.init_hosting`) and the creation door saves it when the repository is
//     created;
//   * a repository that ALREADY exists with no target has it saved HERE, by approve.
//     Declining a plan never reaches this step, so declining saves nothing.
//
// What it deliberately does not do: change a repository that already has a target (the
// plan builds within it — and moving is a migration `setHosting` refuses), touch a
// customer repository, or fail an approval that already committed: each row is caught.

export interface ApproveHostingResult {
  /** The names of the repositories this approve saved a target on. */
  saved: string[];
  /** The names whose save was refused or failed, and left as they were. */
  skipped: string[];
}

/** The first hosting choice per repository NAME (case-insensitive), in plan order. */
export function hostingChoicesOf(proposals: readonly ApprovedProposal[]): HostingChoice[] {
  const byName = new Map<string, HostingChoice>();
  for (const p of proposals) {
    if (p.op !== 'add' || p.proposedFields === null || typeof p.proposedFields !== 'object')
      continue;
    const choice = (p.proposedFields as { hostingChoice?: HostingChoice | null }).hostingChoice;
    if (!choice || typeof choice.repository !== 'string') continue;
    if (hostingValuesProblem(choice) !== null) continue;
    const name = choice.repository.trim().toLowerCase();
    if (!byName.has(name)) byName.set(name, choice);
  }
  return [...byName.values()];
}

export const projectRepoHostingApproveService = {
  async saveAfterApprove(input: {
    projectId: string;
    ctx: ServiceContext;
    approvedProposals: readonly ApprovedProposal[];
  }): Promise<ApproveHostingResult> {
    const result: ApproveHostingResult = { saved: [], skipped: [] };
    const choices = hostingChoicesOf(input.approvedProposals);
    if (choices.length === 0) return result;

    const rows = await projectRepoSetService.listByProject(input.projectId, input.ctx);
    for (const choice of choices) {
      const row = rows.find((r) => r.name.toLowerCase() === choice.repository.trim().toLowerCase());
      // No row: an init card's repository, saved when it is created.
      if (!row) continue;
      // A saved target stands; the plan builds within it.
      if (row.hostingTarget !== null) continue;
      try {
        await projectRepoSetService.setHosting(row.id, choice, input.ctx);
        result.saved.push(row.name);
      } catch (err) {
        result.skipped.push(row.name);
        console.warn(
          `[projectRepoHostingApproveService] could not save the planned hosting target on ${row.name} in project ${input.projectId}:`,
          err,
        );
      }
    }
    return result;
  },
};
