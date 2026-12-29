// The REVIEW RUN's own refusals (Story MOTIR-1626 · MOTIR-6821; ADR
// `docs/decisions/hosted-agent-run.md` §8.2 / §8.4, `approval-gates.md` §12.3 / §12.5).
//
// Raised by `agentReviewRunService` — the review prompt read and the verdict route —
// and mapped to v1 statuses by CODE in `lib/api/v1/errors.ts`'s `DOMAIN_ERROR_STATUS`.
// A refusal of the card BINDING (a review run's token naming another card) is not here:
// it is the shared `DISPATCH_RUN_TOKEN_OUT_OF_SCOPE`, raised by `runTokenScopeService`
// exactly as for every other run-token route.

import { describeVersionDifference } from './versionDifference';

/**
 * 403 — the caller is not a REVIEW run's own credential. Both review routes answer only
 * the token of a `command: review` run (`hosted-agent-run.md` §3's pointer): a person's
 * PAT, a CLI device token, and a BUILD run's token (`run`, `continue`, `fix`, …) are all
 * refused here, before anything about the card is read.
 */
export class ReviewRunTokenRequiredError extends Error {
  readonly code = 'REVIEW_RUN_TOKEN_REQUIRED';
  constructor() {
    super(
      'Only a hosted review run’s own credential may read the review prompt or submit a verdict.',
    );
    this.name = 'ReviewRunTokenRequiredError';
  }
}

/**
 * 404 — the card has no `agent_review` gate at all, so there is nothing to review and no
 * question a verdict could answer. A card with a withdrawn or decided review is NOT this:
 * that verdict is late ({@link ReviewStaleError}).
 */
export class ReviewGateNotFoundError extends Error {
  readonly code = 'REVIEW_GATE_NOT_FOUND';
  constructor(readonly workItemKey: string) {
    super(`${workItemKey} has no agent review to answer.`);
    this.name = 'ReviewGateNotFoundError';
  }
}

/**
 * 409 — this run has already submitted its ONE verdict (`hosted-agent-run.md` §8.4). The
 * first verdict the run submitted — accepted or recorded late — ends the question for the
 * run; a second is refused and recorded nowhere.
 */
export class ReviewVerdictAlreadySubmittedError extends Error {
  readonly code = 'REVIEW_VERDICT_ALREADY_SUBMITTED';
  constructor(readonly dispatchRunId: string) {
    super('This review run has already submitted its verdict.');
    this.name = 'ReviewVerdictAlreadySubmittedError';
  }
}

/** Why a verdict was LATE — what the gate had become by the time it arrived. */
export type ReviewStaleCause =
  /** The version the run names is not the gate's, or the set moved under it. */
  | 'stale_version'
  /** The review was withdrawn — a head move, a close, a red build, the switch (§12.5). */
  | 'superseded'
  /** The gate was already decided — a person continued without the review (§12.3). */
  | 'already_decided';

/**
 * 409 — a LATE verdict (`approval-gates.md` §12.5): a version that is not the gate's, a
 * gate already superseded, or one already decided. It was RECORDED on the run (a
 * `review_verdict` event naming the verdict and the version) and decided nothing.
 */
export class ReviewStaleError extends Error {
  readonly code = 'REVIEW_STALE';
  constructor(
    readonly staleCause: ReviewStaleCause,
    readonly subjectVersion: string,
    /** The bugs the late verdict still logged (MOTIR-10513) — a bug outlives a moved head. */
    readonly loggedBugKeys: readonly string[] = [],
  ) {
    super(
      (staleCause === 'superseded'
        ? 'The review was withdrawn before this verdict arrived; it was recorded on the run and decided nothing.'
        : staleCause === 'already_decided'
          ? 'The review was already decided; this verdict was recorded on the run and decided nothing.'
          : 'This verdict is about a version the review is no longer asking about; it was recorded on the run and decided nothing.') +
        (loggedBugKeys.length > 0 ? ` The bugs it logged stand: ${loggedBugKeys.join(', ')}.` : ''),
    );
    this.name = 'ReviewStaleError';
  }
}

