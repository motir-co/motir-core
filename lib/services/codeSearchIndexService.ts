import { isMotirAiConfigured } from '@/lib/ai/availability';
import { MotirAiError } from '@/lib/ai/errors';
import { readCodeGraphIndexStatus } from '@/lib/ai/motirAiClient';
import { hasBuiltGraph } from '@/lib/codeGraph/indexState';
import { deriveCodeFirstIndex } from '@/lib/codeGraph/firstIndexState';
import { deriveCodeSearchIndex } from '@/lib/codeGraph/searchIndexState';
import { derivePreciseSkip } from '@/lib/codeGraph/preciseSkipState';
import type {
  CodeFirstIndexDTO,
  CodeFirstIndexesDTO,
  CodePreciseSkipDTO,
  CodePreciseSkipsDTO,
  CodeSearchIndexDTO,
  CodeSearchIndexesDTO,
} from '@/lib/dto/codeContext';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import type { AccessActorContext } from '@/lib/services/projectAccessService';
import { withWorkspaceContext } from '@/lib/workspaces/context';

// THE SEARCH-INDEX READ (Bug MOTIR-12245 · design MOTIR-12506, §18) — whether each
// repository of a PROJECT's set can be searched, for the `/code` Repositories row and
// for `get_code_health`.
//
// ⚠️ A LIVE READ, NOT A PERSISTED COLUMN. motir-core's index job polls motir-ai's
// index-status only until the commit it handed off is PUBLISHED, and a commit's
// search index is built after it publishes. A value stamped at that settle would
// read "building" for ever, because nothing polls again until the next push. So the
// member is read when a surface needs it, the way `get_code_health` already reads the
// audit and the convention — and, like them, one repository's failed read degrades
// that repository alone.
//
// ⚠️ UNGATED, like `resolveCodeContextState`: both callers gate first (the `/code`
// page on its active project, `get_code_health` on `ai:plan`). It is a separate read
// from the code-context join on purpose — that join is a single database transaction
// the planning-job submit also runs, and must not start waiting on motir-ai.

/**
 * The deadline of ONE status read on a page's render path. Shorter than the client's
 * default (30 s): a slow motir-ai should cost a row its search line, not hold the
 * whole `/code` page. A timed-out read is `unavailable`, never a claim.
 */
export const CODE_SEARCH_INDEX_READ_TIMEOUT_MS = 8_000;

interface SearchIndexTarget {
  repoRef: string;
  organizationId: string;
  /** True when motir-core holds a built graph (`hasBuiltGraph`). */
  built: boolean;
}

/** One repository's answers from ONE status read. */
interface RepoIndexAnswer {
  search: CodeSearchIndexDTO | null;
  firstIndex: CodeFirstIndexDTO | null;
  /** The precise-reading line (MOTIR-13140, §20): `unavailable` only for a built graph. */
  preciseSkip: CodePreciseSkipDTO | null;
}

/**
 * One repository's answers: the two derivations, or — when the read failed —
 * `unavailable` for search and nothing for the first index.
 *
 * ⚠️ SEARCH IS ANSWERED ONLY FOR A BUILT GRAPH (§18.2), whatever was read: a
 * never-indexed repository has no search line, and a failed read of one must not
 * draw §18.5's `unavailable` sentence on a row that never had a search to lose. The
 * first index is drawn from any successful read; a failed read draws none of it,
 * which is the row as it read before MOTIR-12758.
 */
