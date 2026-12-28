// The edge's ONE call per request (MOTIR-10127): `GET {MOTIR_BASE_URL}/api/public/hosts/{host}`
// with the edge's bearer, parsed into exactly seven outcomes.
//
// The contract (`app/api/public/hosts/[host]/route.ts`) answers five kinds and
// one 404. Only a credentialed `application` answer carries `upstream`, so the
// bearer is what makes a forward possible at all.
//
// What the visitor holds for the app gate rides this same call (MOTIR-13615):
// their gate cookie in `X-Motir-Gate-Pass`, or the admission they came back from
// the door with in `X-Motir-Gate-Admission`. The contract verifies both.
//
// ── FAIL CLOSED ───────────────────────────────────────────────────────────
//
// Every answer this file cannot read with certainty is `not-found`: a 404, any
// other status, a body that is not JSON, an unknown `kind`, an `application`
// with no `upstream`, an origin that is not an `https:` URL, a network error and
// a timeout; so is an `expired_application` with no name, no whole number of
// hours, or no page on Motir's own origin, a `members_only_application` that does
// not say whether the gate applies, and a `gate_admitted` whose cookie cannot be
// set. The origin comes from this answer and ONLY from it — nothing a
// request carries can choose where the edge connects, so a crafted `Host` cannot
// turn it into an open proxy.
//
// `unavailable` is taken from one answer only: a well-formed `https:` upstream
// whose credential this edge cannot present (`aws_sigv4`). That domain resolves
// and its site is live, which is why it is not the 404.
//
// ── NO CACHE ──────────────────────────────────────────────────────────────
//
// Nothing here remembers an answer. A removed domain is answered by the
// contract on the very next request; the contract's own 30-second bound is the
// only staleness in the system, and this file adds none on top.

import { canPresent, type CredentialKind } from './credential.ts';
import { isUsableGateValue, safeGateReturnPath } from './gate.ts';

/** How long one contract call may take before the visitor gets the 404. */
export const CONTRACT_TIMEOUT_MS = 5_000;

export type EdgeOutcome =
  | {
      readonly kind: 'forward';
      readonly origin: URL;
      readonly appRef: string;
      readonly credential: 'origin_secret' | 'none';
    }
  | { readonly kind: 'no-application'; readonly name: string }
  | {
      readonly kind: 'members-only';
      readonly name: string;
      readonly opensAt: string | null;
      /** Whether the member gate stands on this host: a visitor can be let in. */
      readonly gateApplies: boolean;
    }
  | {
      readonly kind: 'gate-admitted';
      /** The signed gate cookie's value, for this host. */
      readonly gateCookie: string;
      /** A path on this host, already made safe. */
      readonly returnPath: string;
    }
  | {
      readonly kind: 'expired-application';
      readonly name: string;
      readonly keptForHours: number;
      /** Motir's page for it, on the contract's own origin. */
      readonly pageUrl: string;
    }
  | { readonly kind: 'unavailable'; readonly name: string }
  | { readonly kind: 'not-found' };

const NOT_FOUND: EdgeOutcome = { kind: 'not-found' };

/** What the visitor presented to the gate, if anything. */
export type GateInput =
  | { readonly kind: 'pass'; readonly value: string }
  | { readonly kind: 'admission'; readonly value: string };

const GATE_HEADERS = {
  pass: 'x-motir-gate-pass',
  admission: 'x-motir-gate-admission',
} as const satisfies Record<GateInput['kind'], string>;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ContractClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  /** Injected, never the global: a test counts the calls a request makes. */
  readonly fetch: FetchLike;
  readonly timeoutMs?: number;
}

/** Resolve one `Host` against the contract. Never throws. */
export function createContractClient(options: ContractClientOptions) {
  const timeoutMs = options.timeoutMs ?? CONTRACT_TIMEOUT_MS;
  return async function resolve(host: string, gate: GateInput | null = null): Promise<EdgeOutcome> {
    let res: Response;
    try {
      res = await options.fetch(`${options.baseUrl}/api/public/hosts/${encodeURIComponent(host)}`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${options.token}`,
          accept: 'application/json',
          ...(gate && { [GATE_HEADERS[gate.kind]]: gate.value }),
        },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch {
      return NOT_FOUND;
    }
    if (res.status !== 200) return NOT_FOUND;
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return NOT_FOUND;
    }
    return parseOutcome(body, options.baseUrl);
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const CREDENTIAL_KINDS: readonly string[] = [
  'origin_secret',
  'aws_sigv4',
  'none',
] satisfies CredentialKind[];

/** An `https:` origin with no userinfo, or null. Its path is never used. */
export function httpsOrigin(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw === '') return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return null;
  return new URL(url.origin);
}

/**
 * A page on Motir's own origin, or null. The origin is the one the contract was
 * asked at, so no answer can send a visitor anywhere but Motir.
 */
export function motirPageUrl(raw: unknown, baseUrl: string): string | null {
  if (typeof raw !== 'string' || raw === '') return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== new URL(baseUrl).origin || url.username || url.password) return null;
  return url.href;
}

/** The contract's answer, read into the edge's seven outcomes. */
export function parseOutcome(body: unknown, baseUrl: string): EdgeOutcome {
  if (!isRecord(body) || !isRecord(body.workspace)) return NOT_FOUND;
  const name = body.workspace.name;
  if (typeof name !== 'string') return NOT_FOUND;

  switch (body.kind) {
    case 'no_application':
      return { kind: 'no-application', name };
    case 'members_only_application':
      if (typeof body.gateApplies !== 'boolean') return NOT_FOUND;
      return {
        kind: 'members-only',
        name,
        opensAt: typeof body.opensAt === 'string' ? body.opensAt : null,
        gateApplies: body.gateApplies,
      };
    case 'gate_admitted':
      if (!isUsableGateValue(body.gateCookie)) return NOT_FOUND;
      return {
        kind: 'gate-admitted',
        gateCookie: body.gateCookie,
        returnPath: safeGateReturnPath(body.returnPath),
      };
    case 'expired_application': {
      const hours = body.keptForHours;
      const pageUrl = motirPageUrl(body.pageUrl, baseUrl);
      if (typeof hours !== 'number' || !Number.isSafeInteger(hours) || hours < 1) return NOT_FOUND;
      if (!pageUrl) return NOT_FOUND;
      return { kind: 'expired-application', name, keptForHours: hours, pageUrl };
    }
    case 'application': {
      const upstream = body.upstream;
      if (!isRecord(upstream)) return NOT_FOUND;
      const origin = httpsOrigin(upstream.origin);
      const credential = upstream.credential;
      const appRef = upstream.appRef;
      if (!origin || typeof appRef !== 'string' || appRef === '') return NOT_FOUND;
      if (typeof credential !== 'string' || !CREDENTIAL_KINDS.includes(credential)) {
        return NOT_FOUND;
      }
      const kind = credential as CredentialKind;
      if (!canPresent(kind)) return { kind: 'unavailable', name };
      return { kind: 'forward', origin, appRef, credential: kind };
    }
    default:
      return NOT_FOUND;
  }
}
