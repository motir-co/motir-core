import { automaticLabelCandidates } from '@/lib/publicAddresses/automaticLabel';
import {
  HostnameTakenError,
  NameQuarantinedError,
  PublicAddressesUnavailableError,
  ReservedLabelError,
  SubdomainRequiresMotirRepositoryError,
} from '@/lib/publicAddresses/errors';
import { TenantDomainNotConfiguredError } from '@/lib/publicAddresses/tenantDomain';
import { publicAddressRepository } from '@/lib/repositories/publicAddressRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { publicSubdomainService } from '@/lib/services/publicSubdomainService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// THE NAME A DIRECTLY BUILT APP'S WORKSPACE IS SERVED UNDER, claimed when the app
// is launched (Story MOTIR-13272 · MOTIR-13495). A `motir.site` address needs the
// workspace to hold a name, and nobody building an app should have to open settings
// for one. The claim is `publicSubdomainService`'s own; this decides only which
// label to ask for, and keeps a name the workspace already holds.

/** How many labels are tried before the launch goes on without a name. */
const ATTEMPT_LIMIT = 10;

export type WorkspaceNameNotClaimedCode =
  /** The workspace holds no repository Motir created. */
  | 'no_motir_repository'
  /** Addresses are off, or have no base domain, on this deployment. */
  | 'addresses_unavailable'
  /** Every label tried is somebody else's, or held. */
  | 'no_free_label'
  | 'workspace_not_found';

export type WorkspaceNameClaimOutcome =
  | { readonly outcome: 'claimed' | 'already_claimed'; readonly hostname: string }
  | { readonly outcome: 'not_claimed'; readonly code: WorkspaceNameNotClaimedCode };

const notClaimed = (code: WorkspaceNameNotClaimedCode): WorkspaceNameClaimOutcome => ({
  outcome: 'not_claimed',
  code,
});

/** The refusals about ONE label: the next one may still be free. */
function isAboutTheLabel(err: unknown): boolean {
  return (
    err instanceof HostnameTakenError ||
    err instanceof NameQuarantinedError ||
    err instanceof ReservedLabelError
  );
}

/** The refusals about the workspace or the deployment: every label would meet them. */
function stopCodeOf(err: unknown): WorkspaceNameNotClaimedCode | null {
  if (err instanceof SubdomainRequiresMotirRepositoryError) return 'no_motir_repository';
  if (
    err instanceof PublicAddressesUnavailableError ||
    err instanceof TenantDomainNotConfiguredError
  ) {
    return 'addresses_unavailable';
  }
  return null;
}

/** The name's labels; the slug's for a name with no Latin letter or digit in it,
 *  whose app would otherwise never have an address. */
function labelsFor(workspace: { name: string; slug: string }): string[] {
  const labels = automaticLabelCandidates(workspace.name, ATTEMPT_LIMIT);
  return labels.length > 0 ? labels : automaticLabelCandidates(workspace.slug, ATTEMPT_LIMIT);
}

export const workspaceNameClaimService = {
  /** Give the workspace a name when it has none. Throws only what no refusal explains. */
  async claimForDirectBuildLaunch(workspaceId: string): Promise<WorkspaceNameClaimOutcome> {
    const { workspace, live } = await withWorkspaceServiceContext(workspaceId, async (tx) => ({
      workspace: await workspaceRepository.findByIdInTx(workspaceId, tx),
      live: await publicAddressRepository.findLiveSubdomainForWorkspace(workspaceId, tx),
    }));
    if (live) return { outcome: 'already_claimed', hostname: live.hostname };
    if (!workspace) return notClaimed('workspace_not_found');

    for (const label of labelsFor(workspace)) {
      try {
        return await publicSubdomainService.claimAutomatically(workspaceId, label);
      } catch (err) {
        const code = stopCodeOf(err);
        if (code) return notClaimed(code);
        if (!isAboutTheLabel(err)) throw err;
      }
    }
    return notClaimed('no_free_label');
  },
};
