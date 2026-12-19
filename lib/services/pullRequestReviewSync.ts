import { DECIDED_WITHOUT_A_READER } from '@/lib/approvalGates/stamp';
import {
  githubReviewNote,
  githubReviewVerdict,
  type MemberApprovalInput,
} from '@/lib/approvalGates/githubApprovalCount';
import { githubBranchApprovalService, branchApprovalKey } from './githubBranchApprovalService';
import {
  parseDeliverySetVersion,
  setVerdict,
  type CountableReview,
  type DeliverySetMember,
  type MemberReviews,
} from '@/lib/approvalGates/reviewVerdict';
import {
  ApprovalGateAlreadyDecidedError,
  ApprovalGateSupersededError,
} from '@/lib/approvalGates/errors';
import { approvalGateRepository } from '@/lib/repositories/approvalGateRepository';
import { githubIdentityRepository } from '@/lib/repositories/githubIdentityRepository';
import { githubPullRequestReviewRepository } from '@/lib/repositories/githubPullRequestReviewRepository';
import { workItemDeliveryRepository } from '@/lib/repositories/workItemDeliveryRepository';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import { workspaceMembershipRepository } from '@/lib/repositories/workspaceMembershipRepository';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import type { Prisma } from '@/generated/prisma/client';
import { approvalGatesService } from './approvalGatesService';
import { resolveRunTargetFor } from './runTarget';

// A REVIEW DECIDES THE SET (Story MOTIR-4910 · MOTIR-5597;
// `docs/decisions/approval-gates.md` §8 FOURTH AMENDMENT, decisions 1, 2, 3 and 8).
//
// Recorded reviews in; a decision on the RUN TARGET's one approve-to-merge gate out. The
// rule itself is pure and lives in `reviewVerdict.ts`; this module is the part that needs a
// database: which gate, whose reviews, and who Motir records and acts as.
//
// ── WHY TWO REVIEWS ARRIVING AT ONCE IS SAFE, stated rather than assumed ──────────────
// A card's two members can be approved simultaneously, and each delivery is evaluated after
// its OWN review row has committed. So whichever evaluation runs second reads both rows and
// sees the complete set; the one that ran first saw an incomplete set and correctly returned
// `pending`. If they overlap exactly, both may compute `changes_requested` — and the DOOR's
// row lock settles it: one decides, the other meets `ApprovalGateAlreadyDecidedError` and
// reports `already_decided`. An approval decides nothing here (MOTIR-13001).
//
// The defeat condition worth testing is therefore not the lock (which is the door's) but
// the READ: an evaluation that read reviews BEFORE its own row committed would see an
// incomplete set and leave the gate awaiting with nobody left to wake it. That is what the
// concurrent test pins.
//
// ⚠️ IT NEVER CREATES OR WITHDRAWS A GATE. Raising is `pullRequestApprovalGates`'s, on green,
// and withdrawing is its head-move / close / set-change arms'. This module only decides one
// that already exists.

const KIND = 'pull_request_approval' as const;
const REVIEW_KIND = 'agent_review' as const;

/** What one gate's evaluation concluded. */
export type ReviewEvaluationOutcome =
  | 'decided_changes_requested'
  | 'pending'
  /** The card has no awaiting approve-to-merge gate — the ordinary state before CI is green,
   *  and in an `auto` project, where no gate is ever raised (decision 10). */
  | 'no_awaiting_gate'
  /** Somebody — or some earlier review — already answered it. First decision stands. */
  | 'already_decided'
  /** The set changed under the question, so it was withdrawn. */
  | 'superseded'
  /** Every member is approved on GitHub at its current head. The approval stays recorded and
   *  nothing else happens: it neither answers the approve-and-merge question nor merges
   *  (MOTIR-13001). */
  | 'approved_on_github'
  /** The card's `agent_review` gate was awaiting and enough GitHub approvals answered it
   *  (MOTIR-13013): the review is no longer asked for at those commits, and the approve-and-
   *  merge question is raised the way a passed review raises it. It approves nothing itself. */
  | 'review_answered_on_github';

