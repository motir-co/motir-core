// WHAT THE ROW SAYS ABOUT PRECISE READING — the one reading of motir-ai's
// `preciseSkip` member (MOTIR-13140 · design MOTIR-13138, design/code-context §20).
//
// Like `firstIndexState.ts` it decides nothing about the chip: it turns the member
// into the line the row draws, once, so no surface reads the member itself.

import type { CodeGraphIndexStatus } from '@/lib/ai/motirAiClient';
import type { CodePreciseSkipDTO } from '@/lib/dto/codeContext';
import { folderListInForce, skipNameOfRoot } from './skippedFolders';

/**
 * `null` — draw nothing — when the status carries no `preciseSkip` (a motir-ai deployed
 * before it, or no mapping for the repository). `no_indexer` when no indexer covers any
 * language of the repository (`covered === false`, §20.6 panel 9); `covered === null` is
 * "nothing indexed yet to judge" and reads as the ordinary line.
 */
export function derivePreciseSkip(status: CodeGraphIndexStatus): CodePreciseSkipDTO | null {
  const skip = status.preciseSkip;
  if (!skip) return null;
  if (skip.covered === false) return { state: 'no_indexer' };
  const { defaults, stopped, added } = skip.folders;
  const run = skip.failedRun;
  return {
    state: 'reading',
    projectCount: skip.latestCommit?.read.length ?? 0,
    folderCount: folderListInForce(defaults, stopped, added).length,
    failure: run === null ? null : { ...run, skipName: skipNameOfRoot(run.root) },
  };
}
