import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import {
  CODE_GRAPH_SOURCE_DOOR_PATH,
  verifySourceDoorToken,
  type SourceDoorClaims,
} from '@/lib/codeGraph/sourceDoor';
import { INDEX_AI_URL, INDEX_SERVICE_TOKEN, stubAppCredentials } from './indexFleet';

// THE INDEX HANDOFF'S WORLD (MOTIR-11883). Both index jobs hand the index to
// motir-ai and poll its status route, so this world stubs exactly two hosts at the
// HTTP boundary — motir-ai and GitHub — and records every request each received:
//
//   motir-ai  POST /v1/credits/index-check       the index allowance
//             POST /v1/code-graph/index-handoff  recorded; answers `handoff`
//             GET  /v1/code-graph/index-status   answers the next `statuses` entry
//             GET  /v1/code-audit                "already audited" (a neutral first audit)
//   GitHub    /access_tokens                     an installation token
//             /commits/<ref>                     the live head, `handoffWorld.head`
//             /compare/<base>...<head>           `handoffWorld.compare` (MOTIR-11887)
//             /pulls/<number>                    `handoffWorld.pullRequest` (MOTIR-12257)
//             /tarball/<ref>                     a 302 to a URL carrying `SOURCE_URL_SENTINEL`
//
// Since MOTIR-12694 the handoff does not carry GitHub's link: GitHub's archive link
// lives about five minutes, and motir-codegraph downloads when a worker claims the
// job. The handoff carries Motir's source door instead (`sourceDoorFor`), which
// resolves a fresh GitHub link at each download. The tarball is still asked once at
// the handoff, as a preflight, so `tarballRefs` keeps its meaning.
//
// Any other request throws, so a call to the container path (a credential mint, a
// verdict read) fails the suite by name rather than passing quietly.

/** The live default-branch head GitHub answers. */
export const HANDOFF_HEAD = 'c0ffee'.padEnd(40, '1');
/** A different, older commit. */
export const HANDOFF_OLDER = 'beef'.padEnd(40, '2');
/** Planted in every minted source URL; the secrecy guards search for it. */
export const SOURCE_URL_SENTINEL = `sentinel-${randomUUID()}`;

/** The pre-signed URL GitHub's 302 names for `ref`. */
export function presignedUrlFor(ref: string): string {
  return `https://codeload.github.com/moooon/motir-core/legacy.tar.gz/${ref}?token=${SOURCE_URL_SENTINEL}`;
}

/** The path every handed source door carries; the secrecy guards search for it too. */
export const SOURCE_DOOR_MARK = `${CODE_GRAPH_SOURCE_DOOR_PATH}/`;

/** The claims a handed source door carries, or null when `url` is no valid door. */
export function sourceDoorClaims(url: unknown): SourceDoorClaims | null {
  if (typeof url !== 'string') return null;
  const at = url.indexOf(SOURCE_DOOR_MARK);
  if (at < 0) return null;
  const verdict = verifySourceDoorToken(url.slice(at + SOURCE_DOOR_MARK.length));
  return verdict.ok ? verdict.claims : null;
}

/** Matches the source door handed for `ref` of `repoRef` (`owner/name`). */
export function sourceDoorFor(ref: string, repoRef = 'moooon/motir-core'): unknown {
  return expect.toSatisfy((url: unknown) => {
    const claims = sourceDoorClaims(url);
    return claims?.commit === ref && `${claims.owner}/${claims.name}` === repoRef;
  }, `the source door for ${repoRef}@${ref}`);
}

/** True when `text` carries a source credential: GitHub's link or Motir's door. */
export function carriesSourceCredential(text: string): boolean {
  return text.includes(SOURCE_URL_SENTINEL) || text.includes(SOURCE_DOOR_MARK);
}

type StatusAnswer = Record<string, unknown>;