export interface ReviewEvaluation {
  workItemId: string;
  gateId: string | null;
  outcome: ReviewEvaluationOutcome;
}

interface Ctx {
  userId: string;
  workspaceId: string;
}

/** The gate, its members and the reviews stored against them — everything the verdict needs,
 *  read in ONE pass. */
interface GateReviewSet {
  gateId: string;
  workItemId: string;
  workspaceId: string;
  members: MemberReviews[];
  /** Every member's pull-request row id, in the gate's own order. */
  memberPullRequestIds: string[];
  /** What each review SAID, by `githubReviewId` — kept beside the verdict rather than
   *  inside it, because the verdict reads a review's standing and never its text. */
  bodies: Map<string, string | null>;
}

/**
 * Read one card's awaiting gate and the reviews for every member of the set it asked about.
 *
 * ⚠️ ONE `listForPullRequests` CALL PER GATE, however many members the set has — the read is
 * keyed on the pull-request ids, not looped over them. A set spanning four repositories is
 * one query, not four.
 */
async function readGateReviewSet(
  workItemId: string,
  tx: Prisma.TransactionClient,
): Promise<GateReviewSet | null> {
  const gate = (await approvalGateRepository.findAwaitingByWorkItem(workItemId, tx)).find(
    (row) => row.kind === KIND,
  );
  if (!gate) return null;

  const asked = parseDeliverySetVersion(gate.subjectVersion);
  if (asked.length === 0) return null;

  // Match each member the gate NAMED to the card's current delivery rows. A member the card
  // no longer delivers simply finds no row: the set then cannot be complete, the verdict is
  // `pending`, and the withdraw path — not this one — is what retires the question.
  const deliveries = await workItemDeliveryRepository.listByWorkItemWithChecks(workItemId, tx);
  const byKey = new Map(
    deliveries.map((d) => [`${d.repo.owner}/${d.repo.name}#${d.pullRequest.number}`, d]),
  );

  const pairs: { member: DeliverySetMember; pullRequestId: string }[] = [];
  for (const member of asked) {
    const delivery = byKey.get(`${member.repo}#${member.number}`);
    if (!delivery) return null;
    pairs.push({ member, pullRequestId: delivery.githubPullRequestId });
  }

  const rows = await githubPullRequestReviewRepository.listForPullRequests(
    pairs.map((p) => p.pullRequestId),
    tx,
  );
  const byPullRequest = new Map<string, CountableReview[]>();
  for (const row of rows) {
    const list = byPullRequest.get(row.githubPullRequestId) ?? [];
    list.push(row);
    byPullRequest.set(row.githubPullRequestId, list);
  }

  return {
    gateId: gate.id,
    workItemId,
    workspaceId: gate.workspaceId,
    members: pairs.map(({ member, pullRequestId }) => ({
      member,
      rows: byPullRequest.get(pullRequestId) ?? [],
    })),
    memberPullRequestIds: pairs.map((p) => p.pullRequestId),
    bodies: new Map(rows.map((row) => [row.githubReviewId, row.body])),
  };
}

/**
 * THE REVIEW GATE ANSWERED BY GITHUB (MOTIR-13013; `approval-gates.md` §12.2, §12.15).
 *
 * With the project's Review on, an awaiting `agent_review` gate asks for a review before the
 * merge question. GitHub approval means the item is reviewed, and the repository's own
 * required-approvals setting says when: once EVERY member of the gate's set has the number of
 * counting approvals its repository requires, the gate is approved — under the authority
 * `github_review`, with a note naming every reviewer — and the door raises the ordinary flow
 * for the same version, exactly as after any passed review. The approvals may have been given
 * before CI was green or before the review was asked for: the reviews are stored whether or
 * not a gate exists, and this reads them when the gate does.
 *
 * ⚠️ IT DECIDES NOTHING ELSE. A request for changes on GitHub is `evaluateOne`'s, and an
 * approval never merges (MOTIR-13001). A gate that is not awaiting is somebody's answer
 * already — in particular a review agent's send-back stands until a person dismisses it.
 */
