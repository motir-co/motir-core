import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  CodeGraphCommitDTO,
  CodeGraphDriftDTO,
  CodeGraphReadDTO,
  CodeGraphReadTool,
} from '@/lib/dto/codeGraphRead';
import { codeGraphReadService, type CodeGraphReadArgs } from '@/lib/services/codeGraphReadService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import type { McpContextResolver } from '../context';
import { toToolError, toolError, toolOk } from '../toolResult';
import { exempt } from '../payloads/define';
import { projectKeyField } from './sprintRef';

// `code_explore` and `code_search` (Story MOTIR-7858 · Subtask MOTIR-7862) — the
// hosted code graph, for an agent planning over the MCP. Each is a thin adapter
// over `codeGraphReadService.read`, which runs the hosted planner's OWN executor
// in motir-ai: an `ok` answer's text is those bytes, verbatim — the *page k of N*
// line, the cursor and the pending footer included — so this agent reads what the
// hosted planner reads for the same query, repository set and graph commit.
//
// Every other answer is a NAMED state with one sentence saying what to do next.
// Only the door's refusals (no `ai:plan`; project not found) are errors.
//
// `code_grep` (MOTIR-10066) is the third: a search of the indexed FILE CONTENTS —
// string literals, comments, function bodies and files that are not code — which
// the symbol index behind the other two cannot answer. Same door, same states,
// plus `content_not_indexed` for a graph built before contents were stored.
//
// `code_callers` / `code_callees` (MOTIR-12411) walk ONE hop from a node id that
// explore printed. Explore answers the symbol's DEFINITIONS only — name, kind, file,
// lines and id, no callers, callees or edges (MOTIR-12623) — so an agent that needs
// what calls a symbol, or what it calls, picks an id and calls these, exactly as the
// hosted planner does. They answer 10 per page by default. Same door, same states.
//
// The order every description tells (MOTIR-12445, MOTIR-12623), the hosted
// planner's own: find the real name with `code_grep`, explore it by that EXACT name
// (case-sensitive) or by a node id for its definitions and their ids, call callers /
// callees by id only when the question needs them, and reach for `code_search` only
// as the slow fallback for a partial name or a file by the words of its path.

export const CODE_EXPLORE_TOOL_NAME = 'code_explore';
export const CODE_SEARCH_TOOL_NAME = 'code_search';
export const CODE_GREP_TOOL_NAME = 'code_grep';
export const CODE_CALLERS_TOOL_NAME = 'code_callers';
export const CODE_CALLEES_TOOL_NAME = 'code_callees';

/** The words a node id is described by, wherever a tool takes one. */
const NODE_ID_SOURCE =
  'the `id=` that `code_explore` printed for a name found with `code_grep` (or that an earlier ' +
  '`code_callers` / `code_callees` call printed), passed exactly as printed (on a project with ' +
  'several repositories it is repo-qualified, `<repo>::<id>`). An id from `code_search`, the ' +
  'fallback, is accepted too.';
const exploreQueryField = z
  .string()
  .min(1)
  .optional()
  .describe(
    'The symbol’s EXACT name, case-sensitive, as `code_grep` found it in the source (e.g. ' +
      '"RepoService"). Not a phrase, a concept or a fragment. Pass exactly one of `query` and ' +
      '`nodeId`.',
  );
const exploreNodeIdField = z
  .string()
  .min(1)
  .optional()
  .describe(
    `OR the node whose definition to answer: ${NODE_ID_SOURCE} Pass exactly one of \`query\` and \`nodeId\`.`,
  );
const searchQueryField = z
  .string()
  .min(1)
  .describe(
    'Part of a symbol’s name, or words of a file’s path. The slow fallback: when you know the ' +
      'name, find it exactly with `code_grep` and `code_explore` instead.',
  );
const repoField = z
  .string()
  .min(1)
  .optional()
  .describe(
    'OPTIONAL. Limit the read to ONE repository in the project’s set — its bare name ("motir-core") ' +
      'or `owner/name`, case-insensitively. Omit to read every indexed repository in the set.',
  );
