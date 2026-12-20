import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  repoFileReadService,
  type ProjectFileReadResult,
} from '@/lib/services/repoFileReadService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import type { McpContextResolver } from '../context';
import { toToolError, toolOk } from '../toolResult';
import { exempt } from '../payloads/define';
import { projectKeyField } from './sprintRef';

// `read_file` (Story MOTIR-7858 · Subtask MOTIR-7861) — the text of ONE file in
// one of a project's repositories, at a git ref, for an agent planning over the
// MCP. The hosted planner has read files this way since MOTIR-4586 (motir-ai's
// `read_file`, served by `app/api/internal/ai/repo-file`); until this tool an
// agent on the MCP could not, so the two planners checked code facts against
// different evidence — or the MCP one checked none.
//
// A thin adapter over `repoFileReadService.readProjectFile`: no repository
// lookup and no Prisma here. The service resolves the key inside the token's
// workspace, asserts `ai:plan` (the key `TOOL_PERMISSIONS` checks at the door),
// and resolves `repo` against THAT PROJECT's set before any provider call.
//
// ⚠️ MIRRORED, NOT IMPORTED — the twin is motir-ai `src/llm/codeReadTools.ts`
// (`FILE_CONTENT_CAP`, `truncationMarker`, `sliceLines`, `renderReadResult`).
// motir-ai is another repository, so the cap, the marker's wording, the
// line-range semantics and the outcome sentences are COPIED, and a change to one
// is a change to both: the point of the tool is that both planners see the same
// evidence in the same shape.
//
// ONE DELIBERATE DIVERGENCE (MOTIR-11530): a `found` SUMMARY adds a
// `(blob <sha>)` parenthetical — the host's git object id of the content read —
// after the commit one, which the motir-ai twin does not print. `atRef` itself
// stays byte-identical to the twin's, so the commit parenthetical both planners
// parse reads exactly as it does there; the blob is appended by the found arm.
//
// Every outcome is a NON-error result naming itself in `structuredContent.outcome`
// — a model must be able to tell "no such path" from "no such ref" from "the host
// did not answer", and an `isError` would collapse them into "the call failed".
// The only error results are the door's: no `ai:plan`, and a project not found.

export const READ_FILE_TOOL_NAME = 'read_file';

/** The per-read character cap — equal to motir-ai `FILE_CONTENT_CAP`. */
export const READ_FILE_CONTENT_CAP = 24_000;

/** The marker a truncated read carries — motir-ai `truncationMarker`, verbatim.
 *  A SENTENCE the model can act on, not an ellipsis it can mistake for the end. */
export function truncationMarker(shown: number, total: number): string {
  return (
    `\n\n… [TRUNCATED — this is the first ${shown} of ${total} characters. ` +
    `The file continues beyond this point; do NOT conclude anything from the ` +
    `absence of something you have not seen. Re-read with startLine / endLine ` +
    `to reach the rest.]`
  );
}

/**
 * What ONE `read_file` shows of a file (MOTIR-13063) — motir-ai `windowFileText`, line for line.
 * Whole lines up to {@link READ_FILE_CONTENT_CAP} characters, from the asked range's first line, plus
 * the facts about what was left out. A read the cap does not reach comes back whole, `cut: false`.
 *
 * ⚠️ THE CUT IS AT A LINE BOUNDARY AND THE HEADING NAMES THE LINES SHOWN, never the lines asked for.
 * The one exception is a SINGLE line longer than the cap, which is cut inside itself and said to be.
 * The notice STATES FACTS — the lines shown, the file's line count, the `startLine` the unseen part
 * begins at — and never tells the model to read on: part of a file is often all a session needs.
 */
export interface FileWindow {
  body: string;
  from: number;
  to: number;
  total: number;
  cut: boolean;
  notice: string;
}

export function windowFileText(text: string, startLine?: number, endLine?: number): FileWindow {
  const lines = text.split('\n');
  const total = lines.length;
  const from = Math.max(1, Math.min(startLine ?? 1, total));
  const asked = Math.max(from, Math.min(endLine ?? total, total));
  let end = from - 1;
  let used = 0;
  while (end < asked) {
    const next = used + (end >= from ? 1 : 0) + lines[end]!.length;
    if (next > READ_FILE_CONTENT_CAP) break;
    used = next;
    end += 1;
  }
  if (end === asked) {
    return {
      body: lines.slice(from - 1, asked).join('\n'),
      from,
      to: asked,
      total,
      cut: false,
      notice: '',
    };
  }
  const unseen = (first: number): string =>
    first > asked
      ? ' No later line of the range asked for remains.'
      : ` Lines ${first}-${asked} are not shown; they start at startLine ${first}.`;
  const tail = ' Do not conclude anything from the absence of something you have not seen.';
  if (end < from) {
    const line = lines[from - 1]!;
    return {
      body: line.slice(0, READ_FILE_CONTENT_CAP),
      from,
      to: from,
      total,
      cut: true,
      notice:
        `\n\n… [TRUNCATED — Line ${from} of ${total} is shown cut to its first ${READ_FILE_CONTENT_CAP} of ${line.length} characters; the rest of that line is not shown.` +
        `${unseen(from + 1)}${tail}]`,
    };
  }
  return {
    body: lines.slice(from - 1, end).join('\n'),
    from,
    to: end,
    total,
    cut: true,
    notice: `\n\n… [TRUNCATED — Lines ${from}-${end} of ${total} are shown.${unseen(end + 1)}${tail}]`,
  };
}

