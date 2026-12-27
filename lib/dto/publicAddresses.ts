// The DTOs the public-address surfaces return — Story MOTIR-3878 · MOTIR-4215.
// Services return these, never raw Prisma rows (`CLAUDE.md`'s 4-layer rule).

/**
 * A workspace's tenant subdomain, or the shape a workspace that has none reads
 * as (`null` from the service).
 *
 * One name and nothing else (§8 Amendment 3 rule 1): a workspace has no aliases,
 * and there is no rename cap to count down.
 */
export interface PublicSubdomainDto {
  /** The label alone, e.g. `acme` — what the settings field edits. */
  readonly label: string;
  /** The full hostname, e.g. `acme.motir.site`. */
  readonly hostname: string;
  /** The absolute URL a reader opens. */
  readonly url: string;
  readonly claimedAt: string;
  /**
   * When the workspace may next rename or release its subdomain (rule 4), or
   * `null` when it may do so now. Sent because a limit the customer cannot see
   * is a limit they meet as a refusal.
   */
  readonly nextChangeAllowedAt: string | null;
}

/**
 * What renaming or releasing the subdomain would do RIGHT NOW — the confirm
 * dialog's dated preview (rule 5). Computed by the same pure functions the write
 * applies, so the date the dialog shows is the date the write stores. Advice,
 * never authority: the write re-checks under the workspace lock.
 */
export interface SubdomainChangePreviewDto {
  /** The hostname that would stop being served. */
  readonly host: string;
  /** `return_now` frees the name at once; `quarantine` holds it until `returnsAt`. */
  readonly outcome: 'return_now' | 'quarantine';
  readonly returnsAt: string | null;
  /** Whether the 30-day limit allows a change now. */
  readonly changeAllowed: boolean;
  /** When a change is next allowed, or `null` when one is allowed now. */
  readonly nextChangeAllowedAt: string | null;
}

/**
 * Whether the workspace may CLAIM or RENAME a tenant subdomain (§8 Amendment 5)
 * — answered by the same predicate the writes refuse on, so the settings pane
 * and the refusal cannot disagree. A workspace that is not eligible may still
 * hold, and release, a name it already has.
 */
export interface SubdomainClaimEligibilityDto {
  /** True when the workspace holds a repository Motir created and has not transferred. */
  readonly eligible: boolean;
}

/** What a release returns: when the released name returns to the pool, or `null` if it already has. */
export interface SubdomainReleaseDto {
  readonly returnsAt: string | null;
}

// ── Host resolution (MOTIR-4217; Story MOTIR-4528 · MOTIR-9511) ─────────────
//
// What `GET /api/public/hosts/{host}` answers. A DISCRIMINATED UNION rather
// than one shape with nullable halves: the cases have nothing in common beyond
// the discriminator, and a router that has to check which fields are present is
// a router that will one day check the wrong one.
//
// There is NO redirect outcome. ADR §8 Amendment 3 rule 2: a renamed or released
// name stops answering at once, so a retired hostname is the same 404 as one
// that never existed. A workspace host no longer lists projects either — the
// address decision (MOTIR-9790) moves them to `motir.co/p/<identifier>` and
// gives the bare workspace host to the workspace's default application.

/** A live host with no application to serve yet. */
export interface PublicHostNoApplicationDto {
  readonly kind: 'no_application';
  readonly workspace: { readonly name: string };
}

/**
 * An issued customer host whose domain names an application with a production
 * release (ADR MOTIR-9521 §3). `upstream` is present ONLY for the edge's
 * bearer: an anonymous caller never learns where an application lives.
 */
export interface PublicHostApplicationDto {
  readonly kind: 'application';
  readonly workspace: { readonly name: string };
  readonly application: { readonly id: string; readonly slug: string };
  readonly upstream?: {
    readonly origin: string;
    readonly appRef: string;
    readonly credential: 'origin_secret' | 'aws_sigv4' | 'none';
  };
}

/**
 * A host naming a MEMBERS-ONLY application (MOTIR-9819), for every caller whose
 * visitor has not been let in. The member gate stands only on `motir.site`: there
 * the edge sends the visitor to the gate's door (MOTIR-13614); on a customer host it
 * answers a page saying the app opens at `opensAt` (its production address, when it
 * has one). Never the application itself.
 */
export interface PublicHostMembersOnlyApplicationDto {
  readonly kind: 'members_only_application';
  readonly workspace: { readonly name: string };
  readonly application: { readonly id: string; readonly slug: string };
  readonly opensAt: string | null;
  /** Whether the member gate stands on this host: true under `motir.site`, false on a
   *  customer domain. */
  readonly gateApplies: boolean;
}