const cursorField = z
  .string()
  .min(1)
  .optional()
  .describe(
    'OPTIONAL. Fetch the NEXT PAGE of an earlier result: pass the `cursor` printed on that ' +
      'result’s page line, exactly as printed, with the same other arguments. Omit for page 1.',
  );

// WHERE THE READ IS MADE (MOTIR-13263): the hosted planner's own `branch` / `commit`
// arguments, on every graph tool. `read_file` needs neither: its `ref` already takes a
// branch, a tag or a commit, as the hosted planner's does.
const branchField = z
  .string()
  .min(1)
  .optional()
  .describe(
    'OPTIONAL. Read at this BRANCH instead of the default branch: the branch of an OPEN pull ' +
      'request in the same repository, by its name (`get_work_item` names it in `inFlightCode`). ' +
      'Use it to read code that is not merged yet. A branch belongs to one repository, so pass ' +
      '`repo` with it when the project has several. Pass it again with every page of the ' +
      'result. Not with `commit`.',
  );
const commitField = z
  .string()
  .min(1)
  .optional()
  .describe(
    'OPTIONAL. Read at this COMMIT instead of the default branch: a full 40-character sha the ' +
      'graph has indexed, for example the one an earlier answer named. Pass it again with every ' +
      'page of the result. Not with `branch`.',
  );

const exploreSchema = {
  projectKey: projectKeyField,
  query: exploreQueryField,
  nodeId: exploreNodeIdField,
  repo: repoField,
  branch: branchField,
  commit: commitField,
  cursor: cursorField,
};
const searchSchema = {
  projectKey: projectKeyField,
  query: searchQueryField,
  repo: repoField,
  branch: branchField,
  commit: commitField,
  cursor: cursorField,
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('OPTIONAL. The page size — how many symbols to return per page.'),
};

const traverseSchema = {
  projectKey: projectKeyField,
  nodeId: z.string().min(1).describe(`The node to walk from: ${NODE_ID_SOURCE}`),
  repo: z
    .string()
    .min(1)
    .optional()
    .describe(
      'OPTIONAL. The repository a BARE `nodeId` belongs to — its bare name ("motir-core") or ' +
        '`owner/name`, case-insensitively. Ignored when `nodeId` is already repo-qualified.',
    ),
  branch: branchField,
  commit: commitField,
  cursor: cursorField,
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'OPTIONAL. The page size — how many symbols to return per page. Default 10; at most 100 ' +
        '(a larger value is read as 100).',
    ),
};

const grepSchema = {
  projectKey: projectKeyField,
  pattern: z
    .string()
    .min(1)
    .max(1000)
    .describe(
      'The text to find in the files, matched literally and case-sensitively unless `regex` or ' +
        '`caseInsensitive` says otherwise. It is NOT trimmed.',
    ),
  regex: z
    .boolean()
    .optional()
    .describe(
      'OPTIONAL. Treat `pattern` as a regular expression (RE2 syntax: no backreferences or ' +
        'lookaround). Matched one line at a time.',
    ),
  caseInsensitive: z.boolean().optional().describe('OPTIONAL. Match regardless of letter case.'),
  path: z
    .string()
    .min(1)
    .optional()
    .describe(
      'OPTIONAL. Limit the search to files under this path prefix, e.g. "lib/billing/" or ' +
        '"app/pricing/page.tsx".',
    ),
  repo: repoField,
  branch: branchField,
  commit: commitField,
  cursor: cursorField,
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('OPTIONAL. The page size — how many matching lines to return per page.'),
};

/** How many changed paths the drift note prints per repository; the payload carries the rest. */
const DRIFT_NOTE_PATHS = 20;

const short = (sha: string) => sha.slice(0, 7);

function listPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, DRIFT_NOTE_PATHS).join(', ');
  return paths.length > DRIFT_NOTE_PATHS
    ? `${shown}, and ${paths.length - DRIFT_NOTE_PATHS} more in \`drift\``
    : shown;
}

/** One repository's drift line: the pair, the count, the changed paths and the query's share of them. */
function describeDrift(d: CodeGraphDriftDTO): string {
  const count =
    d.commitsBehind === null
      ? 'an uncounted number of commits'
      : `${d.commitsBehind} commit${d.commitsBehind === 1 ? '' : 's'}`;
  const head = `- ${d.repoRef}: the graph is at ${short(d.indexedSha)}, ${count} behind the default branch at ${short(d.defaultHead)}.`;
  if (d.changedPaths === null) {
    return `${head} What changed could not be listed (${d.changedPathsUnavailable}), so every absence in this answer is unproven for that repository: read the default branch with \`read_file\` before writing one.`;
  }
  if (d.changedPaths.length === 0) {
    return `${head} No file changed between the two commits, so the graph's code is the default branch's.`;
  }
  const changed = `${d.changedPathsTruncated ? 'At least these' : 'These'} ${d.changedPaths.length} paths changed since: ${listPaths(d.changedPaths)}${d.changedPathsTruncated ? ' (the list was cut)' : ''}.`;
  const area =
    d.changedPathsInQueryArea && d.changedPathsInQueryArea.length > 0
      ? ` The searched area touches ${d.changedPathsInQueryArea.length} of them: ${listPaths(d.changedPathsInQueryArea)} — read those with \`read_file\` at the default branch before you write anything is absent.`
      : ' None of them names the searched area, but a symbol need not be named in its file’s path.';
  return `${head} ${changed}${area}`;
}

/**
 * THE DRIFT NOTE (MOTIR-10094) — appended AFTER the executor's bytes, never inside
 * them, so the graph's answer stays the hosted planner's answer byte for byte.
 */
export function renderCodeGraphDrift(drift: readonly CodeGraphDriftDTO[]): string {
  return [
    'THE GRAPH IS BEHIND THE DEFAULT BRANCH for the repositories below, so this answer is the code as it was at the graph’s commit.',
    ...drift.map(describeDrift),
    'An absence in this answer ("no X exists", "not on main") holds only for code OUTSIDE the changed paths; where what you searched touches one, read it with `read_file` (the default branch, live) before you write it.',
  ].join('\n');
}

/**
 * THE COMMIT LINE (MOTIR-10122) — the commit each repository's graph was built at,
 * full sha, appended after the executor's bytes like the drift note. A planning
 * session's recorded reads cite it, and `plan.py` takes it from this text, the
 * only part of a result its session stream carries.
 */
export function renderCodeGraphCommits(commits: readonly CodeGraphCommitDTO[]): string {
  return `Graph commit${commits.length === 1 ? '' : 's'} read: ${commits.map((c) => `${c.repoRef}@${c.indexedSha}`).join(', ')}.`;
}