/** A 1-based inclusive line range, clamped to the file — motir-ai `sliceLines`. */
export function sliceLines(
  text: string,
  startLine?: number,
  endLine?: number,
): { text: string; from: number; to: number; total: number } | null {
  const lines = text.split('\n');
  const total = lines.length;
  if (startLine === undefined && endLine === undefined) return null;
  const from = Math.max(1, Math.min(startLine ?? 1, total));
  const to = Math.max(from, Math.min(endLine ?? total, total));
  return { text: lines.slice(from - 1, to).join('\n'), from, to, total };
}

/**
 * The ref a read was made at, as the model reads it: the ref asked for, then the
 * commit it resolved to (MOTIR-10122) — `main (commit 4aadf3c…)`. The FULL sha is
 * printed: a planning session's recorded reads cite it, and `plan.py` takes it
 * from this text, the only part of a result its session stream carries. Mirrors
 * motir-ai `atRef` verbatim.
 */
export function atRef(ref: string, commitSha?: string): string {
  return commitSha ? `${ref} (commit ${commitSha})` : ref;
}

const lineField = z.number().int().min(1);

const inputSchema = {
  projectKey: projectKeyField,
  repo: z
    .string()
    .min(1)
    .describe(
      'The repository to read from — one in this project’s set, by its bare name ("motir-core") or ' +
        'as `owner/name`, case-insensitively. `get_code_health` and `get_project_state` list the set.',
    ),
  path: z
    .string()
    .min(1)
    .describe(
      'The file path RELATIVE TO THE REPOSITORY ROOT, e.g. "lib/git/provider.ts" — or a directory ' +
        'path, e.g. ".github/workflows", to list it. Not a URL, not an absolute path, and never ' +
        'containing "..".',
    ),
  ref: z
    .string()
    .min(1)
    .optional()
    .describe(
      'OPTIONAL. The branch, tag or commit to read at. Omit for the repository’s default branch — ' +
        'the MERGED code. To read a card’s UNMERGED code, pass the branch its pull request is on.',
    ),
  startLine: lineField.optional().describe('OPTIONAL, 1-based and inclusive. Read from this line.'),
  endLine: lineField
    .optional()
    .describe(
      'OPTIONAL, 1-based and inclusive. Read up to this line. Omit with `startLine` set to read to ' +
        'the end of the file.',
    ),
};

interface ReadFileArgs {
  projectKey: string;
  repo: string;
  path: string;
  ref?: string;
  startLine?: number;
  endLine?: number;
}