async function readOne(target: SearchIndexTarget): Promise<RepoIndexAnswer> {
  try {
    const status = await readCodeGraphIndexStatus({
      coreOrganizationId: target.organizationId,
      repoRef: target.repoRef,
      timeoutMs: CODE_SEARCH_INDEX_READ_TIMEOUT_MS,
    });
    return {
      search: target.built ? deriveCodeSearchIndex(status) : null,
      firstIndex: deriveCodeFirstIndex(status),
      preciseSkip: derivePreciseSkip(status),
    };
  } catch (err) {
    // Only the boundary's own failures degrade the row; anything else is a defect
    // in motir-core and is thrown, as `_health.ts`'s per-repo containment does.
    if (err instanceof MotirAiError) {
      return {
        search: target.built ? { state: 'unavailable', code: err.code } : null,
        firstIndex: null,
        // §20.6 panel 8a: a failed read of a built graph says so, in the line's place.
        preciseSkip: target.built ? { state: 'unavailable' } : null,
      };
    }
    throw err;
  }
}

/** The project's connected repositories, each with whether a graph is built. */
async function projectTargets(
  projectId: string,
  ctx: AccessActorContext,
): Promise<SearchIndexTarget[]> {
  const rows = await withWorkspaceContext(
    { userId: ctx.userId, workspaceId: ctx.workspaceId },
    (tx) => projectRepoRepository.listByProject(projectId, ctx.workspaceId, tx),
  );
  return rows.flatMap((row) => {
    const repo = row.githubRepo;
    if (!repo) return [];
    return [
      {
        repoRef: `${repo.owner}/${repo.name}`,
        organizationId: repo.organizationId,
        built: hasBuiltGraph(repo),
      },
    ];
  });
}

/**
 * The project's repositories' search answers, by `repoRef` — read concurrently.
 *
 * Only a repository with a BUILT graph is read: the member exists only on a published
 * graph, so a never-indexed repository has no search line to draw (§18.2). With the
 * AI layer unconfigured (a self-hosted install with no motir-ai) nothing is read and
 * the map is empty: there is no service to ask, which is not a failed read.
 */
export async function readProjectCodeSearchIndexes(
  projectId: string,
  ctx: AccessActorContext,
): Promise<CodeSearchIndexesDTO> {
  if (!isMotirAiConfigured()) return {};
  const targets = (await projectTargets(projectId, ctx)).filter((target) => target.built);
  const answers = await Promise.all(
    targets.map(async (target) => [target.repoRef, (await readOne(target)).search] as const),
  );
  return Object.fromEntries(answers);
}

/** The `/code` Repositories rows' two motir-ai facts, each by `repoRef`. */
export interface ProjectCodeIndexes {
  searchIndexes: CodeSearchIndexesDTO;
  firstIndexes: CodeFirstIndexesDTO;
  /** Each repository's precise-reading line (MOTIR-13140), from the same status read. */
  preciseSkips: CodePreciseSkipsDTO;
}

/**
 * The `/code` page's read (MOTIR-12758): each repository's search answer AND its
 * first index, from ONE status read per repository, concurrently.
 *
 * ⚠️ EVERY connected repository is read, not only a built one: a first index runs
 * and fails BEFORE a graph is built, and its row is where §19 draws it. The search
 * answers stay exactly `readProjectCodeSearchIndexes`'s (built graphs only), so
 * `get_code_health`, which reads only search, keeps its one read per built graph.
 */
export async function readProjectCodeIndexes(
  projectId: string,
  ctx: AccessActorContext,
): Promise<ProjectCodeIndexes> {
  if (!isMotirAiConfigured()) return { searchIndexes: {}, firstIndexes: {}, preciseSkips: {} };
  const targets = await projectTargets(projectId, ctx);
  const answers = await Promise.all(
    targets.map(async (target) => ({ target, answer: await readOne(target) })),
  );
  const searchIndexes: CodeSearchIndexesDTO = {};
  const firstIndexes: CodeFirstIndexesDTO = {};
  const preciseSkips: CodePreciseSkipsDTO = {};
  for (const { target, answer } of answers) {
    if (target.built) searchIndexes[target.repoRef] = answer.search;
    firstIndexes[target.repoRef] = answer.firstIndex;
    preciseSkips[target.repoRef] = answer.preciseSkip;
  }
  return { searchIndexes, firstIndexes, preciseSkips };
}
