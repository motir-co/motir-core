import { isCloud } from '@/lib/billing/availability';
import { applicationHostForWorkspaceHostname } from '@/lib/hosting/applicationAddress';
import { expiredAppKeptForHours } from '@/lib/hosting/expiredApp';
import type { PublicHostResolutionDto, PublicProjectAddressesDto } from '@/lib/dto/publicAddresses';
import { applicationAccessOf } from '@/lib/publicAddresses/applicationAccess';
import { resolveApplicationTarget } from '@/lib/publicAddresses/applicationTarget';
import { PublicAddressesUnavailableError } from '@/lib/publicAddresses/errors';
import { expiredAppPageUrl } from '@/lib/publicAddresses/expiredAppPage';
import { RESERVED_SEPARATOR } from '@/lib/publicAddresses/reservedNames';
import { isTenantDomainConfigured, tenantBaseDomain } from '@/lib/publicAddresses/tenantDomain';
import { publicProjectPath, publicSiteOrigin } from '@/lib/publicProjects/urls';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { hostedApplicationRepository } from '@/lib/repositories/hostedApplicationRepository';
import { publicAddressRepository } from '@/lib/repositories/publicAddressRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';

// HOST RESOLUTION — Story MOTIR-3878 · Subtask MOTIR-4217.
//
// The one anonymous read `motir-marketing`'s router (MOTIR-4220) makes to turn a
// `Host` header into something to render. This is the PRODUCER end of a
// two-ended integration; the consumer lives in the other repository.
//
// ── Anonymous by construction, and that is a decision the RLS enforces ─────
//
// Every read here goes through the `db` singleton with no workspace bound,
// because the whole question is which tenant a hostname belongs to and binding
// one first would presume the answer. What keeps that safe is not care taken
// here — it is the migration's `public_address_public_read` arm, which admits a
// workspace subdomain only when its workspace has a public project, and a
// customer domain only once its certificate is issued (MOTIR-9523). Anything
// else resolves to `null` in this file without this file knowing why.
//
// ── One refusal shape, for every reason ───────────────────────────────────
//
// An unknown host, a host whose certificate has not issued, the base domain
// itself, and `motir.co` all answer the SAME 404. That is deliberate: a bot
// walking hostnames must not be able to tell "no such tenant" from "a tenant
// exists but is not serving yet", and the difference is exactly what would make
// enumeration worth doing.

/** A resolution that found nothing to serve. The route answers 404. */
export class PublicHostNotFoundError extends Error {
  readonly code = 'NOT_FOUND' as const;
  constructor() {
    super('Not found.');
    this.name = 'PublicHostNotFoundError';
  }
}

/**
 * Normalise a `Host` header into a bare hostname, or `null` if it is not one.
 *
 * ⚠️ REFUSES rather than repairs. A value carrying a scheme, a path, spaces or
 * a `@` is not a hostname somebody typed slightly wrong — it is a value that
 * reached this function from somewhere it should not have, and salvaging it
 * into "something nearby" is the shape `returnTarget.ts`'s header argues
 * against at length. A PORT is the one thing stripped, because `Host` carries
 * one legitimately (`example.com:443`).
 */
export function normaliseHost(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const withoutPort = trimmed.replace(/:\d+$/, '');
  // A hostname is labels joined by dots. Anything else — a scheme, a slash, a
  // space, credentials, a bracketed IPv6 literal — is refused.
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(withoutPort)) {
    return null;
  }
  return withoutPort;
}

type HostContractApplication = NonNullable<
  Awaited<ReturnType<typeof hostedApplicationRepository.findForHostContract>>
>;

/**
 * How many whole hours an app was kept before Motir took it down at its expiry,
 * or null when it was not taken down that way (MOTIR-13398).
 *
 * BOTH signals must hold. `handed_over` says Motir no longer serves the app, but
 * a takeover ends there too; the build record's `expiredAt` says why.
 *
 * ⚠️ The record is read under a WORKSPACE binding: `build_record`'s one policy has
 * no system arm, so a read under `withSystemContext` answers no row and raises
 * nothing. The id is the stored one the application row carries.
 */