/** What one outcome renders to: the human/model sentence and the structured fields. */
export function renderReadFile(
  result: ProjectFileReadResult,
  range: { startLine?: number; endLine?: number } = {},
): { summary: string; structured: Record<string, unknown> } {
  if (result.outcome === 'repo_not_in_project') {
    const set = result.repoSet.length
      ? result.repoSet.map((r) => `"${r}"`).join(', ')
      : 'none — no repository is connected to it';
    return {
      summary: `The repo "${result.repo}" is not part of this project's repository set — only ${set} can be read. No read was made.`,
      structured: { outcome: result.outcome, repo: result.repo, repoSet: result.repoSet },
    };
  }

  const repoRef = result.repoRef;
  switch (result.outcome) {
    case 'found': {
      const at = atRef(result.ref, result.commitSha);
      const where = `"${result.path}" in ${repoRef} at ${at}`;
      // A NUL is not text a model can read. The provider serves any blob under
      // its size cap as text, so this is decided here, over what came back —
      // not as a new member of the union motir-ai also consumes.
      if (result.text.includes('\u0000')) {
        return {
          summary: `${where} is a BINARY file (${result.bytes} bytes), so no text is returned. The file EXISTS; use the code graph to ask a structural question instead.`,
          structured: {
            outcome: 'binary',
            repoRef,
            path: result.path,
            ref: result.ref,
            commitSha: result.commitSha ?? null,
            bytes: result.bytes,
          },
        };
      }
      // The CONTENT read (MOTIR-11530): the host's blob id rides in its OWN
      // parenthetical after the commit one — never inside it, so plan.py's
      // `\(commit ([0-9a-f]{7,64})\)` still matches — and only beside a resolved
      // commit, since a lone blob after a bare ref would cite nothing. Composed
      // once here, after the NUL branch above, so both heads below inherit it
      // and a binary answer never carries it. The payload follows the same rule,
      // so the summary and `blobSha` never disagree.
      const blobSha = result.commitSha ? result.blobSha : undefined;
      const read = blobSha ? `${where} (blob ${blobSha})` : where;
      const asked = range.startLine !== undefined || range.endLine !== undefined;
      const win = windowFileText(result.text, range.startLine, range.endLine);
      const head =
        asked || win.cut
          ? `${read}, lines ${win.from}-${win.to} of ${win.total}:`
          : `${read} (${result.bytes} bytes):`;
      const shown = `${win.body}${win.notice}`;
      return {
        summary: `${head}\n\n${shown}`,
        structured: {
          outcome: 'found',
          repoRef,
          path: result.path,
          ref: result.ref,
          commitSha: result.commitSha ?? null,
          blobSha: blobSha ?? null,
          bytes: result.bytes,
          lines: asked || win.cut ? { from: win.from, to: win.to, total: win.total } : null,
          truncated: win.cut,
          text: shown,
        },
      };
    }
    case 'binary':
      // The provider classifies the blob itself since MOTIR-7873, so a binary
      // file arrives here as its own outcome rather than as `found` text.
      return {
        summary: `"${result.path}" in ${repoRef} at ${atRef(result.ref, result.commitSha)} is a BINARY file (${result.bytes} bytes), so no text is returned. The file EXISTS; use the code graph to ask a structural question instead.`,
        structured: {
          outcome: result.outcome,
          repoRef,
          path: result.path,
          ref: result.ref,
          commitSha: result.commitSha ?? null,
          bytes: result.bytes,
        },
      };
    case 'directory': {
      // A DIRECTORY is LISTED, never read (MOTIR-9868) — the supported way to
      // find a file the code graph does not parse. Mirrors motir-ai
      // `renderDirectory`.
      const lines = result.entries.map((e) =>
        e.type === 'dir' ? `${e.name}/` : `${e.name} (${e.type})`,
      );
      const cut = result.truncated
        ? `\n\n… [TRUNCATED — the host listed only the first ${result.entries.length} entries. The directory holds more; do NOT conclude a file is absent because it is not listed here. Read a deeper path, or find the file by name with code_search.]`
        : '';
      return {
        summary:
          `"${result.path}" in ${repoRef} at ${atRef(result.ref, result.commitSha)} is a DIRECTORY, so it has no text; its ${result.entries.length} immediate entries follow (a trailing "/" is a subdirectory). Read one with read_file at its full path:\n\n` +
          `${lines.join('\n')}${cut}`,
        structured: {
          outcome: result.outcome,
          repoRef,
          path: result.path,
          ref: result.ref,
          commitSha: result.commitSha ?? null,
          entries: result.entries,
          truncated: result.truncated,
        },
      };
    }
    case 'not_found':
      return {
        summary: `There is no file at "${result.path}" in ${repoRef} at ${atRef(result.ref, result.commitSha)}. The REF resolved, so this is a statement about the path: the file is not there. It is NOT a statement about the repository or the project.`,
        structured: {
          outcome: result.outcome,
          repoRef,
          path: result.path,
          ref: result.ref,
          commitSha: result.commitSha ?? null,
        },
      };
    case 'ref_not_found':
      return {
        summary: `The ref "${result.ref}" does not exist in ${repoRef}, so nothing was read. This says NOTHING about whether "${result.path}" exists — re-read at a ref that exists (the repository's default branch if you have no reason to pick another).`,
        structured: { outcome: result.outcome, repoRef, path: result.path, ref: result.ref },
      };
    case 'too_large':
      return {
        // With a line count the file was fetched and only a WHOLE-file read was
        // refused (MOTIR-10143), so the sentence names the range parameters;
        // without one it is over what the host serves at all.
        summary:
          result.totalLines !== undefined
            ? `"${result.path}" in ${repoRef} at ${atRef(result.ref, result.commitSha)} is over the ${result.limitBytes} bytes a whole-file read returns, so it was not returned whole. The file EXISTS and has ${result.totalLines} lines: read it in parts with startLine / endLine (1-based, inclusive), e.g. startLine: 1, endLine: 400.`
            : `"${result.path}" in ${repoRef} at ${atRef(result.ref, result.commitSha)} is larger than the host will serve inline (${result.limitBytes} bytes). The file EXISTS and was not read. Use the code graph to ask a structural question about it instead.`,
        structured: {
          outcome: result.outcome,
          repoRef,
          path: result.path,
          ref: result.ref,
          commitSha: result.commitSha ?? null,
          limitBytes: result.limitBytes,
          totalLines: result.totalLines ?? null,
        },
      };
    case 'unauthorized':
      return {
        summary: `The stored credential for ${repoRef} was refused by its host, so nothing could be read. The file's existence is UNKNOWN, not denied. Do not assert any code fact about this repository.`,
        structured: { outcome: result.outcome, repoRef, path: result.path, ref: result.ref },
      };
    case 'invalid_path':
      return {
        summary: `That path was refused before any request was made: ${result.reason}. Ask for a path relative to the repository root.`,
        structured: {
          outcome: result.outcome,
          repoRef,
          path: result.path,
          reason: result.reason,
        },
      };
    case 'unreachable':
      return {
        summary: `${repoRef}'s host did not answer (${result.failure}${result.detail ? `: ${result.detail}` : ''}). Nothing is known about "${result.path}" — this is a failure to ASK, not an answer, and it is NOT evidence that the file is absent.`,
        structured: {
          outcome: result.outcome,
          repoRef,
          path: result.path,
          ref: result.ref,
          failure: result.failure,
        },
      };
    case 'repo_not_connected':
      return {
        summary: `"${repoRef}" is in this project's set but is not a repository connected to its organisation, so there was nothing to read. This is a fact about the CONNECTION, not about any file.`,
        structured: { outcome: result.outcome, repoRef },
      };
    case 'provider_unavailable':
      return {
        summary: `${repoRef}'s Git provider could not be used on this deployment (${result.detail}), so nothing could be read. The file's existence is UNKNOWN.`,
        structured: { outcome: result.outcome, repoRef, detail: result.detail },
      };
    default: {
      // A member added to the union later: named verbatim, never guessed at.
      const outcome = String((result as { outcome: unknown }).outcome);
      return {
        summary: `Reading from ${repoRef} returned an outcome this tool does not recognise ("${outcome}"), so nothing can be concluded from it.`,
        structured: { outcome, repoRef },
      };
    }
  }
}