// ── REVIEW WITH MOTIR AGENT (Story MOTIR-11941 · MOTIR-11944; `approval-gates.md` §12.18,
// `hosted-agent-run.md` §8.8) ────────────────────────────────────────────────────────────
//
// A person's press that starts ONE hosted review run, gate on or off. Raised by
// `agentReviewStartService.startRequested` and mapped by the session route
// `POST /api/work-items/[id]/review-with-motir-agent`. It replaced *Review again*, whose
// three errors it retired: a review that could not run is started again by the same press.
// A caller who cannot browse the item is answered the item's own not-found, never a 403.

/**
 * 403 — the caller may see the item but is not in the routed set (the assignee, the
 * reporter when there is no assignee, or `approval:decide_any`), or lacks `work_item:edit`
 * — the authority *Continue without the review* takes (§12.3).
 */
export class ReviewStartForbiddenError extends Error {
  readonly code = 'REVIEW_START_FORBIDDEN';
  constructor(readonly workItemKey: string) {
    super('Only the person this review is routed to can start it.');
    this.name = 'ReviewStartForbiddenError';
  }
}

/** Why a review cannot be started on this item right now. */
export type ReviewStartRefusal =
  /** The item is not In review. */
  | 'not_in_review'
  /** Review is on and no `agent_review` gate is awaiting — decided, withdrawn or not raised. */
  | 'gate_not_awaiting'
  /** Review is off and the item has no pull request of its own to review. */
  | 'no_pull_request'
  /** A review run of this gate, or of this item at this version, is already running. */
  | 'review_in_flight';

/** What each refusal tells the person. */
const REVIEW_START_REFUSAL_MESSAGES: Record<ReviewStartRefusal, string> = {
  not_in_review: 'A review can be started only while the item is In review.',
  gate_not_awaiting: 'This item has no review waiting to be started.',
  no_pull_request: 'This item has no pull request of its own to review.',
  review_in_flight: 'A review of this version is already running.',
};

/** 409 — the press is not offered on this item now. Nothing was started or written. */
export class ReviewStartNotOfferedError extends Error {
  readonly code = 'REVIEW_START_NOT_OFFERED';
  constructor(
    readonly workItemKey: string,
    readonly reason: ReviewStartRefusal,
  ) {
    super(REVIEW_START_REFUSAL_MESSAGES[reason]);
    this.name = 'ReviewStartNotOfferedError';
  }
}

/**
 * 403 — a run token at the user-token verdict door that the door does not admit (Story
 * MOTIR-11941 · MOTIR-11953): it admits ONE run kind, a RUNNING review in the person's own
 * agent (`origin: instance`, `command: review`) whose leg is the card. A hosted review's
 * token (it answers at `…/agent-review`), a build run's, an ended review's and one naming
 * another card are all this, before anything is stored.
 */
export class ReviewVerdictRunTokenNotAllowedError extends Error {
  readonly code = 'RUN_TOKEN_NOT_ALLOWED';
  constructor() {
    super('Only a review running in your own agent may submit its verdict with its run token.');
    this.name = 'ReviewVerdictRunTokenNotAllowedError';
  }
}

// ── THE USER-TOKEN VERDICT DOOR (Story MOTIR-10327 · MOTIR-10333; `approval-gates.md`
// §12.11–§12.13) ───────────────────────────────────────────────────────────────────────
//
// Raised by `reviewVerdictService.submit`, the one service behind the MCP tool
// `submit_review_verdict` and `POST /api/v1/work-items/{key}/review-verdict`. Mapped by
// code (`lib/api/v1/errors.ts`, `lib/mcp/toolResult.ts`). `ReviewStaleError` above is not
// reused: it speaks of a RUN, and this door's caller is a person's own agent.

/**
 * 422 — the card is not a RUN TARGET (§12.11): its tests are its ancestor's, so the
 * review is that ancestor's to receive. The refusal names it. Nothing was stored.
 *
 * Only a card with NO pull request of its own is refused (Bug MOTIR-11673): a child whose
 * own run opened its own pull request is its own review subject, whoever holds the How to
 * test, because the ancestor's delivery set never holds that pull request.
 */