export const handoffWorld: {
  allowanceOutcome: string;
  /** The head `/commits/<ref>` answers; `HANDOFF_HEAD` unless a case moves it. */
  head: string;
  /** What the handoff answers: accepted, the registration retry, a refusal, or the
   *  settled refusal of a branch with no open pull request (MOTIR-13712). */
  handoff: 'accepted' | 'rate_limited' | 'refused' | 'no_open_pull_request';
  /** Answered in order; the last entry repeats. */
  statuses: StatusAnswer[];
  handoffs: Record<string, unknown>[];
  jobIds: string[];
  statusReads: { coreOrganizationId: string | null; repoRef: string | null }[];
  tarballRefs: string[];
  headReads: string[];
  aiPaths: string[];
  /**
   * What GitHub's comparison answers (MOTIR-11887): the files it lists, or a
   * status it refuses with. `null` (the default) throws, so a case that never
   * expected a comparison fails by name if one is asked.
   */
  compare: { files: GithubCompareFile[] } | { status: number } | null;
  /**
   * The default branch's commits, oldest first (MOTIR-13501). When both sides of a
   * comparison are in it, GitHub's `ahead_by` / `behind_by` are answered from it, so a
   * case can say which of two commits is the newer one.
   */
  history: string[];
  /** Every comparison asked, as `base...head`. */
  compareReads: string[];
  /**
   * What GitHub's single pull-request read answers (MOTIR-12257): the pull request
   * object, or a status. `null` (the default) throws, so a case that never expected
   * a live read fails by name if one is asked.
   */
  pullRequest: Record<string, unknown> | { status: number } | null;
  /** Every pull-request number read. */
  pullRequestReads: number[];
} = {
  allowanceOutcome: 'ok',
  head: HANDOFF_HEAD,
  handoff: 'accepted',
  statuses: [],
  handoffs: [],
  jobIds: [],
  statusReads: [],
  tarballRefs: [],
  headReads: [],
  aiPaths: [],
  compare: null,
  history: [],
  compareReads: [],
  pullRequest: null,
  pullRequestReads: [],
};

/** One `files[]` entry of GitHub's compare answer — names only. */
export interface GithubCompareFile {
  filename: string;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  previous_filename?: string;
}

/** A status answer: the four fields, every one null unless given. */
export function statusAnswer(fields: Partial<Record<string, unknown>> = {}): StatusAnswer {
  return {
    state: 'not_indexed',
    indexedCommit: null,
    inProgressJob: null,
    lastFailure: null,
    ...fields,
  };
}

/** Published at `commit`, at `when` (a fixed past instant unless given). */
export const publishedAt = (commit: string, when = '2026-11-22T10:00:00.000Z'): StatusAnswer =>
  statusAnswer({
    state: 'indexed',
    indexedCommit: { commit, publishedAt: when },
  });

/** A job for `commit` still waiting in the service's queue. */
export const queuedAt = (commit: string): StatusAnswer =>
  statusAnswer({
    inProgressJob: {
      jobId: randomUUID(),
      kind: 'first_index',
      commit,
      ref: 'main',
      state: 'queued',
      enqueuedAt: '2026-11-22T10:00:00.000Z',
      startedAt: null,
    },
  });

/** A job for `commit` still running, since `startedAt`. */
export const runningAt = (commit: string, startedAt = '2026-11-22T10:00:01.000Z'): StatusAnswer =>
  statusAnswer({
    inProgressJob: {
      jobId: randomUUID(),
      kind: 'first_index',
      commit,
      ref: 'main',
      state: 'running',
      enqueuedAt: '2026-11-22T10:00:00.000Z',
      startedAt,
    },
  });

/**
 * A MAINTENANCE job of the repository — a `release`, an `ingest_scip_upload`, … —
 * as the service shows it in `inProgressJob`: it names no commit and no ref
 * (motir-codegraph `docs/api-contract.md` § `inProgressJob`). Production keeps one
 * queued on a busy repository for days (MOTIR-13074).
 */
