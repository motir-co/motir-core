// The crawl directives this application serves at `/robots.txt` — and the ONE
// place the disallow set is authored (MOTIR-3726).
//
// ── Why a module and not four lines in `app/robots.ts` ─────────────────────
//
// `app/robots.ts` is a framework boundary: it resolves the origin and returns
// what this module builds. Keeping the policy pure and host-parameterised is
// what lets `tests/seo/robots.test.ts` assert the ALLOW as well as the deny
// without standing up a request, and it is the seam MOTIR-3881 widens when the
// same route has to answer differently per host. This card ships ONE host's
// directives against today's single origin, deliberately: a `robots.ts` that
// branches on a hostname nothing yet serves is untestable.
//
// ── What is disallowed, and why the list is what it is ─────────────────────
//
// `/api/` plus the signed-in surfaces. Every one of those already redirects an
// anonymous request to `/sign-in`, so a crawler that follows them indexes the
// sign-in page under N different addresses; the directive saves the crawl
// budget and the duplicate. It is NOT a security control — `app/(authed)/
// layout.tsx`'s `getSession()` redirect is, and it is unaffected by anything
// here.
//
// ⚠️ `/admin` IS DELIBERATELY ABSENT, and that is the one entry worth arguing.
// `docs/decisions/platform-staff-auth.md` §2 (MOTIR-2896) gives the platform
// staff area a 404-not-403 posture precisely so that an anonymous request
// cannot prove the route exists. **robots.txt is world-readable**, so listing
// `/admin` here would publish the very fact that posture hides — the same
// hazard `tests/navigation/proxy-matcher.test.ts` records for the proxy
// matcher, one surface over. An un-listed path is crawlable in principle and
// unreachable in practice: it 404s for everyone who is not staff.
//
// ⚠️ THE `?rank=` FACETS ARE NOT DISALLOWED, and this is a decision rather than
// an omission (MOTIR-3726 asks for it explicitly). `/explore?rank=popular` and
// `?rank=recent` are SELF-canonical — `app/(public)/explore/(square)/page.tsx`
// builds `alternates.canonical` from the query it was given, not from a
// collapsed `/explore` — and each renders a distinct `galleryHeading`
// ("Trending" / "Popular" / "New"). They are three deliberate indexable states.
// Disallowing them would de-index two of the three and contradict the canonical
// the page itself emits. They stay crawlable. (They used to be named here as
// separate entries in this host's sitemap; there is no sitemap on this host any
// more — see the note directly below — and their pages moved to `motir.co` with
// MOTIR-3951, which advertises them in ITS sitemap. The crawlability of the
// address on THIS host is what this policy still decides, because `proxy.ts`
// 308s it.)
//
// ⚠️ THIS HOST ADVERTISES NO SITEMAP, AND AN EMPTY ONE IS WHY (MOTIR-4583).
// `buildRobots` used to emit `Sitemap: ${origin}/sitemap.xml`, and `app/
// sitemap.ts` answered it with an empty `<urlset>` — a deliberate signal,
// documented in that file, meaning "this host has nothing public to crawl"
// since MOTIR-3951 moved every crawlable page to `motir.co`.
//
// **The policy was right and the ENCODING was not.** The sitemaps schema
// requires at least one `<url>`, so an empty `<urlset>` is invalid: Google
// fetched it fine (`HTTP/2 200`, `application/xml`) and Search Console reported
// `Missing XML tag · Parent tag: urlset · Tag: url` at line 3, PERMANENTLY —
// the condition producing the error was the intended end state, so it could
// never clear. There is no representation of *deliberately nothing* in that
// schema; the standard way to say it is to serve no sitemap at all, which is
// what this host does now. `app/sitemap.ts` is deleted and this key is gone.
//
// So do NOT reintroduce either half. Re-adding `sitemap:` here would point a
// crawler at an address that 404s; re-adding the route to satisfy the pointer
// puts the permanent Search Console error back. `tests/seo/sitemapAbsent.test.ts`
// asserts both absences, and `docs/decisions/public-surface-hosts.md` §6 carries
// the per-host decision.
//
// ⚠️ `host: origin` below STAYS. Dropping it too would leave this module with no
// runtime dependency on the origin at all — a real simplification, and a
// cross-host product decision (`motir.co` emits `Host:` as well) that MOTIR-4583
// deliberately did not take by side effect in a bug fix.

