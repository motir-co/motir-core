import { applicationHostForWorkspaceHostname } from '@/lib/hosting/applicationAddress';
import { RESERVED_SEPARATOR } from '@/lib/publicAddresses/reservedNames';
import { isTenantDomainConfigured, tenantBaseDomain } from '@/lib/publicAddresses/tenantDomain';
import { hostedApplicationRepository } from '@/lib/repositories/hostedApplicationRepository';
import { publicAddressRepository } from '@/lib/repositories/publicAddressRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { withSystemContext } from '@/lib/workspaces/context';

// THE motir.site NAMESPACE, resolved in ONE place (MOTIR-11284 · MOTIR-13613).
//
// Two callers ask which application a host names: the host contract, which serves it,
// and the app gate's door, which lets a person in to it. They share this read so a host
// the contract would not serve is never one the door mints an admission for.

/** The workspace a motir.site host belongs to, and the application it names, if any. */
export type TenantHostResolution = {
  readonly workspace: NonNullable<Awaited<ReturnType<typeof workspaceRepository.findByIdInTx>>>;
  readonly application: Awaited<ReturnType<typeof hostedApplicationRepository.findForHostContract>>;
};

/** The one label under the tenant base domain, or null for any other host. */
function tenantLabelOf(host: string): string | null {
  if (!isTenantDomainConfigured()) return null;
  const suffix = `.${tenantBaseDomain()}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  // `a.b.<base>` is no address Motir ever holds.
  return label && !label.includes('.') ? label : null;
}

export const tenantHostService = {
  /**
   * A normalised host under the tenant base domain: the bare `<label>` host (the
   * workspace's default application) or `<slug>--<label>` (one application's stored
   * production address). Both read under the system context, so a workspace whose
   * projects are all private answers like any other; no project row is read. Everything
   * else — another domain, an unknown label or slug, a multi-label host, a retired
   * label's old app host — is null.
   */
  async resolve(host: string): Promise<TenantHostResolution | null> {
    const label = tenantLabelOf(host);
    if (label === null) return null;
    const isApplicationHost = label.includes(RESERVED_SEPARATOR);
    return withSystemContext(async (tx) => {
      if (!isApplicationHost) {
        const address = await publicAddressRepository.findByHostnameInTx(host, tx);
        if (!address || address.kind !== 'workspace_subdomain') return null;
        const workspace = await workspaceRepository.findByIdInTx(address.workspaceId, tx);
        if (!workspace) return null;
        const application = workspace.defaultApplicationId
          ? await hostedApplicationRepository.findForHostContract(
              workspace.defaultApplicationId,
              tx,
            )
          : null;
        return { workspace, application };
      }

      // Resolved by the stored production address, never by parsing the label.
      const stored = await hostedApplicationRepository.findByProductionAddress(host, tx);
      if (!stored) return null;
      // ⚠️ THE HELD-LABEL RULE: the workspace must still hold a live label whose
      // application host rebuilds exactly this one. A released label has no row;
      // a renamed one rebuilds a different host — either way the old host is gone.
      const live = await publicAddressRepository.findLiveSubdomainForWorkspace(
        stored.workspaceId,
        tx,
      );
      if (!live || applicationHostForWorkspaceHostname(stored.slug, live.hostname) !== host) {
        return null;
      }
      const workspace = await workspaceRepository.findByIdInTx(stored.workspaceId, tx);
      if (!workspace) return null;
      const application = await hostedApplicationRepository.findForHostContract(stored.id, tx);
      return { workspace, application };
    });
  },
};