/**
 * The edge presented an admission and it was good, once (MOTIR-13614). It carries no
 * upstream: the edge sets `gateCookie` and sends the browser to `returnPath`, and the
 * visitor's next request carries the pass. It is a credential, so it is never cached.
 */
export interface PublicHostGateAdmittedDto {
  readonly kind: 'gate_admitted';
  readonly workspace: { readonly name: string };
  readonly application: { readonly id: string; readonly slug: string };
  /** The signed `__Host-motir-gate` value, good for this host only. */
  readonly gateCookie: string;
  /** The path the visitor asked for, already made safe: always a path on this host. */
  readonly returnPath: string;
}

/**
 * A host naming an app Motir took down at its expiry (MOTIR-8365 · MOTIR-13398).
 * It carries no application and no upstream: there is nothing left to forward to.
 */
export interface PublicHostExpiredApplicationDto {
  readonly kind: 'expired_application';
  readonly workspace: { readonly name: string };
  /**
   * How long the app was kept: whole hours between the build's claim and its
   * expiry, rounded down and never below 1.
   */
  readonly keptForHours: number;
  /** Motir's own page for this address, where the edge sends the visitor. */
  readonly pageUrl: string;
}

/**
 * What a `Host` answers, total over the outcomes. The `project` outcome is retired (ADR MOTIR-9521 §1:
 * a customer domain serves an application, never a project).
 */
export type PublicHostResolutionDto =
  | PublicHostApplicationDto
  | PublicHostMembersOnlyApplicationDto
  | PublicHostGateAdmittedDto
  | PublicHostExpiredApplicationDto
  | PublicHostNoApplicationDto;

/**
 * A project's addresses, as the renderer needs them (ADR §7).
 *
 * `primary` is the one canonical URL — what `<link rel="canonical">`, `og:url`,
 * the JSON-LD `@id`, the sitemap entry and the feed all name. `alternates` is
 * every OTHER live address for the same project, which the router 301s to the
 * primary.
 */
export interface PublicProjectAddressesDto {
  readonly primary: string;
  readonly alternates: readonly string[];
}

/** One DNS record a customer must create, as the pane renders it. */
export interface DnsInstructionDto {
  readonly type: 'A' | 'AAAA' | 'CNAME' | 'TXT';
  readonly name: string;
  readonly value: string;
}

/**
 * One hosted application as the Custom domains pane's picker offers it
 * (MOTIR-9529, design `custom-domains--application.mock.html`): the id sent as
 * `applicationId`, the name shown and the slug beside it.
 */
export interface DomainApplicationDto {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

/**
 * One customer domain, as the settings pane renders it (MOTIR-4216).
 *
 * `status` crosses the wire as the store's enum, TOTAL — the pane draws one row
 * per value (`design/projects/public-address.mock.html` panel 5), so a value
 * added here without a drawn meaning is a state a customer meets with no
 * explanation and no action.
 */
export interface PublicAddressDto {
  readonly id: string;
  readonly kind: 'workspace_subdomain' | 'workspace_subdomain_alias' | 'custom_domain';
  readonly hostname: string;
  readonly status:
    | 'active'
    | 'alias'
    | 'unverified'
    | 'verifying'
    | 'pending_certificate'
    | 'issued'
    | 'failed'
    | 'expired'
    | 'revoked';
  /** The application a customer domain serves; null when unbound (ADR MOTIR-9521 §1). */
  readonly applicationId: string | null;
  /** The ownership `TXT` — null once it no longer needs showing. */
  readonly verification: { readonly name: string; readonly value: string } | null;
  /** The records that point the hostname at us. */
  readonly dns: readonly DnsInstructionDto[];
  readonly lastCheckedAt: string | null;
  readonly issuedAt: string | null;
  /** Always set when `status` is `failed` — a failure with no reason is not actionable. */
  readonly failureReason: string | null;
  /**
   * Which proof a live domain lost (MOTIR-9526); `null` on a `failed` row means
   * the certificate was never issued.
   */
  readonly failureKind: 'txt_lost' | 'pointing_lost' | 'certificate_lost' | null;
  /**
   * When the certificate expires, as the platform last reported it (MOTIR-9526);
   * `null` when no reading has carried a date. The pane renders it and computes
   * none of its own.
   */
  readonly certificateExpiresAt: string | null;
}
