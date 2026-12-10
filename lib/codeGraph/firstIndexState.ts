// HOW FAR HAS A REPOSITORY'S FIRST INDEX GOT? — the one reading of motir-ai's
// `firstIndex` member (MOTIR-12758 · design MOTIR-12757, design/code-context §19).
//
// A SECOND fact beside the chip, like the search answer (`searchIndexState.ts`).
// `lib/codeGraph/indexState.ts` stays the only derivation of the four states, from
// motir-core's own columns: a running first index keeps its `indexing` chip and a
// failed one its `never` chip. This module says only how far it got and, on a
// failed one, where it stopped and where a resume starts — once, here, so no
// surface reads the member itself.

import type { CodeGraphFirstIndex, CodeGraphIndexStatus } from '@/lib/ai/motirAiClient';
import type { CodeFirstIndexDTO } from '@/lib/dto/codeContext';

/** The stage's count, when the stage is counted: parse counts files, load files loaded. */
function countOf(first: CodeGraphFirstIndex) {
  if (first.stage === 'parse') return first.progress.parse;
  if (first.stage === 'load') return first.progress.load;
  return null;
}

/**
 * THE ONE DERIVATION, from a status motir-ai answered.
 *
 * `null` — draw nothing — when the status carries no first index (null, or a
 * motir-ai deployed before the member) and when it is `complete`: a finished first
 * index is the row's ordinary freshness and search lines (§19.2's last row).
 *
 * A failed one names the stage it failed at (`fetch` when the service could not
 * say) and where a resume starts (the failed stage when the service did not say).
 * `restart` is the expired case (§19.2 panel 8): the resume starts at `fetch` though
 * the failure came later, because the attempt's saved work is gone.
 */
export function deriveCodeFirstIndex(status: CodeGraphIndexStatus): CodeFirstIndexDTO | null {
  const first = status.firstIndex;
  if (!first || first.state === 'complete') return null;
  if (first.state === 'running') {
    // `complete` is never a running stage; a service that said so still has no step
    // to show, so the last one stands in.
    const stage = first.stage === 'complete' ? 'search' : first.stage;
    return {
      state: 'running',
      commit: first.commit,
      stage,
      startedAt: first.startedAt,
      count: countOf(first),
    };
  }
  const failedStage = first.failedStage ?? 'fetch';
  const resumeFrom = first.resumeFrom ?? failedStage;
  return {
    state: 'failed',
    commit: first.commit,
    failedStage,
    resumeFrom,
    restart: resumeFrom === 'fetch' && failedStage !== 'fetch',
    reason: first.reason,
    message: first.message,
    failedAt: first.failedAt,
  };
}
