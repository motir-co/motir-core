import { isMotirAiAnswering, readCodeGraph, type RawCodeGraphRead } from '@/lib/ai/motirAiClient';
import {
  MotirAiBadRequestError,
  MotirAiCodeGraphUnavailableError,
  MotirAiConfigError,
  MotirAiError,
  MotirAiTimeoutError,
  MotirAiUnavailableError,
} from '@/lib/ai/errors';
import {
  answeredCommits,
  answerPointOf,
  type CodeGraphAnswerPoint,
} from '@/lib/codeGraph/answerPoint';
import type { CodeContextRepoDTO } from '@/lib/dto/codeContext';
import type {
  CodeGraphCommitDTO,
  CodeGraphDriftDTO,
  CodeGraphReadDTO,
  CodeGraphReadTool,
} from '@/lib/dto/codeGraphRead';
import { codeGraphReadDriftService } from '@/lib/services/codeGraphReadDriftService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectsService } from '@/lib/services/projectsService';
import { resolveCodeContextState } from '@/lib/services/codeContextService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';

// The MCP code-graph READ (Story MOTIR-7858 · Subtask MOTIR-7862) — what
// `code_explore` / `code_search` / `code_grep` call. motir-core holds no graph-read credential
// and cannot mint one (`docs/decisions/code-graph-service.md` item 2 and its
// MOTIR-7860 amendment), so the read itself runs in motir-ai, through the hosted
// planner's OWN executor, behind `POST /v1/code-graph/read`. What stays here is
// everything the route leaves to its caller:
//
//   - the TENANT and the GATE: the key resolves inside the actor's workspace
//     (another tenant's key is the plain not-found), and `ai:plan` — the key the
//     MCP door checks — is asserted before anything else is read;
//   - the REPOSITORY SET: the project's realized set is bound here and sent as
//     `repoRefs`; an agent's `repo` is checked against it in core, so a miss is
//     answered with the set and no round trip;
//   - COMMITS-BEHIND on `not_indexed` / `content_not_indexed`, which motir-ai has
//     no figure for;
//   - the DRIFT on `ok` (MOTIR-10094): for every repository read whose graph trails
//     its default branch, the two commits, the count and the PATHS changed between
//     them — so an absence read off a stale graph is never mistaken for one on the
//     default branch. motir-ai holds no git credential and no head sha;
//   - a read at a `branch` or `commit` (MOTIR-13263) is NOT a default-branch read, so
//     it carries neither of those two facts: both are about the default branch's
//     graph. Its commit is read from the answer (`lib/codeGraph/answerPoint.ts`);
//   - the BOUNDARY'S FAILURES, mapped to `graph_unavailable` with a reason code that
//     names the service that failed — motir-ai or the code graph (MOTIR-12460).
//
// ⚠️ NO RE-RENDERING. `ok.text` is the planner executor's bytes, and the story's
// parity claim (the MCP agent reads what the hosted planner reads) rests on this
// service passing it through untouched. The drift rides BESIDE it, as data; the
// tool appends its note after those bytes, never inside them.

/** Match an agent's `repo` against the set: `owner/name` first, then the bare name. */
function matchRepo(repo: string, repoSet: readonly string[]): string | null {
  const wanted = repo.trim().toLowerCase();
  if (!wanted) return null;
  const full = repoSet.find((r) => r.toLowerCase() === wanted);
  if (full) return full;
  return repoSet.find((r) => r.slice(r.lastIndexOf('/') + 1).toLowerCase() === wanted) ?? null;
}

/**
 * A boundary failure → its reason code; `null` for one that must stay an error.
 *
 * ⚠️ THE REASON NAMES THE SERVICE THAT FAILED (MOTIR-12460). motir-ai WAITS OUT a
 * code-graph outage — up to its read wait, 180 s by default
 * (motir-ai `src/codegraphV2/codegraphV2GraphStore.ts`) — far past this client's
 * 30 s deadline, so a graph outage reached core as a TIMEOUT and read
 * `ai_unreachable` while motir-ai was healthy. A timeout alone cannot tell the two
 * apart, so it is settled by asking motir-ai's static `/health`: it answers ⇒ the
 * read was still waiting on the graph (`codegraph_timeout`); it does not ⇒ motir-ai
 * itself is down (`ai_unreachable`). motir-ai's own 503 `codegraph_unavailable` is
 * named for the graph service at once. Every other unavailability (a refused
 * connection, a 5xx) is motir-ai's and keeps `ai_unreachable`.
 */
