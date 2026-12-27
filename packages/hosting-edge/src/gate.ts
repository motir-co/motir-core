// THE APP GATE'S EDGE HALF (MOTIR-13615), as pure functions: the names, the
// visitor's cookies, the return path, the door's address and the one `Set-Cookie`
// the edge writes. The edge signs nothing and verifies nothing — the host contract
// does both — so no key and no tenant domain appears here.
//
// It mirrors `lib/preview/gate.ts` and is not an import of it: this package has no
// dependencies, and the image runs its TypeScript directly.

/** The gate cookie. `__Host-` makes the browser refuse it unless it is Secure,
 *  Path=/ and carries no Domain, so a neighbouring app cannot plant one. */
export const GATE_COOKIE_NAME = '__Host-motir-gate';
/** Where an admission is consumed, on the app's own host. */
export const APP_AUTH_PATH = '/__motir/app-auth';
/** The gate's door, on the contract's own origin. */
export const APP_ACCESS_PATH = '/app-access';

/** Eight hours, `lib/preview/gate.ts`'s cookie lifetime. The expiry signed inside
 *  the value is the contract's to enforce. */
const GATE_COOKIE_MAX_AGE_SECONDS = 28_800;

/** RFC 6265's `cookie-octet`, one or more: no `;`, whitespace, control character,
 *  quote, comma or backslash, so a value can split neither a cookie nor a header. */
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;

/** Whether a value can be written into a header or a cookie as it is. */
export function isUsableGateValue(value: unknown): value is string {
  return typeof value === 'string' && COOKIE_VALUE.test(value);
}

const nameOf = (pair: string): string => pair.split('=', 1)[0]!.trim();

/** The visitor's gate cookie from their `Cookie` header, or null. */
export function gateCookieOf(header: string | undefined): string | null {
  const pair = header?.split(';').find((part) => nameOf(part) === GATE_COOKIE_NAME);
  if (!pair) return null;
  const value = pair.slice(pair.indexOf('=') + 1).trim();
  return pair.includes('=') && isUsableGateValue(value) ? value : null;
}

/** The admission an address carries in `token`, or null. */
export function admissionOf(requestUrl: string): string | null {
  const query = requestUrl.indexOf('?');
  if (query === -1) return null;
  const token = new URLSearchParams(requestUrl.slice(query + 1)).get('token');
  return isUsableGateValue(token) ? token : null;
}

/** Whether a cookie is Motir's own: the gate's, or its sign-in's. */
function isMotirCookie(name: string): boolean {
  return (
    name === GATE_COOKIE_NAME || name.replace(/^__(?:Secure|Host)-/, '').startsWith('better-auth.')
  );
}

/** A `Cookie` header without Motir's cookies, or null when none is left. One that
 *  carries none of them is returned exactly as sent. */
export function withoutMotirCookies(header: string): string | null {
  const parts = header.split(';').filter((part) => part.trim() !== '');
  const kept = parts.filter((part) => !isMotirCookie(nameOf(part)));
  if (kept.length === 0) return null;
  if (kept.length === parts.length) return header;
  return kept.map((part) => part.trim()).join('; ');
}

/** `raw` with its percent-escapes resolved, so `%252F` is seen for the slash it
 *  becomes; null when it is not decodable. */
function decoded(raw: string): string | null {
  let value = raw;
  for (let i = 0; i < 3; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(value);
    } catch {
      return null;
    }
    if (next === value) break;
    value = next;
  }
  return value;
}

/**
 * The path a visitor is sent back to on the app's host, or `/`. Only ever a path: an
 * absolute URL, `//host`, a backslash (browsers read it as a slash), a control
 * character, or any of those spelled with percent-escapes falls back to the root.
 */
export function safeGateReturnPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 2048 || !raw.startsWith('/')) return '/';
  const plain = decoded(raw);

  if (!plain || plain.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(plain)) return '/';
  try {
    const resolved = new URL(raw, 'https://app.invalid');
    if (resolved.origin !== 'https://app.invalid') return '/';
    // Resolving can itself make `//host` (`/.//host`), so the result is checked too.
    if (resolved.pathname.startsWith('//')) return '/';
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return '/';
  }
}

/** The door's address for a visitor of `host` who asked for `path`. */
export function appAccessUrl(baseUrl: string, host: string, path: string): string {
  const url = new URL(APP_ACCESS_PATH, baseUrl);
  url.searchParams.set('host', host);
  url.searchParams.set('return', safeGateReturnPath(path));
  return url.href;
}

/** The `Set-Cookie` value for a gate-pass, or null when the value is unusable. No
 *  `Domain`, ever: `__Host-` forbids it. */
export function gateCookieHeader(value: string): string | null {
  if (!isUsableGateValue(value)) return null;
  return `${GATE_COOKIE_NAME}=${value}; Max-Age=${GATE_COOKIE_MAX_AGE_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}