import type { MetadataRoute } from 'next';

/**
 * The signed-in top-level segments, as authored. `tests/seo/robots.test.ts`
 * derives the same set from `app/`'s filesystem and fails when the two drift,
 * so this list is a MEASUREMENT with a guard rather than a comment asking
 * future authors to remember — the failure `proxy-matcher.test.ts` was written
 * against (MOTIR-3652), avoided here by construction.
 *
 * `(admin)` is excluded on purpose; see the module note above.
 */
export const SIGNED_IN_SEGMENTS = [
  // MOTIR-5302 — the Approval records room.
  'approvals',
  // The build page and the page of a built app (MOTIR-8364).
  'apps',
  'backlog',
  'boards',
  // The Codebase room (MOTIR-1768). `code-health` stays beside it: that address
  // still resolves — it permanently redirects here — and a crawler that reaches
  // the old one should be told not to, exactly as before.
  'code',
  'code-health',
  'dashboard',
  'direction',
  'filters',
  'invite',
  'items',
  // MOTIR-6874 — My agents, the agent instances a person owns.
  'my-agents',
  // The no-project landing (MOTIR-6548).
  'no-project',
  'onboarding',
  // MOTIR-7280 — the pages of a project, each at its own address.
  'pages',
  'planning',
  'plans',
  'ready',
  'releases',
  'reports',
  'roadmap',
  // MOTIR-3923 — the runs index, and the eighteenth segment.
  'runs',
  'settings',
  'sprints',
  // MOTIR-7043 — the members inbox, Triage again after MOTIR-6772 had renamed
  // it `requested-features` (which the app still answers on, as a 308 from
  // `next.config`; a redirect source is not a served segment).
  'triage',
  // MOTIR-4782 — the signed-in landing, renamed from `home` (which the app
  // still answers on, as a 308; a redirect source is not a served segment).
  'workbench',
] as const;

/**
 * The anonymous AUTH surfaces. They are reachable without a session by design,
 * so no filesystem sweep marks them — but a crawler indexing `/sign-in` under
 * every `?next=` value is pure duplicate, and `/unsubscribe` and `/device`
 * carry one-shot tokens that must never be fetched by a bot.
 */
export const AUTH_SEGMENTS = [
  'device',
  're-consent',
  'reset-password',
  'sign-in',
  'sign-up',
  'two-factor-required',
  'unsubscribe',
] as const;

/**
 * The Visitor's paths under `/p/<identifier>/` (Story MOTIR-6170 · MOTIR-6648):
 * its live views, its consent screen and its member redirect. They need a session
 * now, so this host does not admit them (`public-surface-hosts.md` §6, amended);
 * motir.co's anonymous pages stay the indexed surface.
 *
 * ⚠️ BY VIEW, NOT `/p/` WHOLE. The bare `/p/<identifier>` and its changelog still
 * 308 onto motir.co from this host, and a `Disallow: /p/` would stop a crawler
 * ever following that redirect to the page that renders — the reason `/p/*` was
 * on the allow list before these views existed. `*` is the wildcard the major
 * crawlers honour in a path.
 */
export const VISITOR_SEGMENTS = [
  'approvals',
  'board',
  'consent',
  'enter',
  'items',
  'plans',
  'requested-features',
  'roadmap',
  'runs',
  'tree',
] as const;

/** Every path prefix this application asks crawlers to skip, in served order. */
export function disallowedPaths(): string[] {
  return [
    '/api/',
    ...AUTH_SEGMENTS.map((s) => `/${s}`),
    ...SIGNED_IN_SEGMENTS.map((s) => `/${s}`),
    ...VISITOR_SEGMENTS.map((s) => `/p/*/${s}`),
  ];
}

/**
 * The `/robots.txt` body for a host serving this application at `origin`.
 *
 * `origin` is passed in rather than read here: `lib/baseUrl.ts` owns that
 * precedence for the whole app (MOTIR-2388) and this module is not a second
 * reader of the variable.
 */
export function buildRobots(origin: string): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: disallowedPaths() }],
    // No `sitemap` key — this host serves none. See the module note above.
    host: origin,
  };
}
