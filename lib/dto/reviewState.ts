import type {
  ReviewLine,
  GithubReviewState,
  ReviewMarker,
  ReviewRecordRef,
  ReviewReviewer,
  ReviewState,
  ReviewStatePerson,
} from '@/lib/agentReview/reviewState';

// THE REVIEW STATE on the wire (Story MOTIR-10327 · MOTIR-10340;
// `design/github/design-notes.md` § 32) — what the board card, the List / Tree cell, the
// item header, To approve and the approve-and-merge gate frame read about one card's agent
// review at its CURRENT delivery-set version. Derived by `reviewStateService`, never stored.
// Dates are ISO strings, as every DTO here.

/** A person the review state names. `name` is null when their row no longer resolves. */
export interface ReviewStatePersonDTO {
  id: string;
  name: string | null;
}

/** Who passed the review: Motir's hosted agent, or a person's own agent. */
export type ReviewReviewerDTO =
  | { kind: 'hosted'; model: string | null }
  | { kind: 'own'; person: ReviewStatePersonDTO | null; harness: string; model: string };

/** The review that answered a version — what *Findings and checklist* opens. */
export type ReviewRecordRefDTO = { kind: 'record'; id: string } | { kind: 'gate'; id: string };

/**
 * The marker (§ 32.1) — one at a time. `forViewer` says it is aimed at the reader, the
 * routed person, which is what makes *Review could not run* and *Waiting for your review
 * agent* loud.
 */
export type ReviewMarkerDTO =
  | { kind: 'agent_reviewing' }
  | {
      kind: 'could_not_run';
      /** The could-not-run code written on the gate (`approval-gates.md` §12.6). */
      reason: string;
      routedTo: ReviewStatePersonDTO | null;
      forViewer: boolean;
    }
  | {
      kind: 'waiting_for_review';
      routedTo: ReviewStatePersonDTO | null;
      forViewer: boolean;
      /** `motir review <KEY>` — the copyable command. */
      command: string;
    };

/** The review line's value at the current version (§ 32.4). */
export type ReviewLineValueDTO =
  | 'reviewed_by_agent'
  | 'review_skipped'
  | 'review_dismissed'
  | 'not_reviewed';

export interface ReviewLineDTO {
  value: ReviewLineValueDTO;
  /** Who skipped or dismissed the review; null for the other values. */
  actor: ReviewStatePersonDTO | null;
  /** The reason they gave; null for the other values. */
  reason: string | null;
  /** For `reviewed_by_agent`: the reviewer and when. */
  reviewer: ReviewReviewerDTO | null;
  at: string | null;
  /** Each countable GitHub approval recorded at its pull request's current head. */
  githubApprovals: { login: string; repo: string; number: number }[];
  /** For `not_reviewed`: the version an EARLIER pass was at, or null. */
  lastReviewedVersion: string | null;
  /** For `not_reviewed`: that earlier pass — the *Last reviewed at an earlier commit* link. */
  lastReviewedRef: ReviewRecordRefDTO | null;
  /** For `not_reviewed`: `motir review <KEY>`. */
  command: string | null;
  /**
   * What GitHub says about the pull requests at this version — the approvals each has and the
   * number its repository requires (MOTIR-13014; design § 36.3), so the line's GitHub segment
   * reads *none required* apart from *could not be read*. Null with no pull request.
   */
  github: GithubReviewDTO | null;
  /** People reviewed the card at this version ({@link ReviewStateDTO.reviewedByPeople}). */
  reviewedByPeople: boolean;
}

/** One counting GitHub approval, with when it was given (ISO-8601). */
export interface GithubApprovalDTO {
  login: string;
  at: string;
}

/** One pull request as GitHub reviewed it — the wire form of `GithubReviewMember`. */
export type GithubReviewMemberDTO = Omit<GithubReviewState['members'][number], 'approvals'> & {
  approvals: GithubApprovalDTO[];
};

/** {@link GithubReviewState} on the wire — its dates are ISO strings. */
export type GithubReviewDTO = Omit<GithubReviewState, 'members'> & {
  members: GithubReviewMemberDTO[];
};