async function answerReviewFromGithub(
  workItemId: string,
  workspaceId: string,
): Promise<ReviewEvaluation | null> {
  const systemCtx: Ctx = { userId: '', workspaceId };
  const read = await withWorkspaceContext(systemCtx, async (tx) => {
    const gate = (await approvalGateRepository.findAwaitingByWorkItem(workItemId, tx)).find(
      (row) => row.kind === REVIEW_KIND,
    );
    if (!gate) return null;
    const asked = parseDeliverySetVersion(gate.subjectVersion);
    if (asked.length === 0) return null;
    const deliveries = await workItemDeliveryRepository.listByWorkItemWithChecks(workItemId, tx);
    const byKey = new Map(
      deliveries.map((d) => [`${d.repo.owner}/${d.repo.name}#${d.pullRequest.number}`, d]),
    );
    const matched: { member: DeliverySetMember; delivery: (typeof deliveries)[number] }[] = [];
    for (const member of asked) {
      const delivery = byKey.get(`${member.repo}#${member.number}`);
      if (!delivery) return null;
      matched.push({ member, delivery });
    }
    const rows = await githubPullRequestReviewRepository.listForPullRequests(
      matched.map((m) => m.delivery.githubPullRequestId),
      tx,
    );
    const { byBranch } = await githubBranchApprovalService.readForRows(
      matched.map(({ delivery }) => ({
        repoId: delivery.pullRequest.repoId,
        baseRef: delivery.pullRequest.baseRef,
        state: delivery.pullRequest.state,
        merged: delivery.pullRequest.merged,
      })),
      tx,
    );
    const inputs: MemberApprovalInput[] = matched.map(({ member, delivery }) => ({
      member,
      rows: rows.filter((row) => row.githubPullRequestId === delivery.githubPullRequestId),
      required:
        delivery.pullRequest.baseRef === null
          ? { state: 'unknown' }
          : (byBranch.get(
              branchApprovalKey(delivery.pullRequest.repoId, delivery.pullRequest.baseRef),
            ) ?? {
              state: 'unknown',
            }),
    }));
    const verdict = githubReviewVerdict(inputs);
    if (verdict.verdict !== 'reviewed') return { gateId: gate.id, answer: null };
    const decider = verdict.reviewers[0]!;
    const actors = await resolveActors(decider.reviewerGithubUserId, gate.workspaceId, tx);
    return { gateId: gate.id, answer: { verdict, decider, actors } };
  });

  if (!read) return null;
  if (!read.answer || !read.answer.actors) {
    return { workItemId, gateId: read.gateId, outcome: 'pending' };
  }
  const { verdict, decider, actors } = read.answer;
  const ctx: Ctx = { userId: actors.writerUserId, workspaceId };
  try {
    await approvalGatesService.decide(
      {
        gateId: read.gateId,
        decision: 'approve',
        // The reason a review is waved through must be given (§12.3); here it names every
        // reviewer and the commits they approved.
        noteMd: githubReviewNote(verdict),
        source: 'github',
        stamp: DECIDED_WITHOUT_A_READER,
      },
      ctx,
      {
        synced: {
          reviewerGithubUserId: decider.reviewerGithubUserId,
          reviewerLogin: decider.reviewerLogin,
        },
      },
    );
  } catch (err) {
    if (err instanceof ApprovalGateAlreadyDecidedError) {
      return { workItemId, gateId: read.gateId, outcome: 'already_decided' };
    }
    if (err instanceof ApprovalGateSupersededError) {
      return { workItemId, gateId: read.gateId, outcome: 'superseded' };
    }
    throw err;
  }
  return { workItemId, gateId: read.gateId, outcome: 'review_answered_on_github' };
}

