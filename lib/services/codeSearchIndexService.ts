import { isMotirAiConfigured } from '@/lib/ai/availability';
import { MotirAiError } from '@/lib/ai/errors';
import { readCodeGraphIndexStatus } from '@/lib/ai/motirAiClient';
import { hasBuiltGraph } from '@/lib/codeGraph/indexState';
import { deriveCodeSearchIndex } from '@/lib/codeGraph/searchIndexState';
import type { CodeSearchIndexDTO, CodeSearchIndexesDTO } from '@/lib/dto/codeContext';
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
}

/** One repository's answer: the derivation, or `unavailable` when the read failed. */
async function readOne(target: SearchIndexTarget): Promise<CodeSearchIndexDTO | null> {
  try {
    const status = await readCodeGraphIndexStatus({
      coreOrganizationId: target.organizationId,
      repoRef: target.repoRef,
      timeoutMs: CODE_SEARCH_INDEX_READ_TIMEOUT_MS,
    });
    return deriveCodeSearchIndex(status);
  } catch (err) {
    // Only the boundary's own failures degrade the row; anything else is a defect
    // in motir-core and is thrown, as `_health.ts`'s per-repo containment does.
    if (err instanceof MotirAiError) return { state: 'unavailable', code: err.code };
    throw err;
  }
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
  const rows = await withWorkspaceContext(
    { userId: ctx.userId, workspaceId: ctx.workspaceId },
    (tx) => projectRepoRepository.listByProject(projectId, ctx.workspaceId, tx),
  );
  const targets: SearchIndexTarget[] = rows.flatMap((row) => {
    const repo = row.githubRepo;
    if (!repo || !hasBuiltGraph(repo)) return [];
    return [{ repoRef: `${repo.owner}/${repo.name}`, organizationId: repo.organizationId }];
  });
  const answers = await Promise.all(
    targets.map(async (target) => [target.repoRef, await readOne(target)] as const),
  );
  return Object.fromEntries(answers);
}