async function failureReason(err: unknown): Promise<string | null> {
  // A request motir-ai REJECTED is a bug in what was sent (or a bad agent
  // argument it validated) — the caller must see it, not a soft state.
  if (err instanceof MotirAiBadRequestError) return null;
  if (err instanceof MotirAiConfigError) return 'ai_not_configured';
  if (err instanceof MotirAiCodeGraphUnavailableError) return 'codegraph_unavailable';
  if (err instanceof MotirAiTimeoutError) {
    return (await isMotirAiAnswering()) ? 'codegraph_timeout' : 'ai_unreachable';
  }
  if (err instanceof MotirAiUnavailableError) return 'ai_unreachable';
  if (err instanceof MotirAiError) return 'ai_error';
  return null;
}

/** Every read repository's graph commit, in set order; a repository with no graph is left out. */
function graphCommits(readRepos: readonly CodeContextRepoDTO[]): CodeGraphCommitDTO[] {
  return readRepos.flatMap((r) =>
    r.indexedSha ? [{ repoRef: r.repoRef, indexedSha: r.indexedSha }] : [],
  );
}

/** The branch or commit a refusal names, as the DTO carries it. */
function namedPoint(answer: { branch?: string; commit?: string }): {
  branch?: string;
  commit?: string;
} {
  return {
    ...(answer.branch !== undefined ? { branch: answer.branch } : {}),
    ...(answer.commit !== undefined ? { commit: answer.commit } : {}),
  };
}

function enrich(
  answer: RawCodeGraphRead,
  repos: readonly CodeContextRepoDTO[],
  readRepos: readonly CodeContextRepoDTO[],
  repoSet: readonly string[],
  drift: readonly CodeGraphDriftDTO[],
  at: CodeGraphAnswerPoint | undefined,
): CodeGraphReadDTO {
  switch (answer.state) {
    case 'not_indexed': {
      // The repository may well be indexed: it is the branch or commit that is not held.
      if (answer.reason !== undefined) {
        return {
          state: 'not_indexed',
          repoRef: answer.repoRef,
          ...namedPoint(answer),
          reason: answer.reason,
        };
      }
      const repo = repos.find((r) => r.repoRef.toLowerCase() === answer.repoRef.toLowerCase());
      return {
        state: 'not_indexed',
        repoRef: answer.repoRef,
        indexState: repo?.indexState ?? null,
        commitsBehind: repo?.commitsBehind ?? null,
        refreshFailing: repo?.refreshFailing ?? null,
      };
    }
    case 'content_not_indexed': {
      // Core's facts are the default branch's graph's, so a read elsewhere takes none.
      const repo = at
        ? undefined
        : repos.find((r) => r.repoRef.toLowerCase() === answer.repoRef.toLowerCase());
      return {
        state: 'content_not_indexed',
        repoRef: answer.repoRef,
        indexState: repo?.indexState ?? null,
        commitsBehind: repo?.commitsBehind ?? null,
      };
    }
    // A defence only: core checked the repo first, so this means motir-ai and
    // core disagree about the set — reported with core's set, the one bound.
    case 'repo_not_in_set':
      return { state: 'repo_not_in_set', repo: answer.repoRef, available: [...repoSet] };
    case 'ok': {
      // The graph commits the read covered (MOTIR-10122), from core's own mirror —
      // or, at a branch or commit, from the answer, which alone knows (MOTIR-13263).
      const commits = at ? answeredCommits(answer.text, repoSet) : graphCommits(readRepos);
      // A graph at its head carries no drift fields at all.
      return drift.length > 0
        ? { state: 'ok', text: answer.text, commits, drift: [...drift] }
        : { state: 'ok', text: answer.text, commits };
    }
    case 'graph_unavailable':
      return {
        state: 'graph_unavailable',
        reason: answer.reason,
        ...(answer.repoRef !== undefined ? { repoRef: answer.repoRef } : {}),
        ...namedPoint(answer),
        ...(answer.detail !== undefined ? { detail: answer.detail } : {}),
      };
    case 'no_graph':
    case 'stale_cursor':
    case 'invalid_cursor':
      return { state: answer.state };
    default: {
      // A state motir-ai added later: named verbatim, never guessed at.
      const state = String((answer as { state: unknown }).state);
      return { state: 'graph_unavailable', reason: `unknown_state:${state}` };
    }
  }
}