/** Who Motir records as the DECIDER, and who it writes the status AS (decisions 3 and 5). */
async function resolveActors(
  reviewerGithubUserId: string,
  workspaceId: string,
  tx: Prisma.TransactionClient,
): Promise<{ writerUserId: string } | null> {
  const identity = await githubIdentityRepository.findByGithubUserId(reviewerGithubUserId, tx);
  const member = identity
    ? await workspaceMembershipRepository.findByUserAndWorkspaceInTx(
        identity.userId,
        workspaceId,
        tx,
      )
    : null;
  if (member && identity) return { writerUserId: identity.userId };

  // The reviewer is not a Motir member, so somebody else has to be entitled to write the
  // status. The workspace OWNER is the fallback `changeRequestStatusSync` already uses for a
  // webhook-driven move, and reusing it keeps one answer to "who writes when nobody clicked".
  const owner = await workspaceMembershipRepository.findStandInManagerByWorkspace(workspaceId, tx);
  return owner ? { writerUserId: owner.userId } : null;
}

/** Decide one gate from its set's reviews: a request for changes is applied; an approval is only recorded. */
async function evaluateOne(workItemId: string, workspaceId: string): Promise<ReviewEvaluation> {
  const systemCtx: Ctx = { userId: '', workspaceId };

  // PASS 1 — read, in a transaction of its own. The decision is a SECOND transaction (the
  // door's), which is what keeps this read off the gate's row lock.
  const read = await withWorkspaceContext(systemCtx, async (tx) => {
    const set = await readGateReviewSet(workItemId, tx);
    if (!set) return null;
    const verdict = setVerdict(set.members);
    if (verdict.verdict === 'pending') {
      return { set, verdict, actors: null, approvedOnGithub: false as const };
    }
    // ⚠️ AN APPROVAL ON GITHUB DECIDES NOTHING (MOTIR-13001; `approval-gates.md` §8's
    // TENTH AMENDMENT). It is recorded, and the approve-and-merge question is answered only by
    // a person's press in Motir (or, in an `auto` project, never asked). So an approved set
    // returns here without a decision, a status write or a merge; a request for changes
    // below is still applied.
    if (verdict.verdict === 'approved') {
      return { set, verdict, actors: null, approvedOnGithub: true as const };
    }
    const actors = await resolveActors(verdict.decider.reviewerGithubUserId, set.workspaceId, tx);
    return { set, verdict, actors, approvedOnGithub: false as const };
  });

  if (!read) return { workItemId, gateId: null, outcome: 'no_awaiting_gate' };
  const { set, verdict, actors, approvedOnGithub } = read;
  if (approvedOnGithub) return { workItemId, gateId: set.gateId, outcome: 'approved_on_github' };
  if (verdict.verdict === 'pending') {
    return { workItemId, gateId: set.gateId, outcome: 'pending' };
  }
  if (!actors) {
    // No member and no owner: nobody can author the status write. The reviews stay recorded
    // and the next evaluation tries again — exactly what `changeRequestStatusSync` does.
    return { workItemId, gateId: set.gateId, outcome: 'pending' };
  }

  const decision = 'request_changes';
  // ⚠️ A REFUSAL SAYS WHY — and on GitHub, what the reviewer WROTE is the why (ADR §10b,
  // MOTIR-6074). The deciding review's body becomes the gate's reason; a review with no
  // text records NULL, which a surface reads as *no reason given on GitHub*. This path is
  // never refused for an empty reason: the door keys that rule on a source somebody
  // PRESSED, and nobody pressed this in Motir.
  const noteMd = set.bodies.get(verdict.decider.githubReviewId) ?? null;
  const ctx: Ctx = { userId: actors.writerUserId, workspaceId: set.workspaceId };

  try {
    await approvalGatesService.decide(
      // A reviewer on GitHub: no Motir page was rendered, so there is no stamp to
      // hand back (MOTIR-5234). The door's state refusals still apply.
      { gateId: set.gateId, decision, source: 'github', noteMd, stamp: DECIDED_WITHOUT_A_READER },
      ctx,
      {
        synced: {
          reviewerGithubUserId: verdict.decider.reviewerGithubUserId,
          reviewerLogin: verdict.decider.reviewerLogin,
        },
      },
    );
  } catch (err) {
    // Both are ORDINARY answers on this path, not failures: a gate somebody already decided,
    // or one withdrawn under the question. They are reported as outcomes and never rethrown,
    // so a redelivery is harmless.
    if (err instanceof ApprovalGateAlreadyDecidedError) {
      return { workItemId, gateId: set.gateId, outcome: 'already_decided' };
    }
    if (err instanceof ApprovalGateSupersededError) {
      return { workItemId, gateId: set.gateId, outcome: 'superseded' };
    }
    throw err;
  }

  return { workItemId, gateId: set.gateId, outcome: 'decided_changes_requested' };
}

