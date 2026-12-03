// DOES A REPOSITORY'S SEARCH ANSWER? — the one reading of motir-ai's
// `indexedCommit.searchIndex` (Bug MOTIR-12245 · design MOTIR-12506,
// design/code-context/design-notes.md §18).
//
// motir-codegraph answers a repository `indexed` as soon as its default branch has
// a published layer, while search and explore answer `503 graph_warming` until
// every layer of that commit's chain is search-indexed. `lib/codeGraph/indexState.ts`
// derives the four index states from motir-core's own columns and cannot see this:
// the columns know only the published commit. So the search answer is a SECOND,
// independent fact about the repository — a current graph can be unsearchable and a
// stale one searchable — and it is derived here, once, for the `/code` row and for
// `get_code_health` alike. Neither surface reads the member itself.

import type { CodeGraphIndexStatus } from '@/lib/ai/motirAiClient';
import type { CodeSearchIndexDTO } from '@/lib/dto/codeContext';

/**
 * THE ONE DERIVATION, from a status motir-ai answered.
 *
 * ⚠️ `answeringCommit`, NOT `state`, DECIDES (§18.1). A `building` index whose
 * older head still answers is the normal rebuild: search answers from the old
 * index, so it is `answering` and the row draws nothing. Only a null
 * `answeringCommit` is a search that cannot answer, and then:
 *
 *  - `building` WITH a `job` → `building` (§18.2 state 2): something is building
 *    it and nothing older answers — progress, not a defect;
 *  - anything else → `missing` (state 3). `missing` is codegraph's "nothing will
 *    complete it until a refresh queues a job", and `building` with no `job` is the
 *    same fact seen a moment earlier, which motir-ai already answers the same way.
 *
 * `null` when the status says nothing about search: no published commit, or a
 * service deployed before the member (state 5, which reads as today).
 */
export function deriveCodeSearchIndex(status: CodeGraphIndexStatus): CodeSearchIndexDTO | null {
  const searchIndex = status.indexedCommit?.searchIndex ?? null;
  if (searchIndex === null) return null;
  if (searchIndex.answeringCommit !== null) {
    return { state: 'answering', answeringCommit: searchIndex.answeringCommit };
  }
  if (searchIndex.state === 'building' && searchIndex.job !== null) {
    return { state: 'building', job: searchIndex.job, lastFailure: searchIndex.lastFailure };
  }
  return {
    state: 'missing',
    incompleteLayers: searchIndex.incompleteLayers,
    incompleteSince: searchIndex.incompleteSince,
    lastFailure: searchIndex.lastFailure,
  };
}

/**
 * What a PLANNING ENVELOPE says about a repository's search (MOTIR-12246): the
 * derivation's state, for motir-ai's pre-session gate (`codeSearchGate.ts`) to
 * stop on `building` / `missing`.
 *
 * ⚠️ `unavailable` AND "NOT READ" ARE BOTH SILENCE (`undefined`), never a block. A
 * failed status read is no evidence the search cannot answer, and the gate's rule is
 * that an entry nobody sent does not stop a person's planning; a service outage is
 * the code tools' own `graph_unavailable` answer.
 */
export type CodeSearchIndexFact = 'answering' | 'building' | 'missing';

export function searchIndexFact(
  answer: CodeSearchIndexDTO | null | undefined,
): CodeSearchIndexFact | undefined {
  if (!answer || answer.state === 'unavailable') return undefined;
  return answer.state;
}