/** The one-line summary for a non-`ok` state: the state, then what to do next. */
export function summarizeCodeGraphRead(dto: CodeGraphReadDTO): string {
  switch (dto.state) {
    case 'ok': {
      const text = dto.drift ? `${dto.text}\n\n${renderCodeGraphDrift(dto.drift)}` : dto.text;
      return dto.commits.length > 0 ? `${text}\n\n${renderCodeGraphCommits(dto.commits)}` : text;
    }
    case 'no_repositories':
      return 'This project has no repository in its set, so there is no code graph to read. Plan without code facts, and do not assert any.';
    case 'repo_not_in_set':
      return `The repo "${dto.repo}" is not in this project's set — only ${dto.available.map((r) => `"${r}"`).join(', ')} can be read. No read was made.`;
    case 'not_indexed': {
      if ('reason' in dto) {
        return `${dto.reason} Read its files there with \`read_file\` and \`ref\` instead.`;
      }
      const facts = [
        dto.indexState,
        dto.commitsBehind !== null ? `${dto.commitsBehind} commits behind` : null,
        dto.refreshFailing ? 'refresh failing' : null,
      ].filter((f): f is string => Boolean(f));
      return `${dto.repoRef} is not indexed yet${facts.length ? ` (${facts.join(', ')})` : ''} — read its files with \`read_file\` instead.`;
    }
    case 'content_not_indexed': {
      const facts = [
        dto.indexState,
        dto.commitsBehind !== null ? `${dto.commitsBehind} commits behind` : null,
      ].filter((f): f is string => Boolean(f));
      return `${dto.repoRef}'s file contents are not indexed yet${facts.length ? ` (${facts.join(', ')})` : ''}: its graph was built before contents were stored, so this is NOT an empty match. Its next index run stores them; until then read its files with \`read_file\`.`;
    }
    case 'no_graph':
      return 'No code graph exists for this project yet. Read files with `read_file` instead, and do not conclude the code is absent.';
    case 'stale_cursor':
      return 'The cursor is stale: the code changed since that page. Re-run the query without `cursor` to start from page 1.';
    case 'invalid_cursor':
      return 'That cursor was not issued for this read. Re-run the query without `cursor`, or pass a cursor exactly as a page line printed it.';
    case 'graph_unavailable':
      if (dto.detail !== undefined) return dto.detail;
      return `The code graph could not be read right now (${dto.reason}). This is a failure to ASK, not an answer — retry later, or read files with \`read_file\`.`;
  }
}

/** The refusal for a read that names both a branch and a commit. */
export const BRANCH_OR_COMMIT_MESSAGE =
  'Pass `branch` or `commit`, not both: each says where to read. No read was made.';

async function run(
  tool: CodeGraphReadTool,
  args: { projectKey: string } & CodeGraphReadArgs,
  ctx: ServiceContext,
): Promise<CallToolResult> {
  // Refused here for the reason explore's xor is: a raw-shape schema has no cross-field rule.
  if (args.branch !== undefined && args.commit !== undefined) {
    return toolError('BAD_REQUEST', BRANCH_OR_COMMIT_MESSAGE);
  }
  try {
    const dto = await codeGraphReadService.read(
      tool,
      args.projectKey.trim().toUpperCase(),
      {
        ...(args.query !== undefined ? { query: args.query } : {}),
        ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : {}),
        ...(args.pattern !== undefined ? { pattern: args.pattern } : {}),
        ...(args.regex !== undefined ? { regex: args.regex } : {}),
        ...(args.caseInsensitive !== undefined ? { caseInsensitive: args.caseInsensitive } : {}),
        ...(args.path !== undefined ? { path: args.path } : {}),
        ...(args.repo !== undefined ? { repo: args.repo } : {}),
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.branch !== undefined ? { branch: args.branch } : {}),
        ...(args.commit !== undefined ? { commit: args.commit } : {}),
      },
      ctx,
    );
    return toolOk(summarizeCodeGraphRead(dto), exempt(tool, { ...dto }));
  } catch (err) {
    return toToolError(err);
  }
}

/** The refusal for an explore that names neither a symbol nor a node, or both. */
export const EXPLORE_ONE_SEED_MESSAGE =
  'Pass exactly one of `query` (the symbol’s exact name, found with `code_grep`) and `nodeId` ' +
  '(an `id=` that `code_explore` printed).';