export const maintenanceAt = (
  kind = 'release',
  state: 'queued' | 'running' = 'queued',
): StatusAnswer =>
  statusAnswer({
    inProgressJob: {
      jobId: randomUUID(),
      kind,
      commit: null,
      ref: null,
      state,
      enqueuedAt: '2026-11-20T10:00:00.000Z',
      startedAt: state === 'running' ? '2026-11-20T10:00:01.000Z' : null,
    },
  });

/**
 * The last failure, at `commit`. `when` defaults to a minute after the moment the
 * answer is built, so a failure staged before a run reads as that run's own: a run
 * counts a failure only when it came after its handoff.
 */
export const failedAt = (
  commit: string,
  reason: string,
  message: string,
  when: string = new Date(Date.now() + 60_000).toISOString(),
): StatusAnswer =>
  statusAnswer({
    lastFailure: {
      reason,
      commit,
      kind: 'first_index',
      message,
      failedAt: when,
    },
  });

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function allowanceVerdict(outcome: string): unknown {
  return {
    outcome,
    mayIndex: !outcome.startsWith('hard_stop_'),
    window: '2026-11',
    grantedCredits: 400,
    consumedCredits: 0,
    attributedCredits: 0,
  };
}

/**
 * Every motir-ai path the handoff world answers; any other path throws
 * `unexpected motir-ai request`. A suite asserting that a run touched nothing
 * else asserts its `aiPaths` are all in this list.
 */
export const HANDOFF_AI_PATHS: readonly string[] = [
  '/v1/credits/index-check',
  '/v1/code-graph/index-handoff',
  '/v1/code-graph/index-status',
  '/v1/code-audit',
];

