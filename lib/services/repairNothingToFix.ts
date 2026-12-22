import type { GithubPullRequestQueueExit, Prisma } from '@/generated/prisma/client';
import type { RepairNothingToFixRefusal } from '@/lib/dispatchRuns/errors';
import { isConflictedAtCurrentHead, isOutOfDateAtCurrentHead } from '@/lib/github/mergeability';
import {
  isCiUndecidedAtHead,
  prCiStateAtHead,
  pullRequestHead,
} from '@/lib/github/pullRequestHead';
import { classOfQueueExit } from '@/lib/mergeQueue/queueExit';
import { githubPullRequestQueueExitRepository } from '@/lib/repositories/githubPullRequestQueueExitRepository';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { workItemDeliveryRepository } from '@/lib/repositories/workItemDeliveryRepository';
import { queueExitStandsAtHead } from '@/lib/workItems/deliverySet';
import { resolveDeliveredWorkItems } from './changeRequestWorkItems';

// "NOTHING TO FIX" — whether a repair of a merge-queue failure may end without a push
// (MOTIR-13180; `docs/decisions/approval-gates.md` §4 EIGHTH AMENDMENT).
//
// The agent's word is NOT the evidence. It says the pull request did not cause the queue's
// failure; this reads the pull requests and agrees only when nothing else is wrong with them:
// no failing or running checks of their own, no conflict with the base, not behind a base that
// requires it. A refusal names what is wrong, and nothing is written. Like `repairPredicate`
// it imports no service that writes a card, so the repair service and the To fix recompute can
// both stand beside it.
//
// ⚠️ THE HEAD HAS TO STILL BE THE ONE THE QUEUE FAILED. A push after the failure moved it, so
// the failure no longer stands and the CI promotion at the new head is what asks — a gate here
// would put a question about commits nobody is looking at. That is an ACCEPTED close that raises
// nothing (`headMoved`), not a refusal: the agent's claim was true when it made it.

/** Shortest reason taken: long enough to name a check and say why, short enough for a one-line
 *  flake. The server cannot judge the words; it can refuse a bare "flaky". */
export const NOTHING_TO_FIX_REASON_MIN = 20;
/** Longest reason taken — it becomes a card comment. */
export const NOTHING_TO_FIX_REASON_MAX = 4000;

export type NothingToFixVerdict =
  | {
      ok: true;
      /** Pull requests whose queue failure still stands at their head — where the gate opens. */
      standing: {
        pullRequestId: string;
        repo: string;
        number: number;
        exit: GithubPullRequestQueueExit;
      }[];
      /** True when no failure stands any more because a push moved the head: no gate. */
      headMoved: boolean;
    }
  | { ok: false; why: RepairNothingToFixRefusal; message: string };

/** The reason as it will be stored, or a refusal. */
export function readNothingToFixReason(
  reason: string | null | undefined,
): { ok: true; reason: string } | { ok: false; message: string } {
  const trimmed = (reason ?? '').trim();
  if (trimmed.length < NOTHING_TO_FIX_REASON_MIN) {
    return {
      ok: false,
      message:
        `a reason is required: name the queue's failing check and say why the pull request did ` +
        `not cause it (at least ${NOTHING_TO_FIX_REASON_MIN} characters).`,
    };
  }
  if (trimmed.length > NOTHING_TO_FIX_REASON_MAX) {
    return {
      ok: false,
      message: `the reason is over ${NOTHING_TO_FIX_REASON_MAX} characters; shorten it.`,
    };
  }
  return { ok: true, reason: trimmed };
}

const refusal = (why: RepairNothingToFixRefusal, message: string): NothingToFixVerdict => ({
  ok: false,
  why,
  message,
});

/**
 * Judge a "nothing to fix" close of one card's repair, in the caller's transaction (the
 * caller holds the pull requests' and the card's locks). Read-only.
 */
