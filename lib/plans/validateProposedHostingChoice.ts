// ── A proposal's HOSTING CHOICE, at the append (MOTIR-12927) ──────────────────
//
// The planner chooses a Motir repository's hosting target itself and carries the
// choice on a proposed card as `hostingChoice`. Settled at the APPEND like
// `initRepositoryName`: shape-checked only, never resolved against the project's
// repositories (the row may not exist yet, and whether it is a Motir repo with no
// target is judged at approve, where nothing is saved for a repository that does
// not qualify). Pure; a refusal is an `InvalidProposalError`.

import { hostingValuesProblem, type HostingChoice } from '@/lib/projectRepos/hostingChoice';
import { InvalidProposalError } from '@/lib/plans/errors';

export interface HostingChoiceFields {
  subject?: string | null;
  initRepositoryName?: string | null;
  hostingChoice?: HostingChoice | null;
}

export function assertProposedHostingChoice(fields: HostingChoiceFields, label: string): void {
  const choice = fields.hostingChoice;
  if (choice === undefined || choice === null) return;
  if (typeof choice !== 'object') {
    throw new InvalidProposalError(
      `Proposal ${label} carries a \`hostingChoice\` that is not an object.`,
    );
  }
  const name = choice.repository;
  if (typeof name !== 'string' || name.trim() === '' || /\s/.test(name) || name.includes('/')) {
    throw new InvalidProposalError(
      `Proposal ${label} carries a \`hostingChoice\` whose \`repository\` \`${String(name)}\` is not a bare repository name — no owner, no \`/\`, no whitespace.`,
    );
  }
  const problem = hostingValuesProblem(choice);
  if (problem !== null) {
    throw new InvalidProposalError(
      `Proposal ${label} carries a \`hostingChoice\` where ${problem}`,
    );
  }
  const declared = fields.initRepositoryName;
  if (declared != null && declared.trim().toLowerCase() !== name.trim().toLowerCase()) {
    throw new InvalidProposalError(
      `Proposal ${label} declares the init repository \`${declared}\` but its \`hostingChoice\` is for \`${name}\`. An init card's choice is for the repository it creates.`,
    );
  }
}