export class ReviewTargetNotRunTargetError extends Error {
  readonly code = 'REVIEW_TARGET_NOT_RUN_TARGET';
  constructor(
    readonly workItemKey: string,
    readonly runTargetKey: string,
  ) {
    super(
      `${workItemKey} is reviewed as part of ${runTargetKey}, its run target. Submit the verdict for ${runTargetKey}.`,
    );
    this.name = 'ReviewTargetNotRunTargetError';
  }
}

/**
 * 422 — the verdict is malformed in a way only the service can see, or that a transport
 * did not check first: no findings on a send-back, a `met` row without evidence, an
 * empty harness or model. `field` names it. Nothing was stored.
 */
export class ReviewVerdictInvalidError extends Error {
  readonly code = 'INVALID_REVIEW_VERDICT';
  constructor(
    readonly field: string,
    readonly problem: string,
  ) {
    super(`\`${field}\` ${problem}.`);
    this.name = 'ReviewVerdictInvalidError';
  }
}

/**
 * 404 — the card delivers no pull request, so it has no delivery-set version a review
 * could be about. Nothing was stored.
 */
export class ReviewNothingToReviewError extends Error {
  readonly code = 'REVIEW_NOTHING_TO_REVIEW';
  constructor(readonly workItemKey: string) {
    super(`${workItemKey} delivers no pull request, so there is nothing to review.`);
    this.name = 'ReviewNothingToReviewError';
  }
}

/**
 * 409 — the project's review gate is ON and this card's review has not been ASKED yet at
 * its current version (Bug MOTIR-12147): no `agent_review` gate is awaiting there — its
 * pull requests are not green and in review yet, or the question has not been raised — so
 * there is nothing for a verdict to decide. Nothing was stored, so the version stays
 * unanswered and the verdict can be sent again once the review is waiting.
 */
export class ReviewNotYetAskedError extends Error {
  readonly code = 'REVIEW_NOT_YET_ASKED';
  constructor(
    readonly workItemKey: string,
    readonly subjectVersion: string,
  ) {
    super(
      `${workItemKey}'s review has not been asked yet: the project's review gate is on, and no review is waiting at this version (its pull requests are not green and in review yet). Nothing was stored. Submit the verdict again once the review is waiting.`,
    );
    this.name = 'ReviewNotYetAskedError';
  }
}

/**
 * 409 — a LATE verdict (§12.13): it names a version that is not the card's current
 * delivery-set version. It was STORED as `late` and decided nothing.
 *
 * The MESSAGE carries the current version and how the submitted one differs from it (Bug
 * MOTIR-13713), so every door that renders it — the MCP tool, v1's `error`, the CLI — tells
 * the agent the version to use, and none blames a push for a set that was merely listed
 * differently.
 */
export class ReviewVerdictLateError extends Error {
  readonly code = 'REVIEW_VERDICT_LATE';
  constructor(
    readonly subjectVersion: string,
    /** The card's current version, when the door read it; null when the set moved, or the
     *  review was withdrawn, under the decide itself. */
    readonly currentVersion: string | null,
  ) {
    super(
      currentVersion === null
        ? 'The card’s pull requests changed, or its review was withdrawn, while this verdict was being decided. It was recorded as late and decided nothing. Read the card again and review its current version.'
        : `This verdict is not about the card’s current version: the version it names ${describeVersionDifference(subjectVersion, currentVersion)}. It was recorded as late and decided nothing. The card’s current version is ${currentVersion} — review that version and submit the verdict naming it exactly.`,
    );
    this.name = 'ReviewVerdictLateError';
  }
}

/**
 * 409 — a SECOND verdict (§12.13): the version already has a decided review or a stored
 * verdict. It was STORED as `second` and decided nothing.
 */
export class ReviewVerdictSecondError extends Error {
  readonly code = 'REVIEW_VERDICT_SECOND';
  constructor(readonly subjectVersion: string) {
    super(
      'This version has already been reviewed. The verdict was recorded as a second review and decided nothing.',
    );
    this.name = 'ReviewVerdictSecondError';
  }
}

/**
 * INTERNAL — an answering verdict (`decided` / `recorded`) already exists for the
 * (card, version): the partial unique index's refusal, translated by the repository. The
 * services catch it and store the verdict as `second`; it never reaches a caller.
 */