export async function evaluateNothingToFix(
  item: { id: string; status: string; archivedAt: Date | null },
  tx: Prisma.TransactionClient,
): Promise<NothingToFixVerdict> {
  // A queue failure holds the card at Implemented (§4 FIFTH AMENDMENT); anywhere else it is
  // not the card a repair of one is about.
  if (item.archivedAt !== null || item.status !== 'implemented') {
    return refusal(
      'not_implemented',
      'the card is not at Implemented, where a merge-queue failure holds it.',
    );
  }
  const deliveries = await workItemDeliveryRepository.listByWorkItemWithChecks(item.id, tx);
  const open = deliveries.filter((d) => d.pullRequest.state === 'open' && !d.pullRequest.merged);
  const exits = await githubPullRequestQueueExitRepository.findLatestByPullRequests(
    open.map((d) => d.pullRequest.id),
    tx,
  );
  const named = (d: (typeof open)[number]) =>
    `${d.repo.owner}/${d.repo.name}#${d.pullRequest.number}`;

  // Which open pull requests the queue FAILED: a `cant_land` exit, still unqueued. Whether it
  // still stands is the head's answer.
  const failedByQueue = open.filter((d) => {
    const exit = exits.get(d.pullRequest.id);
    return (
      exit !== undefined &&
      exit.requeuedAt === null &&
      exit.disposition === 'failure' &&
      classOfQueueExit(exit) === 'cant_land'
    );
  });
  if (failedByQueue.length === 0) {
    return refusal(
      'not_queue_failure',
      'no open pull request of this card has a merge-queue failure standing: this repair was not ' +
        'for one. Fix what is red, or close the repair as halted.',
    );
  }
  const standing = failedByQueue.filter((d) =>
    queueExitStandsAtHead(exits.get(d.pullRequest.id), pullRequestHead(d.pullRequest) ?? undefined),
  );
  if (standing.length === 0) {
    return { ok: true, standing: [], headMoved: true };
  }

  // Everything else about EVERY open pull request has to be clean: nothing is wrong with them
  // but the queue's verdict, which is the claim.
  for (const d of open) {
    if (prCiStateAtHead(d.pullRequest) === 'failing') {
      return refusal(
        'checks_failing',
        `${named(d)} has failing checks of its own: that is a repair, not nothing to fix.`,
      );
    }
  }
  for (const d of open) {
    if (prCiStateAtHead(d.pullRequest) === 'running' || isCiUndecidedAtHead(d.pullRequest)) {
      return refusal(
        'checks_running',
        `${named(d)} has checks still running at its head: wait for them, then decide.`,
      );
    }
  }
  for (const d of open) {
    if (isConflictedAtCurrentHead(d.pullRequest)) {
      return refusal(
        'conflicted',
        `${named(d)} conflicts with \`${d.pullRequest.baseRef}\`: merge the base and resolve it.`,
      );
    }
  }
  for (const d of open) {
    if (isOutOfDateAtCurrentHead(d.pullRequest)) {
      return refusal(
        'out_of_date',
        `${named(d)} is behind \`${d.pullRequest.baseRef}\`, which requires it to be up to date: ` +
          'merge the base and push.',
      );
    }
  }

  // There is a merge gate only in a `manual` project. A delivered card in an `auto` one keeps its
  // failure whatever a repair says (the SIXTH AMENDMENT's point 2 reads the same).
  for (const d of standing) {
    for (const ref of await resolveDeliveredWorkItems(d.pullRequest.id, tx)) {
      const mode = (await projectRepository.findPrMergeMode(ref.projectId, tx))?.prMergeMode;
      if (mode !== 'manual') {
        return refusal(
          'not_manual',
          `${ref.identifier}'s project does not use manual merge approval, so there is no merge ` +
            'gate to open again.',
        );
      }
    }
  }
  return {
    ok: true,
    headMoved: false,
    standing: standing.map((d) => ({
      pullRequestId: d.pullRequest.id,
      repo: `${d.repo.owner}/${d.repo.name}`,
      number: d.pullRequest.number,
      exit: exits.get(d.pullRequest.id)!,
    })),
  };
}
