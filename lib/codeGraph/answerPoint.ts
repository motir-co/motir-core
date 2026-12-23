// WHERE A CODE-GRAPH ANSWER WAS TAKEN, when the read named a branch or a commit
// (MOTIR-13263). A default-branch read's commit comes from core's own mirror of the
// repository; the mirror holds no other branch, so for these reads the only source is
// the answer itself: motir-ai opens each repository's section with a line naming the
// commit (motir-ai `src/llm/codeGraphAnswerPoint.ts`, `answeredLine`).
//
// ⚠️ MIRRORED, NOT IMPORTED — motir-ai is another repository, so a change to that line
// is a change here too. A line this does not recognise yields NO commit: the default
// branch's commit is never put in its place.

import type { CodeGraphCommitDTO } from '@/lib/dto/codeGraphRead';

/** The branch or commit a read names instead of the default branch; never both. */
export type CodeGraphAnswerPoint = { branch: string } | { commit: string };

/** The point a call names, or `undefined` for a default-branch read. */
export function answerPointOf(args: {
  branch?: string;
  commit?: string;
}): CodeGraphAnswerPoint | undefined {
  if (args.branch !== undefined) return { branch: args.branch };
  if (args.commit !== undefined) return { commit: args.commit };
  return undefined;
}

// A section starts the text or follows a blank line, and carries its repository's
// label when the project has several. A retired commit's "The code moved" line may
// stand before the line naming the commit.
const ANSWERED =
  /(?:^|\n\n)(?:\[([^\]\s]+)\] )?(?:The code moved: [^\n]*\n)?Answered at (?:commit )?([0-9a-f]{40})(?:, the branch's newest derived head; ([0-9a-f]{40}) is still being derived)?/g;

/**
 * The commit each repository's section was answered at, in set order. A repository
 * that refused the read, or whose answer named no commit, is left out.
 */
export function answeredCommits(text: string, repoSet: readonly string[]): CodeGraphCommitDTO[] {
  const byRepo = new Map<string, CodeGraphCommitDTO>();
  for (const [, label, commit, branchHead] of text.matchAll(ANSWERED)) {
    // An unlabelled section is a project with one repository.
    const repoRef = label ?? (repoSet.length === 1 ? repoSet[0] : undefined);
    if (repoRef === undefined || commit === undefined || byRepo.has(repoRef)) continue;
    byRepo.set(repoRef, { repoRef, indexedSha: commit, ...(branchHead ? { branchHead } : {}) });
  }
  return repoSet.flatMap((repoRef) => byRepo.get(repoRef) ?? []);
}
