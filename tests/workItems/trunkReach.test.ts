import { describe, expect, it } from 'vitest';
import {
  reachedTrunk,
  stackedMergesCarriedBy,
  type StackedPullRequest,
} from '@/lib/workItems/trunkReach';

// MOTIR-13056 — a merge into another pull request's head branch has reached the trunk once that
// pull request merges onto it. The walk is pure; the writer and the readers are covered where
// they meet the database (`stackedMergeTrunk.test.ts`).

const t = (hour: number) => new Date(Date.UTC(2026, 11, 17, hour));

function pr(over: Partial<StackedPullRequest> & { number: number }): StackedPullRequest {
  return {
    headRef: `branch-${over.number}`,
    baseRef: 'main',
    mergedAt: t(10),
    trunkViaPullRequest: null,
    ...over,
  };
}

describe('reachedTrunk', () => {
  it('is true for a merge onto the default branch', () => {
    expect(
      reachedTrunk({ baseRef: 'main', defaultBranch: 'main', trunkViaPullRequest: null }),
    ).toBe(true);
  });

  it('is false for a merge onto a side branch nothing has carried', () => {
    expect(
      reachedTrunk({ baseRef: 'side', defaultBranch: 'main', trunkViaPullRequest: null }),
    ).toBe(false);
  });

  it('is true for a merge onto a side branch a trunk merge carried', () => {
    expect(reachedTrunk({ baseRef: 'side', defaultBranch: 'main', trunkViaPullRequest: 241 })).toBe(
      true,
    );
  });

  it('is false for an unknown base, even with a stamp: unknown is not reached', () => {
    expect(reachedTrunk({ baseRef: null, defaultBranch: 'main', trunkViaPullRequest: 241 })).toBe(
      false,
    );
  });

  it('reads the repository’s own default branch, never a literal main', () => {
    expect(
      reachedTrunk({ baseRef: 'master', defaultBranch: 'master', trunkViaPullRequest: null }),
    ).toBe(true);
    expect(
      reachedTrunk({ baseRef: 'main', defaultBranch: 'master', trunkViaPullRequest: null }),
    ).toBe(false);
  });
});

describe('stackedMergesCarriedBy — live mode (the outer is merging now)', () => {
  const outer = { number: 241, headRef: 'outer-branch', mergedAt: null };

  it('carries a pull request merged into the outer head branch (the squash case)', () => {
    const inner = pr({ number: 242, baseRef: 'outer-branch' });
    expect(stackedMergesCarriedBy(outer, [inner], { mode: 'live' })).toEqual([inner]);
  });

  it('carries a two-level stack: a pull request merged into a pull request merged into the outer', () => {
    const mid = pr({
      number: 242,
      headRef: 'mid-branch',
      baseRef: 'outer-branch',
      mergedAt: t(11),
    });
    const leaf = pr({ number: 243, baseRef: 'mid-branch', mergedAt: t(10) });
    expect(
      stackedMergesCarriedBy(outer, [leaf, mid], { mode: 'live' }).map((p) => p.number),
    ).toEqual([242, 243]);
  });

  it('does not carry a level-two merge that landed after its branch had merged', () => {
    const mid = pr({
      number: 242,
      headRef: 'mid-branch',
      baseRef: 'outer-branch',
      mergedAt: t(10),
    });
    const late = pr({ number: 243, baseRef: 'mid-branch', mergedAt: t(12) });
    expect(
      stackedMergesCarriedBy(outer, [mid, late], { mode: 'live' }).map((p) => p.number),
    ).toEqual([242]);
  });

  it('ignores a pull request merged into an unrelated branch and one merged onto the trunk', () => {
    const elsewhere = pr({ number: 250, baseRef: 'other-branch' });
    const onTrunk = pr({ number: 251, baseRef: 'main' });
    expect(stackedMergesCarriedBy(outer, [elsewhere, onTrunk], { mode: 'live' })).toEqual([]);
  });

  it('does not return a pull request an earlier settle already stamped, but walks through it', () => {
    const stamped = pr({
      number: 242,
      headRef: 'mid-branch',
      baseRef: 'outer-branch',
      trunkViaPullRequest: 241,
    });
    const under = pr({ number: 243, baseRef: 'mid-branch', mergedAt: t(9) });
    expect(stackedMergesCarriedBy(outer, [stamped, under], { mode: 'live' })).toEqual([under]);
  });

  it('terminates on a cycle of branch names', () => {
    const a = pr({ number: 242, headRef: 'a', baseRef: 'outer-branch' });
    const b = pr({ number: 243, headRef: 'outer-branch', baseRef: 'a' });
    expect(stackedMergesCarriedBy(outer, [a, b], { mode: 'live' }).map((p) => p.number)).toEqual([
      242,
    ]);
  });

  it('accepts a candidate with no recorded merge time: the order is known while merging', () => {
    const inner = pr({ number: 242, baseRef: 'outer-branch', mergedAt: null });
    expect(stackedMergesCarriedBy(outer, [inner], { mode: 'live' })).toEqual([inner]);
  });
});

describe('stackedMergesCarriedBy — settled mode (a repair reading history back)', () => {
  const outer = { number: 241, headRef: 'outer-branch', mergedAt: t(12) };

  it('carries a pull request whose recorded merge precedes the outer’s', () => {
    const inner = pr({ number: 242, baseRef: 'outer-branch', mergedAt: t(10) });
    expect(stackedMergesCarriedBy(outer, [inner], { mode: 'settled' })).toEqual([inner]);
  });

  it('leaves stranded a pull request merged into the branch AFTER the branch had merged', () => {
    const late = pr({ number: 242, baseRef: 'outer-branch', mergedAt: t(13) });
    expect(stackedMergesCarriedBy(outer, [late], { mode: 'settled' })).toEqual([]);
  });

  it('leaves a merge at the same instant undecided rather than guessing', () => {
    const same = pr({ number: 242, baseRef: 'outer-branch', mergedAt: t(12) });
    expect(stackedMergesCarriedBy(outer, [same], { mode: 'settled' })).toEqual([]);
  });

  it('does not guess when a merge time is missing', () => {
    const unknown = pr({ number: 242, baseRef: 'outer-branch', mergedAt: null });
    expect(stackedMergesCarriedBy(outer, [unknown], { mode: 'settled' })).toEqual([]);
    expect(
      stackedMergesCarriedBy(
        { ...outer, mergedAt: null },
        [pr({ number: 243, baseRef: 'outer-branch' })],
        {
          mode: 'settled',
        },
      ),
    ).toEqual([]);
  });
});