async function expiredAfterHours(application: HostContractApplication): Promise<number | null> {
  if (application.state !== 'handed_over') return null;
  const record = await withWorkspaceServiceContext(application.workspaceId, (tx) =>
    buildRecordRepository.findByRepositoryId(application.projectRepositoryId, tx),
  );
  if (!record?.expiredAt || !record.expiresAt) return null;
  return expiredAppKeptForHours({ claimedAt: record.claimedAt, keptUntil: record.expiresAt });
}

/**
 * The one outcome path for an application a host names — the customer-domain
 * arm and both motir.site arms answer through it, so the access and upstream
 * rules cannot drift between them.
 */
async function applicationOutcome(
  host: string,
  workspace: { name: string },
  application: HostContractApplication | null,
  workspaceId: string,
  options: { credentialed: boolean },
): Promise<PublicHostResolutionDto> {
  const noApplication = { kind: 'no_application', workspace: { name: workspace.name } } as const;

  // Unbound, or someone else's (never, by the FK and the add check — but the
  // contract does not take that on trust).
  if (!application || application.workspaceId !== workspaceId) return noApplication;

  // ⚠️ ABOVE the no-release answer: taking an app down clears its release, so an
  // expired one would otherwise read as never published.
  const keptForHours = await expiredAfterHours(application);
  if (keptForHours !== null) {
    return {
      kind: 'expired_application',
      workspace: { name: workspace.name },
      keptForHours,
      pageUrl: expiredAppPageUrl(host),
    };
  }

  // No production release yet.
  if (!application.currentReleaseId) return noApplication;

  // ⚠️ A MEMBERS-ONLY APPLICATION IS NEVER SERVED A WAY AROUND ITS GATE
  // (MOTIR-9819). Fails closed — an absent or unknown setting is members only —
  // and it carries no upstream on either call.
  if (applicationAccessOf(application.access) !== 'public') {
    return {
      kind: 'members_only_application',
      workspace: { name: workspace.name },
      application: { id: application.id, slug: application.slug },
      opensAt: application.productionAddress,
    };
  }

  const answer = {
    kind: 'application',
    workspace: { name: workspace.name },
    application: { id: application.id, slug: application.slug },
  } as const;
  if (!options.credentialed) return answer;

  // ⚠️ THE UPSTREAM GOES ONLY TO THE EDGE. Asking the target for it is also
  // only done for the edge: a Fly upstream wakes on any request.
  const upstream = await resolveApplicationTarget(application);
  // A release Motir records but the target no longer serves has nowhere to go.
  if (!upstream) return noApplication;
  return { ...answer, upstream };
}

/**
 * A host under the tenant base domain: the bare `<label>` host (the workspace's
 * default application) or `<slug>--<label>` (one application's stored
 * production address). Both read under the system context, so a workspace whose
 * projects are all private answers like any other; no project row is read.
 * Everything else under the base — an unknown label or slug, a multi-label
 * host, a retired label's old app host — is the contract's single not-found.
 */