export interface ReviewStateDTO {
  workItemId: string;
  identifier: string;
  /** The version every answer is about; null for an empty set or an unknown head on an unmerged member. */
  currentVersion: string | null;
  marker: ReviewMarkerDTO | null;
  /**
   * Who made the card reviewed at the current version (MOTIR-13013): `agent` (a passing
   * review) or `github` (enough approvals on every pull request), else null — and null on a
   * finished card. `reviewed` below stays the agent's pass.
   */
  reviewedBy: 'agent' | 'github' | null;
  /**
   * PEOPLE reviewed the card at the current version (MOTIR-13014; design § 36.1): every pull
   * request has the GitHub approvals its repository requires. True beside `reviewedBy:
   * 'agent'` when both reviewed — the badge's *both* form.
   */
  reviewedByPeople: boolean;
  /** For each pull request, the GitHub approvals it has and the number it requires. */
  githubReview: GithubReviewDTO | null;
  /** The Reviewed state — only at the current version, never on a Done card. */
  reviewed: {
    reviewer: ReviewReviewerDTO;
    at: string;
    commits: { repo: string; number: number; headSha: string }[];
  } | null;
  /** The review line for an approve-and-merge row or gate frame; null with no version. */
  reviewLine: ReviewLineDTO | null;
  /** The answering pass at the current version, for its findings and checklist. */
  recordRef: ReviewRecordRefDTO | null;
  /** An agent send-back stands at the current version (the card is To fix). */
  sentBack: boolean;
  /** That send-back when it is a gate-off review record — the frame's Sent back band. */
  sentBackRecord: { recordId: string; findingsMd: string | null; at: string } | null;
  /** A review waiting to be run by the routed person's own agent, or null. */
  reviewToRun: { gateId: string; command: string } | null;
  /** The routed person opened EVERY pull request of the set on GitHub. */
  authorOfEveryPr: boolean;
  routedTo: ReviewStatePersonDTO | null;
  /** The reader is the routed person. */
  viewerIsRouted: boolean;
  /** The reader may dismiss a standing send-back (§12.15) — {@link ReviewState.viewerMayDismiss}. */
  viewerMayDismiss: boolean;
  /**
   * A hosted review with NO GATE of the item at its current version (Story MOTIR-11941 ·
   * MOTIR-11952; `approval-gates.md` §12.18) — `in_flight` while it runs, `could_not_run`
   * once it ended with no verdict. Filled ONLY while the project's Review is off; with
   * Review on the gate's own read (the marker) stays the answer, and this is null.
   */
  itemReviewRun: ItemReviewRunDTO | null;
  /** The project's Review switch (`reviewAgentEnabled`). */
  reviewOn: boolean;
}

/**
 * A review run as the review part names it (Story MOTIR-11941 · MOTIR-11948; design § 33.4):
 * Motir's (`hosted`), one of a person's My agents (`instance`, with its name) or the agent
 * they ran the `motir review` skill in (`local`, with its harness — MOTIR-13771), who started
 * it and when, and the run's own label for its link.
 */
export interface ReviewRunFactsDTO {
  dispatchRunId: string;
  origin: 'hosted' | 'instance' | 'local';
  label: string;
  /** ISO-8601. */
  startedAt: string;
  /** The agent's name for `instance`, the harness for `local`; null for Motir's agent, or once
   *  the agent is gone. */
  agentName: string | null;
  /** The reader started it. */
  byViewer: boolean;
}

/** {@link ReviewStateDTO.itemReviewRun}. */
export interface ItemReviewRunDTO extends ReviewRunFactsDTO {
  state: 'in_flight' | 'could_not_run';
  reason: string | null;
}

function personDto(person: ReviewStatePerson | null): ReviewStatePersonDTO | null {
  return person ? { id: person.id, name: person.name } : null;
}

function reviewerDto(reviewer: ReviewReviewer): ReviewReviewerDTO {
  return reviewer.kind === 'hosted'
    ? { kind: 'hosted', model: reviewer.model }
    : {
        kind: 'own',
        person: personDto(reviewer.person),
        harness: reviewer.harness,
        model: reviewer.model,
      };
}

function markerDto(marker: ReviewMarker | null): ReviewMarkerDTO | null {
  if (!marker) return null;
  switch (marker.kind) {
    case 'agent_reviewing':
      return { kind: 'agent_reviewing' };
    case 'could_not_run':
      return {
        kind: 'could_not_run',
        reason: marker.reason,
        routedTo: personDto(marker.routedTo),
        forViewer: marker.forViewer,
      };
    case 'waiting_for_review':
      return {
        kind: 'waiting_for_review',
        routedTo: personDto(marker.routedTo),
        forViewer: marker.forViewer,
        command: marker.command,
      };
  }
}

