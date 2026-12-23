import { describe, expect, it } from 'vitest';
import { answeredCommits, answerPointOf } from '@/lib/codeGraph/answerPoint';

// The commit a branch or commit read was answered at, read off the line motir-ai opens
// each section with (MOTIR-13263). The lines are copied from motir-ai's `answeredLine`
// and `movedCommitMessage`.

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const ONE = ['acme/web'];
const SET = ['acme/api', 'acme/web'];

describe('answerPointOf', () => {
  it('is the branch, the commit, or nothing', () => {
    expect(answerPointOf({ branch: 'x' })).toEqual({ branch: 'x' });
    expect(answerPointOf({ commit: A })).toEqual({ commit: A });
    expect(answerPointOf({})).toBeUndefined();
  });
});

describe('answeredCommits', () => {
  it('reads an unlabelled section as the project’s one repository', () => {
    expect(answeredCommits(`Answered at ${A}, the head of branch "x".\nhit`, ONE)).toEqual([
      { repoRef: 'acme/web', indexedSha: A },
    ]);
  });

  it('carries the head still being derived', () => {
    const line = `Answered at ${A}, the branch's newest derived head; ${B} is still being derived (branch "x").`;
    expect(answeredCommits(line, ONE)).toEqual([
      { repoRef: 'acme/web', indexedSha: A, branchHead: B },
    ]);
  });

  it('reads every labelled section, in the set’s order', () => {
    const text = `[acme/web] Answered at ${A}, the head of branch "x".\nhit\n\n[acme/api] Answered at commit ${B}.\nhit`;
    expect(answeredCommits(text, SET)).toEqual([
      { repoRef: 'acme/api', indexedSha: B },
      { repoRef: 'acme/web', indexedSha: A },
    ]);
  });

  it('a commit answered elsewhere is the commit that answered, after a moved line too', () => {
    const elsewhere = `Answered at commit ${B}, NOT at the commit you named: the code graph cannot answer this read at ${A}.`;
    const moved = `The code moved: commit ${A} is no longer kept, so this answers at ${B}, the current head of x, starting a fresh result.`;
    const want = [{ repoRef: 'acme/web', indexedSha: B }];
    expect(answeredCommits(elsewhere, ONE)).toEqual(want);
    expect(answeredCommits(`${moved}\n${elsewhere}`, ONE)).toEqual(want);
  });

  it('names no commit when the answer did not, or when the section’s repository is unknown', () => {
    expect(
      answeredCommits('Read at branch "x"; the code graph did not name the commit.', ONE),
    ).toEqual([]);
    expect(answeredCommits(`Answered at commit ${A}.`, SET)).toEqual([]);
    expect(answeredCommits(`[other/repo] Answered at commit ${A}.`, SET)).toEqual([]);
  });

  it('is not fooled by a matched line of code that says the same', () => {
    const text = `Answered at commit ${A}.\n1 match\ndocs/x.md:3: Answered at commit ${B}.`;
    expect(answeredCommits(text, ONE)).toEqual([{ repoRef: 'acme/web', indexedSha: A }]);
  });
});