/**
 * Evaluate every card ONE pull request delivers — the arm a `pull_request_review` delivery
 * runs after recording its row.
 *
 * ⚠️ IT EVALUATES THE RUN TARGET, NOT THE CARD THE PULL REQUEST NAMES. A child card that the
 * same pull requests deliver has no gate of its own (MOTIR-5479, decision 1); its ancestor's
 * gate is the one a review decides, and resolving it here is what makes a review on a
 * child's pull request reach the question a person is actually asked.
 */
export async function evaluateForPullRequest(
  githubPullRequestId: string,
  workspaceId: string,
): Promise<ReviewEvaluation[]> {
  const targets = await withWorkspaceContext({ userId: '', workspaceId }, async (tx) => {
    const deliveries = await workItemDeliveryRepository.listByPullRequest(githubPullRequestId, tx);
    const ids = new Set<string>();
    for (const delivery of deliveries) {
      const item = await workItemRepository.findById(delivery.workItemId, tx);
      if (!item) continue;
      const runTarget = await resolveRunTargetFor(item, tx);
      ids.add(runTarget.kind === 'ancestor' ? runTarget.holder.id : item.id);
    }
    return [...ids];
  });

  const evaluations: ReviewEvaluation[] = [];
  for (const workItemId of targets) {
    // The review gate first: with Review on, a card waits on it, not on the merge gate.
    const answered = await answerReviewFromGithub(workItemId, workspaceId);
    if (answered) {
      evaluations.push(answered);
      continue;
    }
    evaluations.push(await evaluateOne(workItemId, workspaceId));
  }
  return evaluations;
}

/**
 * Evaluate ONE run target — decision 8's arm.
 *
 * Reviews are recorded whether or not a gate exists, so an approval given while CI was still
 * running has nowhere to be applied. When the gate is finally raised, THIS is what applies
 * the reviews that were already there, and the reviewer is never asked a second time.
 */
export async function evaluateForWorkItem(
  workItemId: string,
  workspaceId: string,
): Promise<ReviewEvaluation> {
  const answered = await answerReviewFromGithub(workItemId, workspaceId);
  // A card waiting on its review has no merge gate to evaluate, so this is its whole answer.
  if (answered) return answered;
  return evaluateOne(workItemId, workspaceId);
}

/**
 * The post-raise evaluation, wrapped so it can never fail its caller (decision 8).
 *
 * ⚠️ BEST-EFFORT BY DESIGN. The promotion that raised the gate has COMMITTED by the time this
 * runs; throwing here would fail a request whose real work is already done, and the card
 * would read as un-promoted when it is not. A failure is logged with the card, and the next
 * review event evaluates again — the reviews are still recorded, so nothing is lost.
 */
export async function evaluateAfterRaise(workItemId: string, workspaceId: string): Promise<void> {
  try {
    await evaluateForWorkItem(workItemId, workspaceId);
  } catch (err) {
    console.warn('[pullRequestReviewSync] post-raise evaluation failed', {
      workItemId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