/** The adapter: one service call, then the range, the cap and the named outcome. */
export async function runReadFile(
  args: ReadFileArgs,
  ctx: ServiceContext,
): Promise<CallToolResult> {
  try {
    // A RANGED read is served past the whole-file limit (MOTIR-10143): the
    // slice below is what is returned, still under the character cap.
    const ranged = args.startLine !== undefined || args.endLine !== undefined;
    const result = await repoFileReadService.readProjectFile(
      args.projectKey.trim().toUpperCase(),
      args.repo,
      args.path,
      args.ref,
      ctx,
      { ranged },
    );
    const { summary, structured } = renderReadFile(result, {
      ...(args.startLine !== undefined ? { startLine: args.startLine } : {}),
      ...(args.endLine !== undefined ? { endLine: args.endLine } : {}),
    });
    return toolOk(summary, exempt('read_file', structured));
  } catch (err) {
    return toToolError(err);
  }
}

export function registerReadFile(server: McpServer, resolveContext: McpContextResolver): void {
  server.registerTool(
    READ_FILE_TOOL_NAME,
    {
      title: 'Read a file',
      description:
        "Read the TEXT of one file in one of a project's repositories, as the git host holds it at a " +
        'ref (the repository’s default branch unless you name another) — the same read the hosted ' +
        'planner makes. Use it to CHECK a code fact before you write it into a card. Pointed at a ' +
        'DIRECTORY it LISTS the immediate entries (names and file / dir / symlink / submodule) — the ' +
        'way to find a file that is not code (a CI workflow, a Dockerfile, a config): list its ' +
        'directory first, and fall back to `code_search` on its name. `repo` is the ' +
        'bare name or `owner/name` of a repository in the project’s set. Ask for a line RANGE ' +
        '(`startLine` / `endLine`, 1-based, inclusive) when you know where to look: output is capped ' +
        'at 24,000 characters and a cut read ends with a sentence saying so. A file over 1 MB is ' +
        'read ONLY by range — read whole, it answers `too_large` with its line count. Every result names its ' +
        '`outcome` — `found`, `directory` (with `entries` and `truncated`), `not_found` (the path is ' +
        'absent at a ref that exists), `ref_not_found`, ' +
        '`too_large`, `binary`, `unauthorized`, `invalid_path`, `unreachable` (a failure to ask, not ' +
        'an answer), `repo_not_connected`, `provider_unavailable`, or `repo_not_in_project` (with the ' +
        'set) — and none of them means the project has no code. Read-only; gated on the planning ' +
        'permission. The project key resolves inside the token’s own workspace.',
      inputSchema,
    },
    async (args, extra) => {
      try {
        return await runReadFile(args, resolveContext(extra));
      } catch (err) {
        return toToolError(err);
      }
    },
  );
}
