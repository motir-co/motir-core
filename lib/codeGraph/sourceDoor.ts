import { createHmac, timingSafeEqual } from 'node:crypto';
import { resolveBaseUrlTrimmed } from '@/lib/baseUrl';
import { getGitProvider, requireRepoTarballUrlResolver } from '@/lib/git';
import type { GitProviderId } from '@/lib/git/types';

// THE CODE-GRAPH SOURCE DOOR (MOTIR-12694).
//
// motir-codegraph downloads a commit's source from the URL a handoff gives it,
// and it downloads WHEN A WORKER CLAIMS THE JOB — however long the job waited in
// the queue. The handoff used to give it the host's pre-signed archive link
// itself, and that link is short-lived: on 2026-12-08 every push that waited
// more than about five minutes failed `fetch_failed` with a 404, and two commits
// on `main` were never indexed.
//
// So the handoff no longer hands over the host's link. It hands over THIS
// address: `<app>/api/code-graph/source/<token>`, where the token is a signed,
// self-contained claim naming ONE repository at ONE commit. Each GET of it
// resolves the host's archive link at that moment and answers a 302 to it
// (`codeGraphSourceDoorService`), so the link the worker follows is always
// seconds old.
//
// What the code graph is given is still the least privilege §10 of
// `docs/decisions/code-graph-index-fleet.md` asks for: no host credential, and an
// address that reaches only that repository at that commit. The installation
// token never leaves this process — the door mints it, asks for the redirect and
// keeps it. The difference from the host's link is the lifetime: the door lives
// {@link CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS}, long enough to outlast a busy
// queue, and the code graph holds the address only while its job is queued or
// running (its job row clears `fetch_url` at every end).
//
// ⚠️ THE ADDRESS IS A BEARER SECRET, like the link it replaces: it is never
// logged, never memoized by a job step and never put in an error message.
//
// Token format: `<payload>.<signature>`, both base64url without padding. The
// payload is the UTF-8 JSON of {@link SourceDoorClaims}; the signature is
// HMAC-SHA256 over `<CONTEXT>.<payload>` keyed by `BETTER_AUTH_SECRET`, the
// app's signing secret, with a domain-separation context so it can never verify
// as any other token the app signs (the `lib/github/installState.ts` pattern).

const CONTEXT = 'code-graph-source-door.v1';

/** The path the door is served at; the token is its last segment. */
export const CODE_GRAPH_SOURCE_DOOR_PATH = '/api/code-graph/source';

/**
 * How long a door address verifies, in seconds: 24 hours.
 *
 * The host's own link lives about five minutes, and the card's bar is a push
 * that waited thirty. A day covers a queue that backs up for hours — a fleet
 * outage overnight — without the commit being lost, while a leaked address
 * still dies on its own. Longer buys nothing: the code graph clears the address
 * once its job ends, and a job that waited longer than a day has been
 * superseded by the next push or refresh of the repository.
 */
export const CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS = 24 * 60 * 60;

/** The claims a door token carries: one repository, one commit, an expiry. */
export interface SourceDoorClaims {
  /** The git host. */
  provider: GitProviderId;
  /** The host installation the archive link is minted through. */
  installationId: string;
  owner: string;
  name: string;
  /** The commit — 40 lowercase hex. A token never names a branch. */
  commit: string;
  /** Expiry, whole seconds since the Unix epoch. */
  exp: number;
}

/** What the door is minted for: everything in the claims but the expiry. */
export type SourceDoorTarget = Omit<SourceDoorClaims, 'exp'>;

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const PROVIDERS: readonly GitProviderId[] = ['github', 'gitlab'];

/** Why a token does not open the door. */
export type SourceDoorVerdict =
  | { ok: true; claims: SourceDoorClaims }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' };

function signingKey(): string {
  const secret = process.env['BETTER_AUTH_SECRET'];
  if (!secret) {
    throw new Error('BETTER_AUTH_SECRET is not set (required to sign code-graph source doors)');
  }
  return secret;
}

function sign(payload: string): Buffer {
  return createHmac('sha256', signingKey()).update(`${CONTEXT}.${payload}`).digest();
}

/** Sign `target` into a token that expires {@link CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS} from `now`. */
export function signSourceDoorToken(target: SourceDoorTarget, now: Date = new Date()): string {
  if (!COMMIT_SHA.test(target.commit)) {
    // A branch name here would serve whatever the branch heads at download time,
    // not the commit the handoff named.
    throw new Error('a code-graph source door is minted for a 40-hex commit, never a ref');
  }
  // Fixed key order, so one target and one instant always sign the same bytes.
  const claims: SourceDoorClaims = {
    provider: target.provider,
    installationId: target.installationId,
    owner: target.owner,
    name: target.name,
    commit: target.commit,
    exp: Math.floor(now.getTime() / 1000) + CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS,
  };
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${payload}.${sign(payload).toString('base64url')}`;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** The claims, shape-checked, or null. */
function claimsOf(value: unknown): SourceDoorClaims | null {
  if (typeof value !== 'object' || value === null) return null;
  const c = value as Record<string, unknown>;
  const provider = PROVIDERS.find((p) => p === c['provider']);
  if (
    provider === undefined ||
    !nonEmpty(c['installationId']) ||
    !nonEmpty(c['owner']) ||
    !nonEmpty(c['name']) ||
    typeof c['commit'] !== 'string' ||
    !COMMIT_SHA.test(c['commit']) ||
    typeof c['exp'] !== 'number' ||
    !Number.isInteger(c['exp'])
  ) {
    return null;
  }
  return {
    provider,
    installationId: c['installationId'],
    owner: c['owner'],
    name: c['name'],
    commit: c['commit'],
    exp: c['exp'],
  };
}

function decodePayload(payload: string): unknown {
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** Verify a token's signature, shape and expiry — and say which failed. */
export function verifySourceDoorToken(token: string, now: Date = new Date()): SourceDoorVerdict {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return { ok: false, reason: 'malformed' };
  const payload = token.slice(0, dot);
  const provided = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = sign(payload);
  // Constant time, and only over equal lengths (`timingSafeEqual` throws otherwise).
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false, reason: 'bad_signature' };
  }
  const claims = claimsOf(decodePayload(payload));
  if (claims === null) return { ok: false, reason: 'malformed' };
  if (claims.exp <= Math.floor(now.getTime() / 1000)) return { ok: false, reason: 'expired' };
  return { ok: true, claims };
}

/** The door's absolute address for `target`, on this app's own origin. */
export function sourceDoorUrl(target: SourceDoorTarget, now: Date = new Date()): string {
  return `${resolveBaseUrlTrimmed()}${CODE_GRAPH_SOURCE_DOOR_PATH}/${signSourceDoorToken(target, now)}`;
}

/**
 * The source URL a code-graph handoff carries for `target` (MOTIR-12694).
 *
 * It resolves the host's archive link ONCE first and discards it. That is the
 * handoff's preflight, and it is kept on purpose: a host that cannot serve the
 * repository at that commit — no tarball capability, a lost installation, a
 * commit the host does not have — fails the CORE run here, with the host's typed
 * error and its status, instead of failing the code graph's job minutes later
 * behind the door's bare 404. What the handoff carries is the door, which the
 * worker resolves again when it actually downloads.
 */
export async function codeGraphHandoffSourceUrl(target: SourceDoorTarget): Promise<string> {
  await requireRepoTarballUrlResolver(getGitProvider(target.provider))(
    target.installationId,
    target.owner,
    target.name,
    target.commit,
  );
  return sourceDoorUrl(target);
}
