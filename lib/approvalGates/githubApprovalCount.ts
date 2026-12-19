import type { RequiredApprovalsDto } from '@/lib/dto/github';
import {
  countableReviewsAtHead,
  type CountableReview,
  type DeliverySetMember,
} from './reviewVerdict';

/** The part of a set member the count reads. */
export type CountedMember = Pick<DeliverySetMember, 'repo' | 'number' | 'headSha'>;

// A WORK ITEM IS REVIEWED WHEN EACH OF ITS PULL REQUESTS HAS THE NUMBER OF GITHUB APPROVALS ITS
// REPOSITORY REQUIRES (MOTIR-13013; `docs/decisions/approval-gates.md` §12.2 and §12.15, which
// reverse §12.2's *"a GitHub review never decides the agent review"*).
//
// Pure, no I/O, and ITS OWN MODULE for the reason `reviewVerdict.ts` gives: the review state
// (a read), the review gate's answer (a write) and the tests all read the SAME rule, and two
// spellings of it is how a badge and a gate come to disagree about one item.
//
// ⚠️ IT COUNTS, IT DOES NOT DECIDE WHICH REVIEWS COUNT. `countableReviewsAtHead` already says
// that — the latest word of each reviewer, at the current commit, from someone who can write,
// not withdrawn and not dismissed — and its rules stay as they are. A reviewer is ONE row there,
// so several approvals from one person already count once.
//
// ⚠️ IT NEVER APPROVES OR MERGES. It answers *is this reviewed?*; the approve-and-merge
// question is a person's press (MOTIR-13001).

/**
 * How many counting approvals one pull request needs. The branch's stored answer decides when
 * it is `required`; where GitHub asks for none (`none`), could not be read (`unreadable`) or has
 * not been read yet (`unknown`), ONE counting approval is enough — and no approval never is.
 */
export function approvalsNeeded(required: RequiredApprovalsDto): number {
  return required.state === 'required' ? Math.max(1, required.count) : 1;
}

/** One member of the set, with its reviews and what its branch requires. */
export interface MemberApprovalInput {
  member: CountedMember;
  rows: readonly CountableReview[];
  required: RequiredApprovalsDto;
}

/** What one pull request has, against what it needs. */
export interface MemberApprovalCount {
  member: CountedMember;
  /** The counting approvals at the member's head, newest first — one per reviewer. */
  approvals: CountableReview[];
  /** The stored answer, so a surface can tell *none required* from *could not be read*. */
  requiredState: RequiredApprovalsDto['state'];
  /** The number the rule uses ({@link approvalsNeeded}), never below 1. */
  required: number;
  enough: boolean;
}

/** What a set's GitHub reviews say about whether it is reviewed. */
export type GithubReviewVerdict =
  /** Someone requested changes at the current commit — the item is sent back, however many
   *  others approved. */
  | { verdict: 'changes_requested'; decider: CountableReview; members: MemberApprovalCount[] }
  /** Every pull request has enough counting approvals. */
  | { verdict: 'reviewed'; members: MemberApprovalCount[]; reviewers: CountableReview[] }
  /** At least one pull request has too few. */
  | { verdict: 'pending'; members: MemberApprovalCount[] };

function newestFirst(a: CountableReview, b: CountableReview): number {
  const byTime = b.submittedAt.getTime() - a.submittedAt.getTime();
  return byTime !== 0 ? byTime : b.githubReviewId.localeCompare(a.githubReviewId);
}

/** Each member's count, in the set's own order. */
export function approvalCounts(members: readonly MemberApprovalInput[]): MemberApprovalCount[] {
  return members.map(({ member, rows, required }) => {
    const approvals = countableReviewsAtHead(rows, member.headSha)
      .filter((review) => review.state === 'approved')
      .sort(newestFirst);
    const needed = approvalsNeeded(required);
    return {
      member,
      approvals,
      requiredState: required.state,
      required: needed,
      enough: approvals.length >= needed,
    };
  });
}

/**
 * THE RULE. A request for changes at the current commit, on ANY member, wins over every
 * approval (as `setVerdict` has it); otherwise the set is reviewed when EVERY member has at
 * least the number of counting approvals ITS repository requires — each judged by its own.
 * An empty set is never reviewed.
 */
export function githubReviewVerdict(members: readonly MemberApprovalInput[]): GithubReviewVerdict {
  const counts = approvalCounts(members);
  const changes = members
    .flatMap(({ member, rows }) =>
      countableReviewsAtHead(rows, member.headSha).filter((r) => r.state === 'changes_requested'),
    )
    .sort(newestFirst);
  if (changes.length > 0) {
    return { verdict: 'changes_requested', decider: changes[0]!, members: counts };
  }
  if (counts.length === 0 || counts.some((count) => !count.enough)) {
    return { verdict: 'pending', members: counts };
  }
  // Every approval the verdict rests on, once per person, newest first.
  const seen = new Set<string>();
  const reviewers = counts
    .flatMap((count) => count.approvals)
    .sort(newestFirst)
    .filter((review) => {
      if (seen.has(review.reviewerGithubUserId)) return false;
      seen.add(review.reviewerGithubUserId);
      return true;
    });
  return { verdict: 'reviewed', members: counts, reviewers };
}

/** The note a review answered on GitHub records: every reviewer, and the commits. */
export function githubReviewNote(verdict: Extract<GithubReviewVerdict, { verdict: 'reviewed' }>) {
  return verdict.members
    .map(
      ({ member, approvals, required }) =>
        `${member.repo}#${member.number}@${member.headSha} — approved on GitHub by ${approvals
          .map((review) => `@${review.reviewerLogin}`)
          .join(', ')} (${approvals.length} of ${required} required)`,
    )
    .join('\n');
}