async function resolveTenantNamespaceHost(
  host: string,
  base: string,
  options: { credentialed: boolean },
): Promise<PublicHostResolutionDto> {
  const label = host.slice(0, host.length - base.length - 1);
  // `a.b.<base>` is no address Motir ever holds.
  if (!label || label.includes('.')) throw new PublicHostNotFoundError();

  const isApplicationHost = label.includes(RESERVED_SEPARATOR);
  const resolved = await withSystemContext(async (tx) => {
    if (!isApplicationHost) {
      const address = await publicAddressRepository.findByHostnameInTx(host, tx);
      if (!address || address.kind !== 'workspace_subdomain') return null;
      const workspace = await workspaceRepository.findByIdInTx(address.workspaceId, tx);
      if (!workspace) return null;
      const application = workspace.defaultApplicationId
        ? await hostedApplicationRepository.findForHostContract(workspace.defaultApplicationId, tx)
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
  if (!resolved) throw new PublicHostNotFoundError();
  return applicationOutcome(
    host,
    resolved.workspace,
    resolved.application,
    resolved.workspace.id,
    options,
  );
}

export const publicAddressesService = {
  /**
   * Resolve a `Host` header to what should be rendered at it.
   *
   * Throws {@link PublicHostNotFoundError} for everything that is not a live
   * tenant address — see the one-refusal-shape note above.
   */
  async resolveHost(
    rawHost: string,
    options: { credentialed: boolean } = { credentialed: false },
  ): Promise<PublicHostResolutionDto> {
    if (!isCloud()) throw new PublicAddressesUnavailableError();

    const host = normaliseHost(rawHost);
    if (!host) throw new PublicHostNotFoundError();

    // The BASE domain itself is not a tenant address. It has no row, so it would
    // 404 anyway — but saying so here means the answer does not depend on the
    // absence of a row somebody could one day create.
    if (isTenantDomainConfigured() && host === tenantBaseDomain()) {
      throw new PublicHostNotFoundError();
    }

    // ⚠️ THE motir.site NAMESPACE (MOTIR-11284). Every host under the base domain
    // resolves through the system read below, never through an exact anonymous
    // address lookup: a workspace's bare host and its `<app>--<label>` hosts
    // answer whatever its projects' visibility, and an `app--` host has no
    // address row of its own to find.
    if (isTenantDomainConfigured() && host.endsWith(`.${tenantBaseDomain()}`)) {
      return resolveTenantNamespaceHost(host, tenantBaseDomain(), options);
    }

    const address = await publicAddressRepository.findByHostname(host);
    if (!address) throw new PublicHostNotFoundError();

    // ⚠️ A RETIRED NAME NEVER ANSWERS (ADR §8 Amendment 3 rule 2). A rename or
    // release deletes the row, so a retired hostname has none — but a
    // `workspace_subdomain_alias` row left over from the retired never-released
    // design is dormant data, and it must 404 like any other unknown host rather
    // than redirect or fall through into the custom-domain branch below. So this
    // admits only the one kind that branch is written for.
    if (address.kind !== 'custom_domain') throw new PublicHostNotFoundError();

    // A custom domain serves only once its certificate is ISSUED. Every other
    // status — unverified, verifying, pending, failed, expired, revoked — is a
    // domain that does not answer, and they share the 404 so a customer's
    // half-configured domain does not advertise itself.
    if (address.status !== 'issued') throw new PublicHostNotFoundError();

    // A customer domain is a workspace asset naming at most one APPLICATION, and
    // never a project (ADR MOTIR-9521 §1, §3). The reads are a NARROW system
    // read: the contract is anonymous, the row already proved the workspace,
    // and the workspace's name must answer whatever its projects' visibility.
    const { workspace, application } = await withSystemContext(async (tx) => ({
      workspace: await workspaceRepository.findByIdInTx(address.workspaceId, tx),
      application: address.applicationId
        ? await hostedApplicationRepository.findForHostContract(address.applicationId, tx)
        : null,
    }));
    if (!workspace) throw new PublicHostNotFoundError();
    return applicationOutcome(host, workspace, application, address.workspaceId, options);
  },

  /**
   * The canonical HOST for each of several projects — the crawl index's
   * per-row need (MOTIR-4217). A project absent from the map takes the
   * caller's default.
   *
   * ⚠️ ALWAYS EMPTY NOW, and that is the rule rather than a stub. A customer
   * domain serves an application, never a project (ADR MOTIR-9521 §1), and a
   * workspace subdomain serves no project path (MOTIR-9790) — so no address
   * Motir holds is ever a project's canonical host. It keeps its signature so
   * the index's caller does not change shape with the rule.
   */
  async primaryHostsForProjects(
    _projects: ReadonlyArray<{ id: string; workspaceId: string; identifier: string }>,
  ): Promise<Map<string, string>> {
    return new Map();
  },

  /**
   * A project's canonical address and every alternate (ADR §7).
   *
   * Every project's canonical is `motir.co/p/<identifier>`, and it has no
   * alternates: a customer domain serves an application, never a project (ADR
   * MOTIR-9521 §1, which retires the *primary* customer domain), and the bare
   * workspace host belongs to the workspace's default application (MOTIR-9790),
   * so `acme.motir.site/ACME` is a 404 — a canonical or a sitemap entry naming
   * it would send readers and crawlers to a page that does not exist.
   */
  async addressesForProject(
    _projectId: string,
    _workspaceId: string,
    identifier: string,
  ): Promise<PublicProjectAddressesDto> {
    return { primary: `${publicSiteOrigin()}${publicProjectPath(identifier)}`, alternates: [] };
  },
};
