import { describe, expect, it } from 'vitest';
import {
  approvalCounts,
  approvalsNeeded,
  githubReviewNote,
  githubReviewVerdict,
  type MemberApprovalInput,
} from '@/lib/approvalGates/githubApprovalCount';
import type { CountableReview } from '@/lib/approvalGates/reviewVerdict';

// THE COUNT RULE, pure (MOTIR-13013; `approval-gates.md` §12.2, §12.15) — each case of the
// card's criteria, with no database. The real-Postgres seam is
// `tests/integration/githubApprovalReviewGate.test.ts`.

let seq = 0;
function review(over: Partial<CountableReview> = {}): CountableReview {
  seq += 1;
  return {
    githubReviewId: `r${seq}`,
    reviewerGithubUserId: `u${seq}`,
    reviewerLogin: `rev${seq}`,
    state: 'approved',
    commitSha: 'aaa',
    reviewerPermission: 'write',
    submittedAt: new Date(Date.UTC(2026, 11, 18, 10, seq)),
    ...over,
  };
}

const member = (number: number, headSha = 'aaa') => ({ repo: 'acme/app', number, headSha });

function input(
  rows: CountableReview[],
  required: MemberApprovalInput['required'],
  number = 1,
  headSha = 'aaa',
): MemberApprovalInput {
  return { member: member(number, headSha), rows, required };
}

describe('approvalsNeeded', () => {
  it('uses the stored count when GitHub requires some, and ONE otherwise', () => {
    expect(approvalsNeeded({ state: 'required', count: 3 })).toBe(3);
    expect(approvalsNeeded({ state: 'none' })).toBe(1);
    expect(approvalsNeeded({ state: 'unreadable' })).toBe(1);
    expect(approvalsNeeded({ state: 'unknown' })).toBe(1);
    // A count can never lower the floor: no approval is never enough.
    expect(approvalsNeeded({ state: 'required', count: 0 })).toBe(1);
  });
});