/** Install the world. Call in `beforeEach`; `vi.unstubAllGlobals` removes it. */
export function stubIndexHandoff(): void {
  handoffWorld.allowanceOutcome = 'ok';
  handoffWorld.head = HANDOFF_HEAD;
  handoffWorld.handoff = 'accepted';
  handoffWorld.statuses = [publishedAt(HANDOFF_HEAD)];
  handoffWorld.handoffs = [];
  handoffWorld.jobIds = [];
  handoffWorld.statusReads = [];
  handoffWorld.tarballRefs = [];
  handoffWorld.headReads = [];
  handoffWorld.aiPaths = [];
  handoffWorld.compare = null;
  handoffWorld.history = [];
  handoffWorld.compareReads = [];
  handoffWorld.pullRequest = null;
  handoffWorld.pullRequestReads = [];
  stubAppCredentials();
  vi.stubEnv('MOTIR_AI_URL', INDEX_AI_URL);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', INDEX_SERVICE_TOKEN);

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      const parsed = new URL(String(url));
      if (parsed.host === new URL(INDEX_AI_URL).host) {
        handoffWorld.aiPaths.push(parsed.pathname);
        if (parsed.pathname === '/v1/credits/index-check') {
          return json(200, allowanceVerdict(handoffWorld.allowanceOutcome));
        }
        if (parsed.pathname === '/v1/code-graph/index-handoff') {
          handoffWorld.handoffs.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          if (handoffWorld.handoff === 'rate_limited') {
            return json(429, { code: 'rate_limited', status: 429, title: 'retry shortly' });
          }
          if (handoffWorld.handoff === 'no_open_pull_request') {
            return json(409, {
              code: 'codegraph_no_open_pull_request',
              status: 409,
              title: 'No open pull request',
            });
          }
          if (handoffWorld.handoff === 'refused') {
            return json(500, {
              code: 'ai_job_failed',
              status: 500,
              title: 'refused',
              detail: 'code-graph service refused the index call: unavailable',
            });
          }
          const jobId = randomUUID();
          handoffWorld.jobIds.push(jobId);
          return json(202, { jobId });
        }
        if (parsed.pathname === '/v1/code-graph/index-status') {
          handoffWorld.statusReads.push({
            coreOrganizationId: parsed.searchParams.get('coreOrganizationId'),
            repoRef: parsed.searchParams.get('repoRef'),
          });
          const index = Math.min(handoffWorld.statusReads.length, handoffWorld.statuses.length) - 1;
          return json(200, handoffWorld.statuses[index]);
        }
        if (parsed.pathname === '/v1/code-audit') {
          return json(200, {
            audit: {
              id: 'audit_fixture',
              healthSummary: {},
              codeGraphRef: 'cg_fixture',
              repoKey: 'moooon/motir-core',
              createdAt: new Date(0).toISOString(),
            },
            findings: [],
            total: 0,
            nextOffset: null,
          });
        }
        throw new Error(`unexpected motir-ai request ${parsed.pathname}`);
      }
      if (parsed.pathname.endsWith('/access_tokens')) {
        return json(201, {
          token: 'ghs_installation_token',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      const commits = /\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)$/.exec(parsed.pathname);
      if (commits) {
        handoffWorld.headReads.push(decodeURIComponent(commits[1]!));
        return new Response(handoffWorld.head, { status: 200 });
      }
      const compare = /\/repos\/[^/]+\/[^/]+\/compare\/([^/]+)$/.exec(parsed.pathname);
      if (compare) {
        handoffWorld.compareReads.push(decodeURIComponent(compare[1]!));
        const [base, head] = decodeURIComponent(compare[1]!)
          .split('...')
          .map((sha) => handoffWorld.history.indexOf(sha)) as [number, number];
        if (base >= 0 && head >= 0) {
          return json(200, {
            ahead_by: Math.max(0, head - base),
            behind_by: Math.max(0, base - head),
            files: [],
            commits: [],
          });
        }
        const answer = handoffWorld.compare;
        if (answer === null) throw new Error(`unexpected comparison ${parsed.pathname}`);
        if ('status' in answer) return json(answer.status, { message: 'Server Error' });
        return json(200, { files: answer.files, commits: [] });
      }
      const pull = /\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(parsed.pathname);
      if (pull) {
        handoffWorld.pullRequestReads.push(Number(pull[1]));
        const answer = handoffWorld.pullRequest;
        if (answer === null) throw new Error(`unexpected pull-request read ${parsed.pathname}`);
        if ('status' in answer && typeof answer['status'] === 'number' && !('head' in answer)) {
          return json(answer.status, { message: 'Not Found' });
        }
        return json(200, answer);
      }
      const tarball = /\/repos\/[^/]+\/[^/]+\/tarball\/([^/]+)$/.exec(parsed.pathname);
      if (tarball) {
        const ref = decodeURIComponent(tarball[1]!);
        handoffWorld.tarballRefs.push(ref);
        return new Response(null, { status: 302, headers: { location: presignedUrlFor(ref) } });
      }
      throw new Error(`unexpected fetch to ${parsed.href}`);
    }),
  );
}

/**
 * A pull request as GitHub's single read returns it — open, head in the base
 * repository unless a case says otherwise. `repoId` is both repositories' id.
 */
export function livePullRequest(
  opts: {
    number?: number;
    state?: 'open' | 'closed';
    draft?: boolean;
    headRef?: string;
    headSha?: string;
    repoId?: number | string;
    headRepoId?: number | string | null;
    draft?: boolean;
    updatedAt?: string | null;
  } = {},
): Record<string, unknown> {
  const repoId = opts.repoId ?? 1;
  return {
    number: opts.number ?? 7,
    state: opts.state ?? 'open',
    draft: opts.draft ?? false,
    updated_at: opts.updatedAt === undefined ? '2026-12-01T09:00:00Z' : opts.updatedAt,
    head: {
      ref: opts.headRef ?? 'feature-x',
      sha: opts.headSha ?? HANDOFF_HEAD,
      repo: opts.headRepoId === null ? null : { id: opts.headRepoId ?? repoId },
    },
    base: { ref: 'main', repo: { id: repoId } },
  };
}