function githubDto(github: GithubReviewState | null): GithubReviewDTO | null {
  if (!github) return null;
  return {
    ...github,
    members: github.members.map((m) => ({
      ...m,
      approvals: m.approvals.map((a) => ({ login: a.login, at: a.at.toISOString() })),
    })),
    reviewers: github.reviewers.map((r) => ({ ...r })),
  };
}

function lineDto(
  line: ReviewLine | null,
  github: GithubReviewDTO | null,
  reviewedByPeople: boolean,
): ReviewLineDTO | null {
  if (!line) return null;
  return {
    value: line.value,
    actor: personDto(line.actor),
    reason: line.reason,
    reviewer: line.reviewer ? reviewerDto(line.reviewer) : null,
    at: line.at?.toISOString() ?? null,
    githubApprovals: line.githubApprovals.map((a) => ({ ...a })),
    lastReviewedVersion: line.lastReviewedVersion,
    lastReviewedRef: refDto(line.lastReviewedRef),
    command: line.command,
    github,
    reviewedByPeople,
  };
}

function refDto(ref: ReviewRecordRef | null): ReviewRecordRefDTO | null {
  return ref ? { kind: ref.kind, id: ref.id } : null;
}

/** The derived state → its DTO. */
export function toReviewStateDto(
  card: { id: string; identifier: string },
  state: ReviewState,
  itemReviewRun: ReviewStateDTO['itemReviewRun'] = null,
  reviewOn = true,
): ReviewStateDTO {
  const github = githubDto(state.githubReview);
  return {
    workItemId: card.id,
    identifier: card.identifier,
    currentVersion: state.currentVersion,
    marker: markerDto(state.marker),
    reviewedBy: state.reviewedBy,
    reviewedByPeople: state.reviewedByPeople,
    githubReview: github,
    reviewed: state.reviewed
      ? {
          reviewer: reviewerDto(state.reviewed.reviewer),
          at: state.reviewed.at.toISOString(),
          commits: state.reviewed.commits.map((c) => ({ ...c })),
        }
      : null,
    reviewLine: lineDto(state.reviewLine, github, state.reviewedByPeople),
    recordRef: refDto(state.recordRef),
    sentBack: state.sentBack,
    sentBackRecord: state.sentBackRecord
      ? { ...state.sentBackRecord, at: state.sentBackRecord.at.toISOString() }
      : null,
    reviewToRun: state.reviewToRun ? { ...state.reviewToRun } : null,
    authorOfEveryPr: state.authorOfEveryPr,
    routedTo: personDto(state.routedTo),
    viewerIsRouted: state.viewerIsRouted,
    viewerMayDismiss: state.viewerMayDismiss,
    itemReviewRun: itemReviewRun ? { ...itemReviewRun } : null,
    reviewOn,
  };
}

/**
 * A REVIEW TO RUN on the routed person's To approve (§ 32.5) — an awaiting `agent_review`
 * gate, waiting to be started or being reviewed. ITS OWN ROW KIND: it asks the person to
 * run a review, not to decide anything, and it is never an approval row.
 */
export interface ReviewToRunRowDTO {
  kind: 'review_to_run';
  gateId: string;
  workItemId: string;
  identifier: string;
  title: string;
  /** The delivery-set version the review is asked about. */
  subjectVersion: string | null;
  /** When the review was raised. */
  raisedAt: string;
  /** `motir review <KEY>` — copied from the row's chip. */
  command: string;
  /**
   * The reader may run the card on the hosted agent — `work_item:edit` in its project, the
   * predicate To fix's `canFixHosted` reads — so the row offers *Review with Motir agent*
   * (MOTIR-12032; `design/workbench/design-notes.md` § 45.2). A permission, so it does not
   * change while a review runs; the row draws no start control then.
   */
  canReviewHosted: boolean;
  /**
   * The review Motir has recorded as RUNNING on the card, or null while it waits to be
   * started (MOTIR-13763; `design/workbench/design-notes.md` § 47) — the row's *Reviewing*
   * state. Every way of running a review records one: Motir's agent, My agents, and the
   * `motir review` skill in the person's own agent (MOTIR-13771).
   */
  reviewing: ReviewRunFactsDTO | null;
}