export interface CodeGraphReadArgs {
  /** `code_explore` (an exact symbol name) / `code_search` (a partial name or path words). */
  query?: string;
  /**
   * `code_callers` / `code_callees` (MOTIR-12411): the node id to walk one hop from;
   * `code_explore` (MOTIR-12445): the one node to explore, instead of `query`.
   */
  nodeId?: string;
  /** `code_grep` (MOTIR-10066): the text or RE2 pattern searched for in file contents. */
  pattern?: string;
  regex?: boolean;
  caseInsensitive?: boolean;
  /** `code_grep`: a path prefix the search is limited to. */
  path?: string;
  repo?: string;
  cursor?: string;
  limit?: number;
  /** Read at this branch instead of the default branch (MOTIR-13263); never with `commit`. */
  branch?: string;
  /** Read at this commit instead of the default branch (MOTIR-13263); never with `branch`. */
  commit?: string;
}

/**
 * The node id a traversal sends. A bare id with `repo` given is qualified with that
 * repository (`<owner/name>::<id>`, the form explore and search print on a project
 * with several repositories); an id that is already qualified is sent as given, so
 * the executor answers for the repository it names.
 */
function nodeIdFor(nodeId: string, repoFilter: string[] | undefined): string {
  return repoFilter && !nodeId.includes('::') ? `${repoFilter[0]}::${nodeId}` : nodeId;
}

export const codeGraphReadService = {
  async read(
    tool: CodeGraphReadTool,
    projectKey: string,
    args: CodeGraphReadArgs,
    ctx: ServiceContext,
  ): Promise<CodeGraphReadDTO> {
    const project = await projectsService.getByKey(projectKey, ctx);
    await projectAccessService.assertPermission(project.id, ctx, 'ai:plan');

    // The ungated join `getPlanningCodeHealth` uses — legal because the gate ran.
    const { repos } = await resolveCodeContextState(project.id, ctx);
    if (repos.length === 0) return { state: 'no_repositories' };
    const repoSet = repos.map((r) => r.repoRef);

    let repoFilter: string[] | undefined;
    if (args.repo !== undefined) {
      const matched = matchRepo(args.repo, repoSet);
      if (!matched) return { state: 'repo_not_in_set', repo: args.repo, available: repoSet };
      repoFilter = [matched];
    }

    // The drift is asked IN PARALLEL with the read, so a host compare adds no
    // latency the read does not already spend; it never rejects (the service
    // reports a failed compare as data), and it is used only on an `ok` answer.
    const readRepos = repoFilter ? repos.filter((r) => repoFilter.includes(r.repoRef)) : repos;
    // A read at a branch or commit asks for none: the drift is the default branch's.
    const at = answerPointOf(args);
    const driftRead = at
      ? Promise.resolve<CodeGraphDriftDTO[]>([])
      : codeGraphReadDriftService
          .forRead(
            project.id,
            readRepos,
            tool === 'code_grep'
              ? {
                  text: args.pattern ?? '',
                  ...(args.path !== undefined ? { pathPrefix: args.path } : {}),
                }
              : { text: args.query ?? '' },
            ctx,
          )
          .catch((err: unknown): CodeGraphDriftDTO[] => {
            console.error('[codeGraphRead] drift not read; the answer goes out without it', {
              err,
            });
            return [];
          });

    let answer: RawCodeGraphRead | undefined;
    let failure: unknown;
    try {
      answer = await readCodeGraph({
        coreWorkspaceId: ctx.workspaceId,
        coreProjectId: project.id,
        tool,
        repoRefs: repoSet,
        args: {
          ...(args.query !== undefined ? { query: args.query } : {}),
          ...(args.nodeId !== undefined ? { nodeId: nodeIdFor(args.nodeId, repoFilter) } : {}),
          ...(args.pattern !== undefined ? { pattern: args.pattern } : {}),
          ...(args.regex !== undefined ? { regex: args.regex } : {}),
          ...(args.caseInsensitive !== undefined ? { caseInsensitive: args.caseInsensitive } : {}),
          ...(args.path !== undefined ? { path: args.path } : {}),
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
          // A read from a node id (a traversal, or explore by id) reads the ONE repository
          // its id names, so `repo` qualifies a bare id instead of narrowing a search.
          ...(repoFilter && args.nodeId === undefined ? { repos: repoFilter } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...at,
        },
      });
    } catch (err) {
      failure = err;
    }
    // ⚠️ SETTLED ON EVERY PATH, not only the `ok` one: a drift left running after the
    // answer goes out is database and host work nobody awaits.
    const drift = await driftRead;
    if (answer === undefined) {
      const reason = await failureReason(failure);
      if (reason === null) throw failure;
      return { state: 'graph_unavailable', reason };
    }
    return enrich(answer, repos, readRepos, repoSet, answer.state === 'ok' ? drift : [], at);
  },
};