export const runCodeExplore = (
  args: { projectKey: string } & CodeGraphReadArgs,
  ctx: ServiceContext,
): Promise<CallToolResult> => {
  // Exactly one seed — an MCP input schema is a raw shape with no cross-field
  // refinement, so the xor lives here, refused before motir-ai is called.
  if ((args.query === undefined) === (args.nodeId === undefined)) {
    return Promise.resolve(toolError('BAD_REQUEST', EXPLORE_ONE_SEED_MESSAGE));
  }
  return run('code_explore', args, ctx);
};
export const runCodeSearch = (
  args: { projectKey: string } & CodeGraphReadArgs,
  ctx: ServiceContext,
): Promise<CallToolResult> => run('code_search', args, ctx);
export const runCodeGrep = (
  args: { projectKey: string } & CodeGraphReadArgs,
  ctx: ServiceContext,
): Promise<CallToolResult> => run('code_grep', args, ctx);
export const runCodeCallers = (
  args: { projectKey: string } & CodeGraphReadArgs,
  ctx: ServiceContext,
): Promise<CallToolResult> => run('code_callers', args, ctx);
export const runCodeCallees = (
  args: { projectKey: string } & CodeGraphReadArgs,
  ctx: ServiceContext,
): Promise<CallToolResult> => run('code_callees', args, ctx);

/** Where a read is made, said on every graph tool (MOTIR-13263). */
const ANSWER_POINT =
  'It reads the default branch unless you pass `branch` (an open pull request’s branch, for code ' +
  'that is not merged yet) or `commit`, never both. Such an answer names the commit it was given ' +
  'at, and says when that is the branch’s newest derived head because its latest push is still ' +
  'being derived. A branch or commit the graph does not hold is `not_indexed` with a `reason`, and ' +
  'one whose files are not searchable is `graph_unavailable` (`branch_not_searchable` / ' +
  '`commit_not_searchable`); the default branch is never read in its place. ';

const STATES =
  'Every answer carries a `state`: `ok` (the text, plus `drift` when a repository read is behind ' +
  'its default branch: the graph’s commit, the head, `commitsBehind` and the `changedPaths` since — ' +
  'an absence holds only outside them), `no_repositories`, `repo_not_in_set` (with ' +
  '`available`), `not_indexed` (with the repo’s index state and commits behind), `no_graph`, ' +
  '`stale_cursor`, `invalid_cursor`, or `graph_unavailable` (with a `reason`) — none of them an ' +
  'error, and none means the project has no code.';
/** `code_grep`'s one extra state, said on its own description only. */
const GREP_STATE =
  ' `code_grep` adds `content_not_indexed` (with the repo’s index state and commits behind): the ' +
  'repo’s graph was built before file contents were stored — NOT an empty match.';