/**
 * WHAT ANSWERED THE AGENT REVIEW AT AN APPROVED VERSION (MOTIR-10338; design notes § 32,
 * mock A3) — the approval record's second clause. `reviewed` names the commits the agent
 * passed; `skipped` / `dismissed` name the person and carry their reason (drawn as the
 * clause's tooltip); `none` is a merge approved with no agent review at that version.
 */
export type ApprovedReviewDTO =
  | { kind: 'reviewed'; commits: string }
  | { kind: 'skipped'; by: string | null; reason: string | null }
  | { kind: 'dismissed'; by: string | null; reason: string | null }
  | { kind: 'none' };

/**
 * WHAT A CARD SURFACE DRAWS OF THE REVIEW (MOTIR-10341; design notes § 32.1, § 32.3) — the
 * board card, the List / Tree status cell and the item header read only the marker, the
 * Reviewed state and the record its badge links to. Null when there is nothing to draw, so a
 * page carries an entry only for the cards that wear one. A container wears neither of its
 * own: the *n of m reviewed* count over its tree was dropped (it read every card under a
 * page's epics and ran `/items` past its transaction limit).
 */
export interface CardReviewDTO {
  identifier: string;
  marker: ReviewMarkerDTO | null;
  reviewed: ReviewStateDTO['reviewed'];
  recordRef: ReviewRecordRefDTO | null;
  /**
   * What GitHub's reviewers add to the Reviewed badge (MOTIR-13014; design § 36.2): present
   * only on a card that wears the badge, so a board or list carries no more per card than it
   * did. `byPeople` is the badge's *people* half; the members are the hover card's approvals
   * and the required number of each pull request.
   */
  github: CardGithubReviewDTO | null;
}

export interface CardGithubReviewDTO {
  /** People reviewed the card at its current commits — the badge is *people* or *both*. */
  byPeople: boolean;
  members: GithubReviewMemberDTO[];
}

/** The three forms of the Reviewed badge (design § 36.2). */
export type ReviewedForm = 'agent' | 'people' | 'both';

/**
 * WHICH Reviewed badge a card wears, or null for none — the ONE rule every surface reads
 * (§ 36.1): the agent's pass is `reviewed`; people reviewing is `github.byPeople`.
 */
export function reviewedFormOf(
  review: Pick<CardReviewDTO, 'reviewed' | 'github'> | null | undefined,
): ReviewedForm | null {
  if (!review) return null;
  const agent = review.reviewed !== null;
  const people = review.github?.byPeople === true;
  if (agent && people) return 'both';
  if (agent) return 'agent';
  return people ? 'people' : null;
}

/** How many different people approved across the pull requests — the badge name's count. */
export function distinctApprovers(github: Pick<CardGithubReviewDTO, 'members'>): string[] {
  return [...new Set(github.members.flatMap((m) => m.approvals.map((a) => a.login)))];
}

/**
 * The decision-waiting marker a surface draws BESIDE a card's review (Story MOTIR-10327 ·
 * MOTIR-10345). While the review agent is on, the awaiting `agent_review` gate IS the fact the
 * review marker tells — *Waiting for your review agent*, *Agent reviewing*, *Review could not
 * run* — so its decision-waiting marker steps aside and the review marker takes the slot
 * (§ 32.1: the review marker sits in the decision marker's slot). Any other kind, and an
 * `agent_review` gate on a card with no review marker (the gate off, an older row), keeps its
 * decision marker.
 */
export function decisionBesideReview<T extends { kind: string }>(
  pending: T | null | undefined,
  review: Pick<CardReviewDTO, 'marker'> | null | undefined,
): T | null {
  if (!pending) return null;
  if (pending.kind === 'agent_review' && review?.marker) return null;
  return pending;
}

/** A page's card reviews, keyed by work-item id — serializable, beside the rows. */
export type CardReviewMap = Record<string, CardReviewDTO>;

/** The surfaces' slice of a review state; null when it draws nothing. */
export function toCardReviewDto(state: ReviewStateDTO): CardReviewDTO | null {
  if (!state.marker && !state.reviewed && !state.reviewedByPeople) return null;
  const wearsBadge = state.reviewed !== null || state.reviewedByPeople;
  return {
    identifier: state.identifier,
    marker: state.marker,
    reviewed: state.reviewed,
    recordRef: state.recordRef,
    // Only a card that wears the badge carries the approvals behind it.
    github:
      wearsBadge && state.githubReview
        ? { byPeople: state.reviewedByPeople, members: state.githubReview.members }
        : null,
  };
}