describe('githubReviewVerdict', () => {
  it('is reviewed with exactly the required number of counting approvals', () => {
    const verdict = githubReviewVerdict([
      input([review(), review()], { state: 'required', count: 2 }),
    ]);
    expect(verdict.verdict).toBe('reviewed');
    expect(verdict.members[0]).toMatchObject({ required: 2, enough: true });
    expect(verdict.members[0]!.approvals).toHaveLength(2);
  });

  it('is pending with fewer than required, and says how many it has and needs', () => {
    const verdict = githubReviewVerdict([input([review()], { state: 'required', count: 2 })]);
    expect(verdict.verdict).toBe('pending');
    expect(verdict.members[0]).toMatchObject({ required: 2, enough: false });
    expect(verdict.members[0]!.approvals).toHaveLength(1);
  });

  it.each([
    [{ state: 'none' as const }],
    [{ state: 'unreadable' as const }],
    [{ state: 'unknown' as const }],
  ])(
    'needs one approval where the requirement is %j, and no approval is never enough',
    (required) => {
      expect(githubReviewVerdict([input([review()], required)]).verdict).toBe('reviewed');
      expect(githubReviewVerdict([input([], required)]).verdict).toBe('pending');
      expect(githubReviewVerdict([]).verdict).toBe('pending');
    },
  );

  it('judges each pull request by its own requirement', () => {
    const rows1 = [review(), review()];
    const rows2 = [review()];
    expect(
      githubReviewVerdict([
        input(rows1, { state: 'required', count: 2 }, 1),
        input(rows2, { state: 'none' }, 2),
      ]).verdict,
    ).toBe('reviewed');
    // The same one approval is too few where the second repository asks for two.
    const short = githubReviewVerdict([
      input(rows1, { state: 'required', count: 2 }, 1),
      input(rows2, { state: 'required', count: 2 }, 2),
    ]);
    expect(short.verdict).toBe('pending');
    expect(short.members.map((m) => m.enough)).toEqual([true, false]);
  });

  it('counts several approvals from one person once', () => {
    const early = review({ reviewerGithubUserId: 'same', reviewerLogin: 'ada' });
    const later = review({ reviewerGithubUserId: 'same', reviewerLogin: 'ada' });
    const verdict = githubReviewVerdict([input([early, later], { state: 'required', count: 2 })]);
    expect(verdict.verdict).toBe('pending');
    expect(verdict.members[0]!.approvals).toHaveLength(1);
  });

  it('does not count a withdrawn, dismissed, old-commit or read-only approval', () => {
    const rows = [
      // Approved, then asked for changes: the latest word wins — see the changes case below.
      review({ commitSha: 'old' }),
      review({ reviewerPermission: 'read' }),
      review({ reviewerPermission: 'unknown' }),
      review({ state: 'commented' }),
      review({ reviewerGithubUserId: 'gone' }),
      review({ reviewerGithubUserId: 'gone', state: 'dismissed' }),
    ];
    const verdict = githubReviewVerdict([input(rows, { state: 'required', count: 1 })]);
    expect(verdict.verdict).toBe('pending');
    expect(verdict.members[0]!.approvals).toHaveLength(0);
  });

  it('stops being reviewed when a withdrawal leaves too few', () => {
    const a = review({ reviewerGithubUserId: 'a' });
    const b = review({ reviewerGithubUserId: 'b' });
    const required = { state: 'required', count: 2 } as const;
    expect(githubReviewVerdict([input([a, b], required)]).verdict).toBe('reviewed');
    const bWithdrawn = review({ reviewerGithubUserId: 'b', state: 'dismissed' });
    expect(githubReviewVerdict([input([a, b, bWithdrawn], required)]).verdict).toBe('pending');
  });

  it('follows a changed requirement with no new approval', () => {
    const rows = [review()];
    expect(githubReviewVerdict([input(rows, { state: 'required', count: 2 })]).verdict).toBe(
      'pending',
    );
    expect(githubReviewVerdict([input(rows, { state: 'required', count: 1 })]).verdict).toBe(
      'reviewed',
    );
    expect(githubReviewVerdict([input(rows, { state: 'required', count: 3 })]).verdict).toBe(
      'pending',
    );
  });

  it('sends the item back when one reviewer requests changes, however many others approved', () => {
    const rows = [
      review(),
      review(),
      review(),
      review({ state: 'changes_requested', reviewerLogin: 'grumpy' }),
    ];
    const verdict = githubReviewVerdict([input(rows, { state: 'required', count: 2 })]);
    expect(verdict.verdict).toBe('changes_requested');
    expect(verdict).toMatchObject({ decider: { reviewerLogin: 'grumpy' } });
  });

  it('lets a reviewer who requested changes and then approved count as an approval', () => {
    const first = review({ reviewerGithubUserId: 'x', state: 'changes_requested' });
    const second = review({ reviewerGithubUserId: 'x', state: 'approved' });
    expect(githubReviewVerdict([input([first, second], { state: 'none' })]).verdict).toBe(
      'reviewed',
    );
  });

  it('names every reviewer once, across pull requests, newest first', () => {
    const shared = { reviewerGithubUserId: 'both', reviewerLogin: 'both' };
    const verdict = githubReviewVerdict([
      input([review(shared), review({ reviewerLogin: 'only1' })], { state: 'none' }, 1),
      input([review(shared)], { state: 'none' }, 2),
    ]);
    expect(verdict.verdict).toBe('reviewed');
    if (verdict.verdict !== 'reviewed') return;
    expect(verdict.reviewers.map((r) => r.reviewerLogin).sort()).toEqual(['both', 'only1']);
  });
});

describe('approvalCounts and githubReviewNote', () => {
  it('reads the approvals at the member head only', () => {
    const [count] = approvalCounts([
      input([review(), review({ commitSha: 'zzz' })], { state: 'none' }),
    ]);
    expect(count!.approvals).toHaveLength(1);
    expect(count!.requiredState).toBe('none');
  });

  it('writes a note naming every reviewer of every pull request', () => {
    const verdict = githubReviewVerdict([
      input(
        [
          review({ reviewerLogin: 'ada', commitSha: 'abc' }),
          review({ reviewerLogin: 'bo', commitSha: 'abc' }),
        ],
        { state: 'required', count: 2 },
        7,
        'abc',
      ),
    ]);
    if (verdict.verdict !== 'reviewed') throw new Error('expected reviewed');
    const note = githubReviewNote(verdict);
    expect(note).toContain('acme/app#7@abc — approved on GitHub by');
    expect(note).toContain('@ada');
    expect(note).toContain('@bo');
    expect(note).toContain('(2 of 2 required)');
  });
});