export function registerCodeGraphRead(server: McpServer, resolveContext: McpContextResolver): void {
  server.registerTool(
    CODE_EXPLORE_TOOL_NAME,
    {
      title: 'Explore the code graph',
      description:
        "Find where ONE symbol is DEFINED in a project's hosted code graph, by its EXACT name " +
        '(case-sensitive) or by a node id: each definition’s name, kind, file, lines and `id`. It ' +
        'answers definitions ONLY — no callers, no callees, no edges. Find the real name with ' +
        '`code_grep` first: explore matches no partial or differently-cased name, so an EMPTY page ' +
        'means no symbol is defined with exactly that name — find it with `code_grep`, or try ' +
        '`code_search` for a partial name. Pass exactly one of `query` and `nodeId`; a `nodeId` ' +
        'answers that one definition. Call `code_callers` / `code_callees` with an `id` it ' +
        'returned ONLY when the question needs what calls the symbol or what it calls. It is the ' +
        'hosted planner’s own `code_explore` (motir-ai), so ' +
        'the answer is the same text that planner reads for the same name, repository set and ' +
        'graph commit. Results PAGE: a result with more than one page ' +
        'prints `page k of N` and a `cursor` to pass back for the next. ' +
        ANSWER_POINT +
        STATES +
        ' Read-only; gated on the planning permission. The project key resolves inside the ' +
        'token’s own workspace.',
      inputSchema: exploreSchema,
    },
    async (args, extra) => {
      try {
        return await runCodeExplore(args, resolveContext(extra));
      } catch (err) {
        return toToolError(err);
      }
    },
  );
  server.registerTool(
    CODE_SEARCH_TOOL_NAME,
    {
      title: 'Search the code graph',
      description:
        "Search a project's hosted code graph by PART of a symbol’s name, or for files by the " +
        'words of their path: each match with its kind, file and line, and a qualified id. It is ' +
        'the SLOW FALLBACK, never the starting point: find a symbol’s real name with `code_grep` ' +
        'and explore it by that exact name with `code_explore`. Reach for this when you hold only ' +
        'part of a name, or for a file that is not code once listing its directory with ' +
        '`read_file` has not found it. It is the hosted planner’s own `code_search` (motir-ai), so ' +
        'the answer is the text that planner reads. `limit` sets the page size; a result with more ' +
        'than one page prints `page k of N` and a `cursor` to pass back for the next. ' +
        ANSWER_POINT +
        STATES +
        ' Read-only; gated on the planning permission. The project key resolves inside the ' +
        'token’s own workspace.',
      inputSchema: searchSchema,
    },
    async (args, extra) => {
      try {
        return await runCodeSearch(args, resolveContext(extra));
      } catch (err) {
        return toToolError(err);
      }
    },
  );
  server.registerTool(
    CODE_GREP_TOOL_NAME,
    {
      title: 'Search the file contents',
      description:
        "Search the CONTENTS of a project's indexed files for a piece of text — the lines inside " +
        'string literals, comments, function bodies and files that are not code (copy, config, ' +
        'JSON, YAML), which `code_search` and `code_explore` cannot see: they match symbol names ' +
        'and paths only. Use it to find every place that still says something (a removal, a ' +
        'rename, a copy change). Each match is `path:line: text`. The answer names the commit it ' +
        'searched and the files under `path` it did NOT search (binary, or over the size cap) — ' +
        'read those with `read_file` before calling a list complete. It is the hosted planner’s ' +
        'own `code_grep` (motir-ai). Results PAGE like `code_search`. ' +
        ANSWER_POINT +
        STATES +
        GREP_STATE +
        ' Read-only; gated on the planning permission. The project key resolves inside the ' +
        'token’s own workspace.',
      inputSchema: grepSchema,
    },
    async (args, extra) => {
      try {
        return await runCodeGrep(args, resolveContext(extra));
      } catch (err) {
        return toToolError(err);
      }
    },
  );
  const traversal = (
    name: typeof CODE_CALLERS_TOOL_NAME | typeof CODE_CALLEES_TOOL_NAME,
    title: string,
    what: string,
    runTool: typeof runCodeCallers,
  ) =>
    server.registerTool(
      name,
      {
        title,
        description:
          `${what} — ONE hop, each with its kind, file and line and its own \`id\`, so you can ` +
          'walk another hop from it. Find the symbol’s real name with `code_grep`, call ' +
          '`code_explore` with that exact name (case-sensitive) for its definitions and their ' +
          'ids, then call this ONLY when the question needs it: `nodeId` is an `id=` that ' +
          '`code_explore` printed (or an earlier call of this tool), passed exactly. `code_search` ' +
          `is only the slow fallback for a partial name. It is ` +
          `the hosted planner’s own \`${name}\` (motir-ai). It answers 10 per page by default ` +
          '(`limit` up to 100); when there are more, the page line says so and prints the ' +
          '`cursor` for the next page — pass it back only if the question needs more. ' +
          ANSWER_POINT +
          STATES +
          ' Read-only; gated on the planning permission. The project key resolves inside the ' +
          'token’s own workspace.',
        inputSchema: traverseSchema,
      },
      async (args, extra) => {
        try {
          return await runTool(args, resolveContext(extra));
        } catch (err) {
          return toToolError(err);
        }
      },
    );
  traversal(
    CODE_CALLERS_TOOL_NAME,
    'Find the callers of a symbol',
    'The direct CALLERS of a symbol in the hosted code graph: what calls it',
    runCodeCallers,
  );
  traversal(
    CODE_CALLEES_TOOL_NAME,
    'Find the callees of a symbol',
    'The direct CALLEES of a symbol in the hosted code graph: what it calls',
    runCodeCallees,
  );
}