/**
 * WHAT THE GATE FRAME DRAWS OF THE REVIEW (MOTIR-10342; design notes § 32.4, § 32.6, § 32.8)
 * — the review line at the card's current version, the gate-off send-back record and who may
 * dismiss it, and whether the routed person opened every pull request.
 */
export interface GateReviewPathDTO {
  identifier: string;
  currentVersion: string | null;
  line: ReviewLineDTO | null;
  recordRef: ReviewRecordRefDTO | null;
  viewerIsRouted: boolean;
  /** {@link ReviewStateDTO.viewerMayDismiss} — who the control under the Sent back band is for. */
  viewerMayDismiss: boolean;
  /** An agent send-back stands at {@link currentVersion} — a record (Review off) or a gate (on). */
  sentBack: boolean;
  authorOfEveryPr: boolean;
  sentBackRecord: ReviewStateDTO['sentBackRecord'];
  /** The project's Review switch — off, the review part offers its doors on the
   *  approve-and-merge frame (Story MOTIR-11941 · MOTIR-11948; design § 33.4, 4f). */
  reviewOn: boolean;
  /** {@link ReviewStateDTO.itemReviewRun} — a gate-off review in flight, or one that ended
   *  with no verdict; null with Review on. */
  itemReviewRun: ItemReviewRunDTO | null;
}

export function toGateReviewPathDto(state: ReviewStateDTO): GateReviewPathDTO {
  return {
    identifier: state.identifier,
    currentVersion: state.currentVersion,
    line: state.reviewLine,
    recordRef: state.recordRef,
    viewerIsRouted: state.viewerIsRouted,
    viewerMayDismiss: state.viewerMayDismiss,
    sentBack: state.sentBack,
    authorOfEveryPr: state.authorOfEveryPr,
    sentBackRecord: state.sentBackRecord,
    reviewOn: state.reviewOn,
    itemReviewRun: state.itemReviewRun,
  };
}

/**
 * THE GATE KINDS THAT STAND IN FRONT OF THE CARD'S MERGE, and so carry its review path
 * (MOTIR-10342 · Bug MOTIR-10533). The approve-and-merge gate asks about the delivery set
 * itself; a story run's ACCEPTANCE gate leads the same frame while it awaits, and one press
 * on it merges that same set (`approval-gates.md` §1, the MOTIR-5787 amendment) — so a
 * reader deciding it is owed the same review line, read at the card's current delivery-set
 * version, never the recording's. Design, decision and manual gates carry none. A card with
 * no delivery set has no version, so its line is null whatever the kind.
 */
export const REVIEW_CARRYING_GATE_KINDS = ['pull_request_approval', 'acceptance_result'] as const;

export type ReviewCarryingGateKind = (typeof REVIEW_CARRYING_GATE_KINDS)[number];

/**
 * ⚠️ ONE LIST, READ BY BOTH SIDES (Bug MOTIR-10734). The rows draw their review through this
 * predicate, and the To approve watermark selects the cards whose review it watches
 * (`approvalGateRepository.findAwaitingRoutedReviewCarryingWorkItemIds`) from the same constant. When
 * MOTIR-10533 widened the rows to acceptance, the watermark kept its own copy of the old list,
 * so a story run's acceptance row only changed to Reviewed on a reload.
 */
export function carriesReviewPath(kind: string): kind is ReviewCarryingGateKind {
  return (REVIEW_CARRYING_GATE_KINDS as readonly string[]).includes(kind);
}

/**
 * WHAT AN APPROVE-AND-MERGE ROW ON TO APPROVE DRAWS OF THE REVIEW (MOTIR-10342; § 32.3,
 * § 32.4) — the review line, and the Reviewed badge when an agent pass stands. A story
 * run's acceptance row carries the same (Bug MOTIR-10533; {@link carriesReviewPath}).
 */
export interface ApprovalRowReviewDTO {
  line: ReviewLineDTO;
  recordRef: ReviewRecordRefDTO | null;
  badge: CardReviewDTO | null;
}

export function toApprovalRowReviewDto(state: ReviewStateDTO): ApprovalRowReviewDTO | null {
  if (!state.reviewLine) return null;
  const card = toCardReviewDto(state);
  return {
    line: state.reviewLine,
    recordRef: state.recordRef,
    badge: card && reviewedFormOf(card) ? { ...card, marker: null } : null,
  };
}
