// WHO MAY OPEN AN APPLICATION, as the host contract reads it — Story MOTIR-4533
// · MOTIR-9819 · MOTIR-12966.
//
// The member gate (MOTIR-5779) is bound to the `motir.site` host: its sign-in
// handshake returns there and its `__Host-` cookie is set there. A customer
// domain is a second door to the same application, and neither decision
// (MOTIR-9790, MOTIR-9521 "What this does NOT decide") records the gate on a
// customer host. So a members-only application is REFUSED on one: the contract
// answers `members_only_application`, never the application.
//
// The setting is stored on the application (`hosted_application.access`,
// MOTIR-12966), `members_only` until a project administrator makes it `public`.
//
// ⚠️ FAIL CLOSED. Whenever the stored value is absent or not one this file knows,
// the application is members only. Only an explicit `public` opens a customer
// host.

export const APPLICATION_ACCESS_VALUES = ['members_only', 'public'] as const;

export type ApplicationAccess = (typeof APPLICATION_ACCESS_VALUES)[number];

/** The access an application's stored setting grants, failing closed. */
export function applicationAccessOf(stored: unknown): ApplicationAccess {
  return stored === 'public' ? 'public' : 'members_only';
}

/** A request's access value, or null when it is not one of the two. Unlike
 *  `applicationAccessOf` this never defaults: a write refuses what it does not
 *  know rather than storing the safe value in its place. */
export function parseApplicationAccess(value: unknown): ApplicationAccess | null {
  return (APPLICATION_ACCESS_VALUES as readonly unknown[]).includes(value)
    ? (value as ApplicationAccess)
    : null;
}