export class ReviewVerdictAnswerExistsError extends Error {
  readonly code = 'REVIEW_VERDICT_ANSWER_EXISTS';
  constructor(
    readonly workItemId: string,
    readonly subjectVersion: string,
  ) {
    super('This version already has an answering review verdict.');
    this.name = 'ReviewVerdictAnswerExistsError';
  }
}

// ── DISMISS THE REVIEW (Story MOTIR-10327 · MOTIR-10334; `approval-gates.md` §12.15) ───────
//
// Raised by `reviewDismissalService.dismiss`, behind
// `POST /api/v1/work-items/{key}/review-dismissal`. Each is raised BEFORE anything is
// written, except the already-dismissed backstop, whose transaction rolls back.

/** 403 — the caller is not the routed person (§12.3's authority set). Nothing was written. */
export class ReviewDismissalForbiddenError extends Error {
  readonly code = 'REVIEW_DISMISSAL_FORBIDDEN';
  constructor(readonly workItemKey: string) {
    super(
      `Only the person ${workItemKey}'s approvals are routed to — its assignee, its reporter when it has no assignee, or someone who may decide any approval — can dismiss its review.`,
    );
    this.name = 'ReviewDismissalForbiddenError';
  }
}

/** 422 — the reason is empty once trimmed, or longer than the limit. Nothing was written. */
export class ReviewDismissalReasonRequiredError extends Error {
  readonly code = 'REASON_REQUIRED';
  constructor(readonly maxLength: number) {
    super(`A reason is required to dismiss the review, at most ${maxLength} characters.`);
    this.name = 'ReviewDismissalReasonRequiredError';
  }
}

/** 409 — no agent send-back stands at the card's current version. Nothing was written. */
export class ReviewSendBackNotStandingError extends Error {
  readonly code = 'NO_STANDING_REVIEW_SENDBACK';
  constructor(readonly workItemKey: string) {
    super(`${workItemKey} has no review agent send-back standing at its current version.`);
    this.name = 'ReviewSendBackNotStandingError';
  }
}

/**
 * 409 — the dismissal names a version that is not the card's current one. Nothing was
 * written.
 *
 * The MESSAGE carries the current version and how the named one differs from it (Bug
 * MOTIR-13723), so every door that renders it — the MCP tool, v1's `error` — tells the
 * caller the version to use. It claims neither a push nor an ended send-back: the service
 * compared two versions, and a set that was merely listed differently leaves both as they were.
 */
export class ReviewDismissalStaleError extends Error {
  readonly code = 'REVIEW_DISMISSAL_STALE';
  constructor(
    readonly subjectVersion: string,
    /** The card's current version, or null when it has none: it delivers no pull request, or
     *  one it delivers has no known head (`deliverySetVersion`). */
    readonly currentVersion: string | null,
  ) {
    super(
      currentVersion === null
        ? 'The card has no current version to dismiss a review at: it delivers no pull request, or the head of one it delivers is not known yet. Nothing was dismissed.'
        : `This dismissal is not about the card’s current version: the version it names ${describeVersionDifference(subjectVersion, currentVersion)}. Nothing was dismissed. The card’s current version is ${currentVersion} — read the review at that version, then dismiss it naming that version exactly.`,
    );
    this.name = 'ReviewDismissalStaleError';
  }
}

/** 409 — the send-back at this version was already dismissed. Nothing was written. */
export class ReviewSendBackAlreadyDismissedError extends Error {
  readonly code = 'REVIEW_SENDBACK_ALREADY_DISMISSED';
  constructor(readonly subjectVersion: string) {
    super('The review agent’s send-back at this version has already been dismissed.');
    this.name = 'ReviewSendBackAlreadyDismissedError';
  }
}

/**
 * 404 — the review a *Findings and checklist* link names is not one of this card's: no
 * such verdict record or `agent_review` gate, or one on another card or in another
 * workspace. The same answer as a card the reader cannot see, so it leaks nothing.
 */
export class ReviewFindingsNotFoundError extends Error {
  readonly code = 'REVIEW_FINDINGS_NOT_FOUND';
  constructor(readonly workItemKey: string) {
    super(`${workItemKey} has no such review.`);
    this.name = 'ReviewFindingsNotFoundError';
  }
}
