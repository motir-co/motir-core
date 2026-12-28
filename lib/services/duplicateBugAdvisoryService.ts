import { embedTexts } from '@/lib/ai/motirAiClient';
import {
  EMBEDDING_DIMENSIONS,
  workItemEmbeddingRepository,
} from '@/lib/repositories/workItemEmbeddingRepository';
import { motirAiConfigured } from '@/lib/services/workItemEmbeddingsService';
import { composeEmbeddingDocument, hashEmbeddingDocument } from '@/lib/workItems/embeddingDocument';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import type { WorkItemDuplicateBugAdvisoryDto } from '@/lib/dto/workItems';
import type { ServiceContext } from '@/lib/workItems/serviceContext';

// THE DUPLICATE-BUG advisory (MOTIR-4468): a `bug` that means nearly the same as
// another OPEN bug in its project. MOTIR-4449 and MOTIR-4461 are the case, one CI
// defect filed twice in 22 minutes.
//
// The comparison is SEMANTIC because word overlap cannot separate a re-filed defect
// from a different one worded alike (the test beside this pins such a case). It uses the plan-tree embeddings that already exist
// (`docs/decisions/plan-tree-embeddings.md`), so a bug and its candidates are
// compared exactly as `search_work_items_semantic` compares them.

/**
 * The similarity at which two bugs are reported as near-duplicates.
 *
 * Measured on the Motir project (2026-12-28, `text-embedding-3-small`, title +
 * description against title + description): MOTIR-4461 scores 0.886 against
 * MOTIR-4449 and 0.772 against its next-nearest bug. Over 63 sampled bugs, 9 had
 * an OPEN neighbour at 0.85 or more. Cards written to one template ("Planning
 * bug: …", "Dead letters for …") reach it while being different defects, which is
 * why this is advice and carries its number.
 */
export const DUPLICATE_BUG_MIN_SIMILARITY = 0.85;

/** The most near-duplicates named per bug; past three, the first already says "read these". */
export const MAX_DUPLICATE_BUGS_PER_ITEM = 3;

/** The most bugs one validation compares. Past it a match can be missed, never invented. */
export const MAX_DUPLICATE_BUG_SUBJECTS = 50;

/**
 * How long a validation waits for a vector it has to ask for. Much shorter than the
 * client's own deadline: this sits on an interactive read, and claiming a card runs
 * the same validation.
 */
const EMBED_TIMEOUT_MS = 10_000;

/** One not-done bug of the validated subtree. */
export interface DuplicateBugSubject {
  /** Its work item id, or a plan's temp-ref for a bug that does not exist yet. */
  id: string;
  identifier: string;
  title: string;
  descriptionMd: string | null;
}

/**
 * Each subject's CURRENT vector. The stored one when its hash still matches the
 * card's text; otherwise the text is embedded now, in one call. That second arm is
 * the case this check exists for: a bug is validated seconds after it is filed,
 * before the background job has stored its vector.
 *
 * An embedding service that is absent, slow or failing yields no vector, so the
 * subject is not reported on. The validation itself must never fail over it.
 */
async function currentVectors(
  subjects: readonly DuplicateBugSubject[],
  ctx: ServiceContext,
): Promise<Map<string, { model: string; embedding: number[] }>> {
  const stored = new Map(
    (
      await withWorkspaceServiceContext(ctx.workspaceId, (tx) =>
        workItemEmbeddingRepository.findVectorsByWorkItemIds(
          subjects.map((s) => s.id),
          tx,
        ),
      )
    ).map((row) => [row.workItemId, row] as const),
  );
  const vectors = new Map<string, { model: string; embedding: number[] }>();
  const missing: { id: string; document: string }[] = [];
  for (const subject of subjects) {
    const document = composeEmbeddingDocument(subject);
    const row = stored.get(subject.id);
    if (row && row.contentHash === hashEmbeddingDocument(document)) vectors.set(subject.id, row);
    else missing.push({ id: subject.id, document });
  }
  if (missing.length === 0 || !motirAiConfigured()) return vectors;
  try {
    const batch = await embedTexts(
      missing.map((m) => m.document),
      EMBED_TIMEOUT_MS,
    );
    missing.forEach((m, i) => {
      const embedding = batch.embeddings[i]!;
      // A vector the store cannot compare would fail the query below, and with it
      // the whole validation. The write path is where that defect is reported.
      if (embedding.length === EMBEDDING_DIMENSIONS) {
        vectors.set(m.id, { model: batch.model, embedding });
      }
    });
  } catch {
    // No vector, no advisory. The write path's own job retries and reports a real fault.
  }
  return vectors;
}

/**
 * Build the duplicate-bug advisories for the not-done bugs of ONE project.
 *
 * `terminalStatusKeys` is the project's done category, already in the caller's
 * hand: a finished or cancelled twin is not work someone would do twice.
 * `excludeIds` are bugs the caller knows are going away.
 *
 * ⚠️ ADVISORY, NEVER A BLOCKER — the caller appends this to `advisories` and
 * computes `valid` / `blockers` without it.
 */
export async function buildDuplicateBugAdvisories(
  subjects: readonly DuplicateBugSubject[],
  projectId: string,
  terminalStatusKeys: ReadonlySet<string>,
  ctx: ServiceContext,
  excludeIds: readonly string[] = [],
): Promise<WorkItemDuplicateBugAdvisoryDto[]> {
  const scanned = [...subjects]
    .sort((a, b) => a.identifier.localeCompare(b.identifier))
    .slice(0, MAX_DUPLICATE_BUG_SUBJECTS);
  if (scanned.length === 0) return [];
  const vectors = await currentVectors(scanned, ctx);
  if (vectors.size === 0) return [];

  return withWorkspaceServiceContext(ctx.workspaceId, async (tx) => {
    const advisories: WorkItemDuplicateBugAdvisoryDto[] = [];
    for (const subject of scanned) {
      const vector = vectors.get(subject.id);
      if (!vector) continue;
      const neighbours = await workItemEmbeddingRepository.findNearestOpenBugs(
        {
          projectId,
          model: vector.model,
          embedding: vector.embedding,
          terminalStatusKeys: [...terminalStatusKeys],
          excludeIds: [subject.id, ...excludeIds],
          maxDistance: 1 - DUPLICATE_BUG_MIN_SIMILARITY,
          limit: MAX_DUPLICATE_BUGS_PER_ITEM,
        },
        tx,
      );
      for (const neighbour of neighbours) {
        advisories.push({
          kind: 'duplicate-bug',
          item: subject.identifier,
          severity: 'likely-duplicate-bug',
          referenced: neighbour.identifier,
          referencedStatus: neighbour.status,
          similarity: Math.round((1 - neighbour.distance) * 1000) / 1000,
        });
      }
    }
    return advisories;
  });
}
