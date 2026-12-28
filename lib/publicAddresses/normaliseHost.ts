// Pure, so the host contract and the app gate read a host the same way (MOTIR-13613).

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
