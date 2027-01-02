'use client';

import {
  CodeUnreadableAskNotice,
  CodeUnreadableDeclinedTurn,
} from '@/components/planning/CodeUnreadableTurn';
import { Fragment, forwardRef, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import {
  Bot,
  Check,
  FilePenLine,
  History,
  Inbox,
  Lock,
  MessageCircleQuestionMark,
  PenLine,
  RefreshCw,
  RotateCcw,
  SearchCheck,
  Sparkles,
  SquarePen,
} from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Pill } from '@/components/ui/Pill';
import { Spinner } from '@/components/ui/Spinner';
import { Tooltip } from '@/components/ui/Tooltip';
import { MarkdownView } from '@/components/ui/MarkdownView';
import { PlanBriefing } from '@/components/planning/PlanBriefing';
import { WorkItemRefChip } from '@/components/markdown/WorkItemRefChip';
import { AiPaywall } from '@/components/ai/AiPaywall';
import { PlanChangeComposer, PlanChangeRunningBar } from '@/components/planning/PlanChangeComposer';
import { GrillMeControl } from '@/components/planning/GrillMeControl';
import { GrillOffConfirmDialog } from '@/components/planning/GrillOffConfirmDialog';
import type { GrillPaneState } from '@/lib/planning/requirementPane';
import { SharpenThread } from '@/components/planning/SharpenThread';
import {
  newestConversationNoteKey,
  newestNarrationKey,
  useFollowNewest,
} from '@/components/planning/useFollowNewest';
import { ConversationGrill } from '@/components/planning/ConversationGrill';
import { useGrillOptIn } from '@/components/planning/useGrillOptIn';
import { grillFailedAfterHandoff } from '@/lib/planning/grillHandoff';
import { MOTIR_AI_UNAVAILABLE } from '@/lib/planning/submitStartingUp';
import {
  openQuestion,
  useGrillSession,
  type GrillOffer,
  type OfferHold,
} from '@/components/planning/useGrillSession';
import { StalePlanNotice } from '@/components/planning/StalePlanNotice';
import { PlanActRecord, runningBarLine, useTypeLabel } from '@/components/planning/PlanActRecord';
import {
  ConversationNotes,
  notesOfJob,
  notesOfUnansweredJob,
} from '@/components/planning/ConversationNotes';
import {
  PlanNarration,
  narrationHeadLines,
  usePlannerNotesFold,
} from '@/components/planning/PlanNarration';
import {
  layoutRail,
  narrationRuns,
  type RailRun,
  type RailSlot,
} from '@/components/planning/planRailTimeline';
import {
  groupNarration,
  mergeNarrationEntries,
  narrationEarlierCount,
} from '@/components/planning/planNarration';
import { PlanningTargetKeyChip } from '@/components/planning/PlanningTargetChip';
import {
  AnsweredAside,
  ForwardOffer,
  ForwardRefusal,
  ForwardedMarks,
  PendingAsk,
  ProposalRef,
  QueuedLabel,
} from '@/components/planning/MidRunTurn';
import { PauseThread } from '@/components/planning/RunPause';
import {
  QuestionOptionList,
  QuestionOptionReplies,
  pickerOptionsOf,
} from '@/components/planning/QuestionOptionPicker';
import { CodeUnsearchableBanner } from '@/components/planning/CodeUnsearchableBanner';
import { isOpenUnclear, pauseAnchorIndex, pauseOf, pauseOwnedIds } from '@/lib/planning/runPause';
import { PlanStaleBand, SeeOnlyLine } from '@/components/planning/PlanChangeConfirmBar';
import { PlanDeclineConfirm } from '@/components/planning/PlanDeclineConfirm';
import {
  PlanRestartDialog,
  type PlanRestartDialogPlan,
} from '@/components/planning/PlanRestartDialog';
import { PlanDecisionRefusalText } from '@/components/planning/PlanDecisionRefusalText';
import { isPlanDecisionRefusal } from '@/lib/planning/planReview';
import {
  PlanApproveProgress,
  type PlanApproveProgressView,
} from '@/components/planning/PlanApproveProgress';
import type { PlanGateView } from '@/lib/planning/planGateView';
import type { PlanningSeedGuideDTO, PlanningSeedPickDTO } from '@/lib/dto/planningSeed';
import { GuideOriginCard } from '@/components/planning/GuideOriginCard';
import { PlanOffer, type PlanOfferProps } from '@/components/planning/PlanOffer';
import { alreadyPlanning, offerAnswerable } from '@/lib/planning/planOfferRow';
import { GUIDE_OFFER_CLOSED } from '@/lib/planning/guideOfferClosed';
import {
  claimPickAutoSend,
  pickAutoSendClaimed,
  releasePickAutoSend,
} from '@/lib/planning/pickAutoSend';
import {
  isPlanningTurn,
  planStartPhase,
  type PlanStartPromptSpec,
} from '@/lib/planning/planStartPrompt';
import { PlanStartPrompt } from '@/components/planning/PlanStartPrompt';
import {
  dispositionMarkerFor,
  forwardOfferStale,
  pendingQuestion,
  threadOwnedMailboxIds,
  type QuestionDisposition,
} from '@/lib/planning/planChangeThread';
import type {
  DebugLandingDto,
  EarlierSessionDto,
  PlanChangeTurnDto,
  PlanChangeTurnRoleDto,
} from '@/lib/dto/planChange';
import type { PlanVersionDto } from '@/lib/dto/planReview';
import type { WorkItemRefMap, WorkItemRefSummaryDto } from '@/lib/dto/workItems';
import type {
  PlanChangeConversationState,
  PlanChangeProgress,
  QueuedTurn,
} from '@/lib/hooks/usePlanChangeConversation';
import {
  askAckFor,
  conversationAckFor,
  planRunPhase,
  reopenedAskAckFor,
  reopenedPlanJobId,
} from '@/lib/planning/planRunPhase';
import type { PlanChangeDiffIndex } from '@/lib/planning/planChangeDiff';
import type { PlanningLaunch, PlanningMode } from '@/lib/planning/launcher';
import type { PlanningTarget } from '@/lib/planning/planningTargets';
import { BrandMark } from '@/components/brand/BrandMark';
import {
  PLAN_AT_WORK_GLYPH_PX,
  PlanAtWorkMark,
  PlanAtWorkMarkView,
} from '@/components/planning/PlanAtWorkMark';
import {
  CarryDecidedNotice,
  carriesWaitingPlan,
  CopiedDivider,
  copiedTurnCount,
  EndedComposerSlot,
  RestartedDivider,
  SessionEndMarker,
  PlanMovedAwayLine,
  PlanMovedLine,
  TakenBackNotice,
  WaitingPlanComposerGloss,
  WaitingPlanStillWaits,
  TargetRefusal,
} from '@/components/planning/SessionEndParts';
import {
  AlsoWaitingPlan,
  FailedWaitingNotice,
  ProviderLimitRetryingBanner,
  WaitingPlanFailureLine,
} from '@/components/planning/SessionWaitingParts';
import { workbenchTabHref } from '@/lib/workbench/tab';
import { useReaderRoutes } from '@/lib/visitor/useReaderRoutes';
import { PlanHistorySection } from '@/components/planning/PlanHistorySection';
import { useRelativeTime } from '@/lib/hooks/useRelativeTime';

// The planning workspace's CHAT RAIL on an established project (Subtask
// MOTIR-1730; design `plan-change-conversation.mock.html` panels 3 + 6). Changing
// a plan is a CONVERSATION: each turn appends to the persisted, project-scoped
// thread (MOTIR-1728), submitting sends the ACCUMULATED intent, the run narrates
// itself into a polite live region, and the run's PROPOSALS are reviewed ON THE
// CANVAS — not in a corner dock. (What feeds that review is the run's Plan, read
// back through the plans API — MOTIR-1746; the rail's shape is unchanged.)
//
// It COMPOSES the shipped rail language from `DiscoveryChatRail` (the
// `--el-success` status dot + mono header, the avatar/bubble pair, the drafting
// spinner row, the composer) plus the shipped `AiPaywall` for the metered
// refusal. It is a SECOND consumer of that language, not a second chat widget:
// the onboarding rail drives the conductor loop and this one drives the plan-edit
// job, so the two share vocabulary, not state.
//
// Purely presentational + local draft state: every action is forwarded to the
// host, which owns `usePlanChangeConversation` (so the CANVAS can render the same
// proposal the rail is talking about).

const MODE_LABEL_KEY: Record<PlanningMode, string> = {
  project: 'mode.project',
  generation: 'mode.generation',
  replan: 'mode.replan',
  contextual: 'mode.contextual',
  roadmap: 'mode.roadmap',
  // Drawn by `GuideRail`; listed so the map stays total over the modes.
  guide: 'mode.guide',
};

const MODE_LEAD_KEY: Record<PlanningMode, string> = {
  project: 'lead.project',
  generation: 'lead.generation',
  replan: 'lead.replan',
  contextual: 'lead.contextual',
  roadmap: 'lead.roadmap',
  guide: 'lead.contextualItem',
};

/** The originating DETAIL wins over the mode's generic line when one was carried
 *  (a work item) — both resolve to the `contextual` mode. */
function leadKey(launch: PlanningLaunch): string {
  if (launch.itemKey) return 'lead.contextualItem';
  return MODE_LEAD_KEY[launch.mode];
}

/** The three outcome-phrased starter chips (design panel 6, "empty"). They are
 *  hints that PREFILL the composer, not a mode menu — the user still edits and
 *  sends, so nothing is submitted behind their back. */
/** …and since MOTIR-1343 a QUESTION-shaped one, because the surface answers
 *  questions too. It is a STARTER and not a row-scoped seed on purpose: the
 *  callout's "Ask about this project" row shares one href with every other row,
 *  so a seed that belonged to the row would be a mode arriving through the door
 *  (`conversation-turn-intent.md` §5). Belonging to the SURFACE, it shows however
 *  the user got here — which is what "the menu only advertises" means in the one
 *  place a person actually types. */
const STARTERS = ['addWork', 'resequence', 'drop', 'blocked'] as const;

export interface PlanChangeRailProps {
  launch: PlanningLaunch;
  projectName: string;
  /**
   * THE USER HAS JUST COME BACK FROM ONBOARDING (MOTIR-4770).
   *
   * ⚠️ IT IS ACKNOWLEDGED IN THE CONVERSATION, NOT AS A TOAST OR A BANNER. The
   * rail is where the session speaks; a toast fades and a returning user can
   * miss it entirely, and a banner over the canvas would put chrome between them
   * and the thing they came back for. It sits ABOVE the opener, because it is
   * what happened before this session says anything.
   *
   * The ABANDONED path never sets it — nothing was completed to acknowledge.
   */
  justReturnedFromOnboarding?: boolean;
  /**
   * THE SEEDED FIRST TURN (story MOTIR-6068 · MOTIR-6210) — a refused decision's
   * re-plan opens with the turn already written, UNSENT, in the composer (design
   * MOTIR-6206 sheets 2–5). It is the draft's INITIAL value and nothing more:
   * nothing is sent on mount, the person may edit or clear it, and while it is in
   * the field the starter chips stay hidden — a starter `setDraft`s its own text,
   * so pressing one would silently throw the seed away.
   */
  initialDraft?: string;
  /**
   * A PICK'S FIRST TURN, SENT FOR THE PERSON (story MOTIR-6069 · MOTIR-6435;
   * `picked-option-planning-starts.md`). Where `initialDraft` pre-fills and waits,
   * this is sent ONCE, as their first message, as soon as the conversation is
   * idle with no user turn — the yes that opened the planner was the consent. It
   * never lands in the composer unless the send FAILS, and then it is put back
   * there with the rail's ordinary error, so nothing is lost.
   */
  autoSendTurn?: string;
  /** The gate the one-time send is claimed under (`claimPickAutoSend`), so a
   *  remount or a second open cannot send it again. Paired with `autoSendTurn`. */
  autoSendKey?: string | null;
  /**
   * THE WIDGET'S SEEDED SEND JOINS THE THREAD THAT IS OPEN (MOTIR-7050). A pick's
   * turn starts a conversation, so it is sent only into an EMPTY one; the report
   * widget's seeded turn lands on the person's project conversation whatever it
   * already holds, so it is sent as soon as that thread is ready — idle, or
   * holding an undecided proposal — with no user-turn condition.
   */
  autoSendIntoThread?: boolean;
  /**
   * How the one-time send is SENT, when it is not an ordinary composer send —
   * the widget's turn carries its triage bug as the ask's anchor (MOTIR-7050).
   * Absent → `onSend`.
   */
  onAutoSend?: (text: string) => void;
  /** Where the caret lands in a pre-filled `initialDraft` — and that the field
   *  takes focus at all (the orb's debug template, MOTIR-7050). Absent → the
   *  shipped behaviour: no focus unless the re-plan asks for its reason. */
  initialDraftCaret?: number;
  /**
   * THE FOLLOW-UP FRAMING (design MOTIR-6432, revisions 2–3): the conversation
   * is the follow-up to a choice just made. The chip, the lead and the opener's
   * second line say so, and the *Follow-up to a choice* card sits under the
   * opener. Absent on every other launch.
   */
  followUp?: PlanningSeedPickDTO | null;
  /**
   * THE *FROM A GUIDE* FRAMING (design MOTIR-8686 sheet 9; MOTIR-8693): the conversation
   * is the planner a guide's re-plan offer started. The chip, the lead and the *From a
   * guide* card say so. Composed from the pick's follow-up framing; absent otherwise.
   */
  guideOrigin?: PlanningSeedGuideDTO | null;
  /**
   * THE START PROMPT (MOTIR-10624; design MOTIR-10623): the overlay was opened from
   * the card's Plan / Re-plan button and the card resolved. The rail draws the
   * prompt IN PLACE OF the opener while the thread has no user turn — and as the
   * spent record once its first user turn is the start turn — and sends the start
   * turn only when the person presses Start or sends. Absent on every other door.
   */
  startPrompt?: PlanStartPromptSpec | null;
  state: PlanChangeConversationState;
  /** The indexed proposal — the rail MIRRORS the canvas bar's counts. */
  index: PlanChangeDiffIndex;
  /** The turn's TARGET SET (MOTIR-1491). Owned by the host, because the canvas
   *  highlights the same set the composer collects. */
  targets: readonly PlanningTarget[];
  onAddTarget: (target: PlanningTarget) => void;
  onRemoveTarget: (identifier: string) => void;
  /** `opts.grillMe` (MOTIR-11801): the Grill me switch, on a send made before the
   *  conversation exists — the session it starts is created with it on. */
  /** `opts.start` (MOTIR-13780): the start prompt's bare Start — the one send from a
   *  card's Plan / Re-plan box that plans at once. */
  onSend: (text: string, opts?: { grillMe?: boolean; start?: boolean }) => void;
  onRetry: () => void;
  /**
   * RE-RUN the user turn `turnId` under the other intent — the correction
   * affordance under an assistant bubble (`conversation-turn-intent.md` §3).
   * Offered only from a plan change (or a debug) TO an answer: AMENDMENT 3
   * retired the flip into a planning run.
   *
   * It names the TURN and never the direction: which intent to flip to is
   * derived server-side from what the turn currently ran as, so the one
   * affordance where a person explicitly asks for a different reading still
   * leaves the intent server-resolved.
   */
  onCorrectTurn: (turnId: string) => void;
  onApprove: () => void;
  onDiscard: () => void;
  /**
   * END the run (Story MOTIR-4054 · MOTIR-4068). Optional so every shipped call
   * site that does not offer a stop keeps compiling and simply renders no bar —
   * the rail is presentational and the host owns the conversation.
   */
  onStop?: () => void;
  /**
   * SKIP THE FINAL CHECK of the run in flight (MOTIR-11266): the confirm's press,
   * answering what the door said. Given only to a viewer holding `ai:plan`;
   * absent, the planning notes draw no Skip the final check control.
   */
  onSkipFinalCheck?: () => Promise<'skipped' | 'not_running'>;
  /**
   * May the viewer change project AI settings (`ai:configure`)? The Skip the final
   * check confirm words its settings line by it (MOTIR-11548). Absent → read-only.
   */
  canManageSettings?: boolean;
  /**
   * THE PLAN GATE'S STATE for the plan in hand (Story MOTIR-6012 · MOTIR-6037; design
   * Part XXII §22.4–§22.5) — the SAME derivation the canvas bar reads, so the review block
   * mirrors the gate it sits beside. Absent → `ungated`: the shipped words.
   */
  gateView?: PlanGateView;
  /** Decline was pressed in THIS block — its confirm band replaces the verbs. */
  declining?: boolean;
  onRequestDecline?: () => void;
  onCancelDecline?: () => void;
  onConfirmDecline?: (noteMd: string | null) => void;
  /** A press from THIS block was refused as stale. */
  staleRefused?: boolean;
  /** The approve's progress in this block's rail form (MOTIR-5249; Part XXV): running
   *  replaces the verbs, a timeout puts the band where the stale band goes. */
  approveProgress?: PlanApproveProgressView | null;
  /**
   * THE CONVERSATION HAPPENED ELSEWHERE (MOTIR-6298; design Part XXIII §23.11 ·
   * sheet 10 B). An MCP-authored plan's session can hold no turns, because the
   * agent's conversation happened in its own harness. Set → one notice under the
   * reopened line and above the opener naming that harness, rendered AS GIVEN
   * (`authorHarness` is data, not a closed set). The opener, the starter chips and
   * the composer stay exactly as for any session: asking here changes the plan
   * like any other turn.
   *
   * The HOST decides when it is set (zero turns at the moment the plan's
   * attribution is read) and keeps it once a turn is sent, because it is still
   * true; the rail only draws it.
   */
  conversationElsewhere?: { harness: string } | null;
  /**
   * START A NEW SESSION carrying this ended one's conversation (AMENDMENT 23 §6;
   * MOTIR-7643). Optional: a host that offers no copy draws the read-only line in
   * its place.
   */
  onStartNewSession?: () => void;
  /**
   * PLAN SOMETHING NEW (MOTIR-7650; ADR AMENDMENT 3; MOTIR-11261). The rail-head
   * control opens `PlanRestartDialog`, whose confirm calls `onConfirmRestart` —
   * it resolves `true` once the new session is open and `false` when nothing
   * changed, which the dialog shows as its error line and *Try again*. Nothing is
   * written to the thread. `onAnswerRestart` answers a LEGACY confirm turn (one a
   * session written before MOTIR-11261 still carries). Optional: a host that
   * offers no restart draws neither.
   */
  onConfirmRestart?: () => Promise<boolean>;
  onAnswerRestart?: (answer: 'confirm' | 'keep') => void;
  /**
   * THE CARRY (Story MOTIR-7928 · MOTIR-7932): the send of an ENDED session whose
   * plan still waits, which starts the new session carrying it. Optional: a host
   * that does not carry draws the ended slot as before.
   */
  onCarrySend?: (text: string) => void;
  /** PLAN IT AGAIN on the stale notice (MOTIR-7945's accept; design state 10). */
  onPlanAgain?: () => void;
  /**
   * RESUME a session waiting on a failed attempt (Story MOTIR-7905 · MOTIR-7918). Optional: a
   * host that offers none draws the failure line without the control.
   */
  onResume?: () => void;
  /**
   * The failed attempt was DISCARDED from the notice (Bug MOTIR-13020), or its refusal was read:
   * re-read the thread so the end marker (or the unchanged notice) draws from the server's row.
   */
  onDiscarded?: () => void;
  /**
   * May THIS viewer resume the session — its starter, or a project manager (design panel 3b /
   * 3c). Absent ⇒ true. False draws the failure line read-only, naming who can.
   */
  canResume?: boolean;
  /**
   * SELECT a proposal on the canvas from the chip an answer names it with
   * (MOTIR-7998; design state 3b). Optional: absent, the chip is drawn as text.
   */
  onSelectProposal?: (planItemId: string) => void;
  /**
   * ANSWER the planner's mid-run pause (MOTIR-8010): *Start over* / *Keep going* on
   * a re-plan offer. Optional: absent, the offer's buttons do nothing.
   */
  onAnswerRunPause?: (choice: 'start_over' | 'apply' | 'resume') => void;
  /**
   * The person CLICKED one of the waiting question's options (MOTIR-11700) — the
   * planner's question on the thread, or its mid-run `unclear` pause. The host sends
   * the option's label as the answer, carrying the option's id. Absent → the options
   * are drawn as a list and the person answers by typing.
   */
  onPickQuestionOption?: (option: { id: string; label: string }) => void;
  /** "N earlier notes" (MOTIR-8064): page earlier narration sentences in. */
  onShowEarlierNarration?: () => void;
  /**
   * OPEN one of the viewer's past conversations from the History section (Story
   * MOTIR-9218 · MOTIR-9307 / MOTIR-9308; design MOTIR-9305), with its anchor set.
   * Optional: a host that offers no History draws no section. A Visitor never gets
   * one, whatever the host passes. The row of the conversation already shown opens
   * nothing.
   */
  onOpenSession?: (sessionId: string, targetKeys: readonly string[]) => void;
  /**
   * THE PLAN OFFER's two answers (Story MOTIR-9219 · MOTIR-9294), each with the
   * offer's turn id. Optional: a host that offers neither draws the offer as a
   * record with no controls.
   */
  onConfirmPlanOffer?: (turnId: string) => void;
  onDeclinePlanOffer?: (turnId: string) => void;
  /**
   * RE-READ THE THREAD once a Grill me grilling over a plan offer ended (Bug
   * MOTIR-10255): its end stored the requirement it wrote on the offer, which the rail
   * and the left pane read from the thread. The offer stays HELD until it resolves.
   * Optional: absent, the offer is shown as soon as the grilling ends.
   */
  onConversationGrillEnded?: () => Promise<void>;
  /** What the conversation's grilling is doing to the left pane (MOTIR-11802 ·
   *  MOTIR-11805): the host draws the writing line, or the banner over the
   *  requirement. Reported on every change; absent, the pane is drawn as before. */
  onGrillPaneChange?: (state: GrillPaneState) => void;
  /** The offer whose answer is in flight — its controls are disabled. */
  offerAnsweringTurnId?: string | null;
  /** The last refused answer, on the offer it was for. */
  offerRefusal?: { turnId: string; code: string } | null;
  /**
   * THE PROVIDER LIMIT (Story MOTIR-9540 · MOTIR-9622): `'retrying'` while the session waits to
   * retry a provider 429 and carries no failure — the host derives it from the progress reading
   * with `providerLimitView`, so a failure already won. Absent or null, no banner.
   */
  providerLimit?: 'retrying' | null;
}

export function PlanChangeRail({
  launch,
  projectName,
  justReturnedFromOnboarding,
  initialDraft,
  autoSendTurn,
  autoSendKey = null,
  autoSendIntoThread = false,
  onAutoSend,
  initialDraftCaret,
  followUp = null,
  guideOrigin = null,
  startPrompt = null,
  state,
  index,
  targets,
  onAddTarget,
  onRemoveTarget,
  onSend,
  onRetry,
  onCorrectTurn,
  onApprove,
  onDiscard,
  onStop,
  onSkipFinalCheck,
  canManageSettings = false,
  gateView = { kind: 'ungated' },
  declining = false,
  onRequestDecline,
  onCancelDecline,
  onConfirmDecline,
  staleRefused = false,
  approveProgress = null,
  conversationElsewhere = null,
  onStartNewSession,
  onConfirmRestart,
  onAnswerRestart,
  onCarrySend,
  onPlanAgain,
  onResume,
  onDiscarded,
  canResume = true,
  onSelectProposal,
  onAnswerRunPause,
  onPickQuestionOption,
  onShowEarlierNarration,
  onOpenSession,
  onConfirmPlanOffer,
  onDeclinePlanOffer,
  onConversationGrillEnded,
  onGrillPaneChange,
  offerAnsweringTurnId = null,
  offerRefusal = null,
  providerLimit = null,
}: PlanChangeRailProps) {
  const t = useTranslations('planningWorkspace');
  const readerRoutes = useReaderRoutes();
  const tp = useTranslations('approvalGate.planApproval');
  const tRefusal = useTranslations('approvalGate.refusal.alreadyDecided');
  // An ASKED plan (MOTIR-6037): its gate is awaiting, so the review block is the gate's
  // mirror and speaks the gate's words.
  const gated = gateView.kind !== 'ungated';
  // …and the plan it asked about was declined HERE: the conversation stays readable,
  // and a marker says what happened (Panel 6).
  const declinedHere = state.decided === 'declined' && Boolean(state.review?.gate);
  // A PLAN RUN is writing (MOTIR-6037's hand-off, Panel 9): the planner has what it needs
  // and the run is a server job, so the reader may leave. An ASK run carries no plan id.
  // ⚠️ ONLY ONCE THE RUN HAS SETTLED ITS TARGET (MOTIR-8203). Before that the run is
  // still in its conversation phase and may come back with a question, so "I have
  // what I need" would be false and would send the person away at the one moment
  // the planner may need them. `planRunPhase` is the one definition of the boundary.
  const runPhase = planRunPhase(state);
  const writing = runPhase === 'planning';
  const conversing = runPhase === 'conversation';
  const conversationAck = conversationAckFor(state);
  // An ASK turn's quick reply (MOTIR-11797), while the turn on screen is not a plan run.
  const askAck = askAckFor(state);
  // …and it is REWRITING the plan in hand rather than writing a first one.
  const rewritingPlan = writing && Boolean(state.review) && !state.decided;
  const tc = useTranslations('planningWorkspace.conversation');
  const locale = useLocale();
  const typeLabel = useTypeLabel();
  const tcs = useTranslations('planningWorkspace.codeUnsearchable');
  const ts = useTranslations('planningWorkspace.session');
  // The Planning tab's own copy (§ 36.13) — its reopened line, nothing else.
  const tWorkbenchPlanning = useTranslations('workbench.planning');
  const tWorkbenchPlanningSession = useTranslations('workbench.planningSession');
  const tr = useTranslations('planningWorkspace.restart');
  const relativeTime = useRelativeTime();
  const [draft, setDraft] = useState(initialDraft ?? '');
  // THE SEEDED SEND THAT FAILED keeps its words (MOTIR-6210). The composer clears
  // the field the moment it submits, and an anchored first turn has no optimistic
  // bubble — so a refused seeded send (`422 SEED_NOT_APPLICABLE`, or any failure)
  // would otherwise leave the person with nothing. The text of the seeded rail's
  // FIRST send is held here, and put back when that send comes back as an error.
  // Adjusted DURING RENDER, React's "storing information from previous renders"
  // shape, rather than in an effect: the error is a render input, not an event.
  const [seededSend, setSeededSend] = useState<string | null>(null);
  const [seenErrorCode, setSeenErrorCode] = useState(state.errorCode);
  // THE REFUSED SEND KEEPS ITS WORDS (MOTIR-7643): a send another holder's card
  // refused is put back in the — now disabled — field, so nothing typed is lost.
  const [lastSent, setLastSent] = useState<string | null>(null);
  // THE START PROMPT'S PRESS (MOTIR-10624): set from Start until the turn lands or fails.
  // The claim it was taken under is the flag: `null` until a press.
  const [startClaim, setStartClaim] = useState<string | null>(null);
  // The same press, readable inside one tick: two presses before a re-render
  // must still let only one through.
  const startPressRef = useRef(false);
  // The press is over once the state says so (landed or failed).
  useEffect(() => {
    if (startClaim === null) startPressRef.current = false;
  }, [startClaim]);
  // The FIRST message typed in the start box, until it lands: a refused send gives it back.
  const [typedFirst, setTypedFirst] = useState<string | null>(null);
  const [seenHeld, setSeenHeld] = useState(state.targetHeld ?? null);
  if ((state.targetHeld ?? null) !== seenHeld) {
    setSeenHeld(state.targetHeld ?? null);
    if (state.targetHeld && lastSent !== null && draft === '') setDraft(lastSent);
  }

  const busy = state.phase === 'streaming' || state.phase === 'deciding';
  const railRef = useRef<HTMLElement>(null);
  const turns = state.session?.turns ?? [];
  // A forwarded change is a thread turn AND a mailbox entry: the thread draws it,
  // the standalone queued render below skips it (MOTIR-7998).
  const runPause = pauseOf(state);
  const threadOwned = threadOwnedMailboxIds(turns, pauseOwnedIds(runPause));
  const pauseReplyEntry = runPause?.mailboxEntryId
    ? (state.queued.find((q) => q.id === runPause.mailboxEntryId) ?? null)
    : null;
  // THE CODE-STOP BANNER (MOTIR-9170). Its pause is drawn by the banner, not by `PauseThread`.
  // A pause the person resumed is remembered, so a NEW code stop after it reads as the
  // re-check's answer ("Checked just now: … still can't be searched").
  const [resumedCodePause, setResumedCodePause] = useState<string | null>(null);
  if (
    runPause?.kind === 'code_unsearchable' &&
    runPause.answer === 'resumed' &&
    resumedCodePause !== runPause.id
  ) {
    setResumedCodePause(runPause.id);
  }
  const codeStop =
    runPause?.kind === 'code_unsearchable' && runPause.answer === null ? runPause : null;
  const keptCount = index?.counts.added ?? 0;
  const pauseBlock = runPause ? (
    runPause.kind === 'code_unsearchable' ? (
      <>
        {runPause.answer === 'resumed' ? (
          <p
            className="text-center text-xs text-(--el-text-secondary)"
            data-testid="code-unsearchable-resumed"
          >
            {tc('answeredMarker')}
          </p>
        ) : null}
        {codeStop ? (
          <>
            {keptCount > 0 ? (
              <p
                className="text-center text-xs text-(--el-text-secondary)"
                data-testid="code-unsearchable-record"
              >
                {tcs('keptRecord', { count: keptCount })}
              </p>
            ) : null}
            <CodeUnsearchableBanner
              repos={codeStop.repos ?? []}
              where="walk"
              onResume={() => onAnswerRunPause?.('resume')}
              resuming={Boolean(state.answeringPause)}
              stillBlocked={
                resumedCodePause !== null && resumedCodePause !== codeStop.id
                  ? ([...(codeStop.repos ?? [])].sort((a, b) =>
                      a.repoRef.localeCompare(b.repoRef),
                    )[0] ?? null)
                  : null
              }
            />
          </>
        ) : null}
      </>
    ) : (
      <PauseThread
        pause={runPause}
        pending={Boolean(state.answeringPause)}
        onAnswer={(choice) => onAnswerRunPause?.(choice)}
        {...(onPickQuestionOption
          ? {
              questionPick: {
                onPick: onPickQuestionOption,
                onOwnWords: () => railRef.current?.querySelector('textarea')?.focus(),
              },
            }
          : {})}
        replyEntry={pauseReplyEntry}
        refusalCode={state.pauseAnswerRefusal?.code ?? null}
      />
    )
  ) : null;
  const pauseAnchor = runPause ? pauseAnchorIndex(turns, runPause) : -1;
  // THE PAUSED STATE: an unanswered pause, or a reply the run has not read yet.
  const paused =
    runPause !== null &&
    (runPause.answer === null ||
      (runPause.answer === 'replied' && pauseReplyEntry?.read === false));
  // THE REFUSED ANSWER KEEPS ITS WORDS, once: a reply the run never read is put back
  // in the box when the box is empty.
  const pauseRefusal = state.pauseAnswerRefusal ?? null;
  const [seenPauseRefusal, setSeenPauseRefusal] = useState<typeof pauseRefusal>(null);
  if (pauseRefusal !== seenPauseRefusal) {
    setSeenPauseRefusal(pauseRefusal);
    if (pauseRefusal?.text && draft.trim() === '') setDraft(pauseRefusal.text);
  }
  const refusal = state.refusedForward ?? null;
  const [seenRefusal, setSeenRefusal] = useState<typeof refusal>(null);
  const [refusalRestored, setRefusalRestored] = useState(false);
  if (refusal !== seenRefusal) {
    // THE REFUSED CHANGE KEEPS ITS WORDS, once per refusal: the box gets them back
    // when it is empty, and a newer draft is the person's own and is left alone.
    setSeenRefusal(refusal);
    const restore = refusal !== null && draft.trim() === '';
    setRefusalRestored(restore);
    if (restore) setDraft(refusal.text);
  }
  const userTurns = turns.filter((turn) => turn.role === 'user');
  // Whether anything was PLANNED on this thread yet: an asked turn planned nothing.
  const planningStarted = userTurns.some(isPlanningTurn);
  const answeredJobs = new Set(
    turns.filter((turn) => turn.role === 'assistant').map((turn) => turn.jobId),
  );
  // AWAITING IS DERIVED FROM THE THREAD, never from local state — which is what
  // makes a question survive a reload and still be answerable hours later. The
  // rail, the composer and the markers all read this one derivation.
  const question = pendingQuestion(turns);
  // THE CORRECTION, derived from the thread rather than held in local state — the
  // same posture as `question` above, and for the same reason: it must survive a
  // reload and still be usable, because a person notices a mis-read whenever they
  // next look at the answer, not only in the seconds after it lands.
  //
  // It is offered only on the LATEST assistant turn, and only when that turn came
  // out of a `user` turn this thread still has. A question the planner is waiting
  // on is NOT correctable: re-running it would answer a question nobody asked
  // instead of the one the planner needs answered.
  const latest = latestAssistantTurn(turns);
  const origin = latest ? originatingUserTurn(turns, latest) : null;
  const correctable =
    latest && origin && latest.question === null
      ? {
          turnId: origin.id,
          // What the flip would PRODUCE, from what the turn last ran as. A turn
          // with no recorded intent predates the model and reads as `ask`, which
          // is also the door every turn now goes through.
          direction: ((origin.intent ?? 'ask') === 'ask' ? 'plan_change' : 'ask') as
            | 'plan_change'
            | 'ask',
          pending: busy,
          corrected: origin.intentCorrected,
          onCorrect: onCorrectTurn,
        }
      : null;
  if (state.errorCode !== seenErrorCode) {
    setSeenErrorCode(state.errorCode);
    // A pick's turn (MOTIR-6435) is restored from its prop: the rail sent it
    // itself, so the failure of that send is the one this error answers.
    const restore = seededSend ?? autoSendTurn ?? null;
    if (state.errorCode && restore !== null && userTurns.length === 0) {
      if (draft === '') setDraft(restore);
      setSeededSend(null);
    }
    // A FAILED START (design MOTIR-10623, *Behaviour the build must keep*) returns
    // the rail to the live prompt: the claim is given back, so Start is a live button
    // again rather than a dead one. Releasing is idempotent, so a StrictMode double
    // render changes nothing.
    if (state.errorCode && startClaim !== null && !planningStarted) {
      releasePickAutoSend(startClaim);
      setStartClaim(null);
    }
    // …and a first typed message that was refused goes back in the composer. A newer
    // draft is the person's own and is left alone.
    if (state.errorCode && typedFirst !== null) {
      if (userTurns.length === 0 && draft === '') setDraft(typedFirst);
      setTypedFirst(null);
    }
  }
  // THE PICK'S ONE-TIME SEND (MOTIR-6435). Fired once the conversation is idle
  // with no user turn — the first moment a send has a thread to land in. The ref
  // absorbs a StrictMode double effect; `claimPickAutoSend` a remount or a second
  // open on this page; the overlay only hands a turn over when the server has no
  // session this gate already seeded. A refused send puts the turn back in the
  // composer through the failed-send restore above.
  //
  // The WIDGET'S seeded turn (MOTIR-7050 · MOTIR-9325) is an ordinary ask and rides the same seam with two changes:
  // it joins whatever the open thread holds (`autoSendIntoThread`), and it is
  // sent through `onAutoSend`, which carries its triage bug as the ask's anchor.
  // Its claim is the triage bug's key (`debugAutoSendKey`), so the three layers
  // — the host's one-time take of the seed, this page-level claim, and the ref —
  // hold for it exactly as they do for a pick.
  const autoSentRef = useRef(false);
  const autoSendReady =
    Boolean(autoSendTurn) &&
    !state.readOnly &&
    (autoSendIntoThread
      ? state.phase === 'idle' || state.phase === 'review'
      : state.phase === 'idle' && userTurns.length === 0);
  const sendAuto = onAutoSend ?? onSend;
  useEffect(() => {
    if (!autoSendReady || !autoSendTurn || autoSentRef.current) return;
    autoSentRef.current = true;
    if (autoSendKey !== null && !claimPickAutoSend(autoSendKey)) return;
    sendAuto(autoSendTurn);
  }, [autoSendReady, autoSendTurn, autoSendKey, sendAuto]);

  // No starters while the rail HOLDS A SEED (design MOTIR-6206 sheet 2): the seed
  // is the start. Cleared, the rail is an ordinary item re-plan again. A pick's
  // follow-up never shows them: its first turn is the start, sent for the person.
  const holdsSeed =
    (Boolean(initialDraft) && draft.trim() !== '') || followUp !== null || guideOrigin !== null;
  // THE START PROMPT'S PHASE (MOTIR-10624), derived from the THREAD: live while
  // nothing was planned, starting while a press is in flight on this page, spent once
  // planning started from here — and `null` (today's opener) for a thread
  // begun some other way, an open still loading, a read-only viewer, or a card
  // another holder's session has (the shipped `TargetRefusal` speaks instead).
  const startLine = startPrompt
    ? t(startPrompt.face === 'replan' ? 'startTurn.replan' : 'startTurn.plan', {
        key: startPrompt.target.identifier,
      })
    : '';
  // A press ENDS when its turn lands: the claim is given back, so a thread that
  // later swaps onto an EMPTY session in place (Plan something new) draws the live
  // prompt again rather than a press that finished long ago (review on #4034).
  // The thread, not the claim, is what keeps a landed start from being re-offered.
  if (typedFirst !== null && userTurns.length > 0) setTypedFirst(null);
  if (startClaim !== null && planningStarted) {
    releasePickAutoSend(startClaim);
    setStartClaim(null);
  }
  // A claim held on this page by a rail that is GONE (a remount) is a press in
  // flight only while the conversation is still working on it. Idle with no user
  // turn, that send ended with the rail that made it — the workspace's own send is
  // aborted with it — so the prompt is live and Start may take the claim over.
  const orphanedStart = (spec: PlanStartPromptSpec) =>
    !startPressRef.current && !busy && pickAutoSendClaimed(spec.claimKey);
  const startPhase =
    startPrompt && state.phase !== 'loading' && !state.readOnly && !state.targetHeld
      ? planStartPhase({
          userTurns,
          startLine,
          starting: startClaim !== null || (busy && pickAutoSendClaimed(startPrompt.claimKey)),
        })
      : null;
  // The spec while the prompt is LIVE — the only state in which a press may start it.
  const liveStart = startPhase === 'live' ? startPrompt : null;
  // Send the typed text as it stands. Grill me rides the send that opens the
  // conversation.
  const sendTyped = (text: string) => {
    if (liveStart && userTurns.length === 0) setTypedFirst(text.trim());
    setLastSent(text);
    if (!state.session && grillOptIn.on) onSend(text, { grillMe: true });
    else onSend(text);
  };
  // START WITH NOTHING TYPED plans at once: the start line goes through the rail's own
  // send, so the paywall, a held target and every send error behave exactly as for a
  // typed message. The claim makes it once per anchor per page. Typed text never comes
  // here (Bug MOTIR-13780): it is asked first, whichever control sent it.
  const startFromPrompt = (spec: PlanStartPromptSpec): boolean => {
    // Two presses inside one tick both see a live button; the claim lets one through.
    if (orphanedStart(spec)) releasePickAutoSend(spec.claimKey);
    if (!claimPickAutoSend(spec.claimKey)) return false;
    startPressRef.current = true;
    setStartClaim(spec.claimKey);
    setLastSent('');
    onSend(startLine, { start: true });
    return true;
  };
  const showStarters =
    userTurns.length === 0 &&
    !busy &&
    state.phase !== 'loading' &&
    !holdsSeed &&
    // The prompt is the one action this door is for; hints would compete with it.
    startPhase === null;
  // An ITEM re-plan opens by ASKING (MOTIR-910 / design panels 2 + 4 + 5): the
  // composer is pre-focused and prompts for what's wrong, and what the user types
  // is the FIRST CHAT TURN — the reason itself, which MOTIR-908 classifies. There
  // is no pre-workspace form and no separate reason field. Plan mode has no such
  // prompt (the item's own description is the scope), and neither does a
  // PROJECT-level re-plan, whose opener + starter chips already frame the ask
  // (MOTIR-1730's shipped copy, deliberately untouched). Once the conversation
  // has started the composer returns to its ordinary placeholder.
  const askingForReason =
    launch.mode === 'replan' && launch.itemKey !== null && userTurns.length === 0;
  // A PENDING QUESTION outranks every other placeholder — including the re-plan
  // ask, which is itself a one-time prompt: the planner is blocked, and the one
  // thing the composer should be asking for is the answer that unblocks it.
  // THE ENDED SESSION (AMENDMENT 23 §1): read from the server's row, so a reload
  // draws the same end. It accepts no turn — the composer slot says so instead.
  const ended = Boolean(state.session?.endedAt);
  // Ended by Approve or Decline: its kept too-far requests are offered BELOW the end
  // marker (MOTIR-11521), so the marker is drawn above the first such offer turn.
  const decidedEnd =
    ended && (state.session?.endReason === 'approved' || state.session?.endReason === 'declined');
  const firstAfterDecisionIndex = decidedEnd
    ? turns.findIndex((t) => t.role === 'assistant' && t.offer?.afterDecision)
    : -1;
  // The plan offer's MID-PLANNING variant (MOTIR-9294): a PLANNING run in flight, a
  // plan still being written (a reopened one is the live review), or a plan still
  // waiting for its decision. An ask streaming carries no plan id, and plans nothing.
  const offerMidPlanning = alreadyPlanning({
    phase: state.planId ? state.phase : 'idle',
    hasUndecidedPlan: Boolean(state.review) && !state.decided,
    writingPlan: Boolean(state.liveReview),
  });
  // A FAILED HOSTED ATTEMPT WAITS TO BE RESUMED (Story MOTIR-7905 · MOTIR-7918): the session
  // is OPEN, so there is no end marker, no *Start a new session* and no Try again — the
  // failure line with Resume stands in their place. Read from the server's row, so a reload
  // draws the same thing. `resumable === false` is situation 2 (a plan waits), MOTIR-7941's.
  const failure = !ended ? (state.session?.failure ?? null) : null;
  const awaitsResume = failure !== null && failure.resumable !== false;
  // THE "GRILL ME" MODE (Task MOTIR-1101 · Subtask MOTIR-8447; design § Grill me,
  // G1/G2). Its gate is the run's PHASE, read from `planRunPhase` above and never
  // re-derived: the control is drawn in the conversation phase (or before any run
  // has started — the person turns it on, then sends the message that starts
  // one), and it is NOT rendered once the run hands off to planning, nor over a
  // plan that is no longer being written. Recomputed every render, because the
  // phase can flip BACK (the planner stepping out of the walk to ask what a change
  // meant) and the control returns with the session's own value.
  const beforeAnyRun =
    runPhase === null &&
    state.planId === null &&
    !state.review &&
    !state.liveReview &&
    (state.phase === 'idle' || state.phase === 'streaming');
  const grillVisible = !state.readOnly && !ended && (conversing || beforeAnyRun);
  const grillOptIn = useGrillOptIn(state.session ?? null);
  const grill = useGrillSession({
    on: grillOptIn.on,
    planId: conversing ? (state.planId ?? state.liveReview?.id ?? null) : null,
    active: conversing,
    personTurns: userTurns.length,
  });
  // GRILL ME BEFORE PLANNING (Story MOTIR-9221 · Subtask MOTIR-9316; design § Grill me
  // before planning): a SECOND instance of the hook, over the conversation itself.
  // With the switch on, an answer carrying a plan offer opens a grilling and the
  // offer is HELD — drawn under the thread, with what was settled, once it ends.
  // Its one input is the conversation's LATEST plan offer; the hold is the hook's. With
  // Grill me on, the read offers nothing yet (MOTIR-11798): its `grill` hand-off opens
  // the grilling in the plan offer's place, and the grilling's end turns it into the
  // plan offer holding the requirement — so no requirement exists before the questions.
  const latestOfferIndex = turns.findLastIndex(
    (turn) =>
      turn.role === 'assistant' && (turn.offer?.kind === 'plan' || turn.offer?.kind === 'grill'),
  );
  const latestOfferTurn = latestOfferIndex >= 0 ? turns[latestOfferIndex]! : null;
  const grillOffer: GrillOffer | null =
    latestOfferTurn && latestOfferTurn.offer
      ? {
          turnId: latestOfferTurn.id,
          createdAt: latestOfferTurn.createdAt,
          personTurnsBefore: turns.slice(0, latestOfferIndex).filter((turn) => turn.role === 'user')
            .length,
          // Only an offer the person could confirm is grilled over: one that cannot
          // start draws its cannot-start line, and never holds.
          grillable:
            (latestOfferTurn.offer.state ?? 'undecided') === 'undecided' &&
            !latestOfferTurn.offer.cannotStart &&
            offerAnswerable(turns, latestOfferIndex, {
              canContinue: !ended && !state.readOnly,
              hasActions: Boolean(onConfirmPlanOffer && onDeclinePlanOffer),
            }),
          decided: (latestOfferTurn.offer.state ?? 'undecided') !== 'undecided',
          handoff: latestOfferTurn.offer.kind === 'grill',
          requirement:
            latestOfferTurn.offer.kind === 'plan' && Boolean(latestOfferTurn.offer.requirement),
        }
      : null;
  const convGrill = useGrillSession({
    on: grillOptIn.on,
    planId: null,
    active: false,
    personTurns: userTurns.length,
    conversation: state.session
      ? {
          id: state.session.id,
          offer: grillOffer,
          enabled: beforeAnyRun && !state.readOnly && !ended && state.session.origin !== 'guide',
        }
      : null,
  });
  // THE OFFER IS SHOWN ONLY ONCE ITS REQUIREMENT IS READ (Bug MOTIR-10255). The
  // grilling's end stores the requirement it wrote ON THE OFFER, which this rail and
  // the left pane read from the thread, so an ended grilling keeps the offer held
  // until the thread has been read again — the person never sees, or confirms, the
  // requirement from before their answers. Read once per ended grilling.
  const endedGrillId =
    convGrill.session?.scope.kind === 'conversation' && convGrill.session.status === 'ended'
      ? convGrill.session.id
      : null;
  const [threadReadFor, setThreadReadFor] = useState<string | null>(null);
  const threadReadAskedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!endedGrillId || !onConversationGrillEnded) return;
    if (threadReadAskedRef.current === endedGrillId) return;
    threadReadAskedRef.current = endedGrillId;
    // A failed read still shows the offer: the server-stored requirement is what a
    // Confirm starts from, whatever this rail drew.
    const shown = () => setThreadReadFor(endedGrillId);
    void onConversationGrillEnded().then(shown, shown);
  }, [endedGrillId, onConversationGrillEnded]);
  const convHold: OfferHold =
    convGrill.hold === 'shown' &&
    onConversationGrillEnded &&
    endedGrillId !== null &&
    threadReadFor !== endedGrillId
      ? 'held'
      : convGrill.hold;
  const heldOfferTurnId = convHold && latestOfferTurn ? latestOfferTurn.id : null;
  const convGrillSession =
    convGrill.session?.scope.kind === 'conversation' && heldOfferTurnId ? convGrill.session : null;
  const [grillOwnWords, setGrillOwnWords] = useState(false);
  // THE SWITCH-OFF CONFIRMATION (Story MOTIR-11799 · Subtask MOTIR-11802; design
  // § Grill me — the switch-off confirmation). Switching Grill me off, or pressing Stop
  // grilling, while a grilling is open or about to open asks first; only Confirm ends
  // it, and the switch reads on until then. With nothing open or pending the switch
  // simply goes off. "About to open" is a held offer whose session is not there yet,
  // or the read itself still running with Grill me on — its hand-off then opens a
  // grilling that ends at once and writes the requirement (MOTIR-11803).
  const [offConfirm, setOffConfirm] = useState<'switch' | 'stop' | null>(null);
  const grillEnding = convGrill.writing;
  const grillOpenOrPending =
    (convHold === 'held' && !grillEnding) ||
    (beforeAnyRun && grillOptIn.on && state.phase === 'streaming' && !state.planId);
  const changeGrillSwitch = (next: boolean) => {
    if (!next && grillOptIn.on && grillOpenOrPending) {
      setOffConfirm('switch');
      return;
    }
    grillOptIn.setOn(next);
  };
  const confirmGrillOff = () => {
    const how = offConfirm;
    setOffConfirm(null);
    if (how === 'switch') grillOptIn.setOn(false);
    else if (how === 'stop') convGrill.stop();
  };
  const grillSettledCount = convGrillSession?.settled.length ?? 0;
  // The pane follows the grilling: the writing line while the requirement is written;
  // over a requirement already shown (MOTIR-11805), the updating banner while it is
  // grilled and the updated one once its end rewrote it with answers.
  const grillUpdated =
    convGrill.overRequirement &&
    convHold === 'shown' &&
    convGrillSession?.status === 'ended' &&
    convGrillSession.endReason !== 'nothing_to_ask' &&
    (convGrillSession.settled.length > 0 || convGrillSession.assumptions.length > 0);
  const grillPane: GrillPaneState = convGrill.overRequirement
    ? convHold === 'held'
      ? 'updating'
      : grillUpdated
        ? 'updated'
        : null
    : grillEnding
      ? 'writing'
      : null;
  useEffect(() => {
    onGrillPaneChange?.(grillPane);
  }, [grillPane, onGrillPaneChange]);
  // The session's question, on the rail's question surface — only in the
  // conversation phase. The hand-off hides it; what was settled stays stored.
  // Before planning, the conversation grilling's own question takes that place.
  // Both read the question still OPEN, never the stored one: the server keeps
  // `pendingQuestion` until the next planner turn replaces it, so after an answer
  // whose read failed the stored question is one the person already answered, and
  // routing a typed message to it would store a second answer (MOTIR-10865).
  const grillQuestion = conversing && grill.session ? openQuestion(grill.session) : null;
  const convQuestion =
    convHold === 'held' && convGrillSession ? openQuestion(convGrillSession) : null;
  /** The plan offer row's inputs for the answer turn at `i` (MOTIR-9294). */
  const planOfferPropsFor = (
    turn: PlanChangeTurnDto,
    i: number,
  ): Omit<PlanOfferProps, 'turnId' | 'offer' | 'workItemRefs'> => ({
    answerable: offerAnswerable(turns, i, {
      // A decided conversation takes no turn, but its kept requests' offers are still
      // answered on it (MOTIR-11521): Confirm opens a new conversation.
      canContinue:
        (!ended || (decidedEnd && Boolean(turn.offer?.afterDecision))) && !state.readOnly,
      hasActions: Boolean(onConfirmPlanOffer && onDeclinePlanOffer),
    }),
    answering: offerAnsweringTurnId === turn.id,
    // An ASK turn running holds the row still; a planning run does not — that is
    // the mid-planning confirm's whole case.
    busy: state.phase === 'deciding' || (state.phase === 'streaming' && !state.planId),
    midPlanning: offerMidPlanning,
    refusal: offerRefusal?.turnId === turn.id ? offerRefusal.code : null,
    sessionTargetKeys: state.session?.targetKeys ?? [],
    ...(onConfirmPlanOffer ? { onConfirm: onConfirmPlanOffer } : {}),
    ...(onDeclinePlanOffer ? { onDecline: onDeclinePlanOffer } : {}),
  });
  // The first failure this viewer saw on this session: a newer one is *failed again*.
  const [firstFailure, setFirstFailure] = useState<{ sessionId: string; at: string } | null>(null);
  const failureSessionId = state.session?.id ?? null;
  const failureAt = failure?.failedAt ?? null;
  // Adjusted DURING RENDER (React's derived-state pattern): remember the first failure seen on
  // this session, without an effect's extra frame.
  if (
    failureSessionId !== null &&
    failureAt !== null &&
    (firstFailure === null || firstFailure.sessionId !== failureSessionId)
  ) {
    setFirstFailure({ sessionId: failureSessionId, at: failureAt });
  }
  // OPENED ON A PENDING QUESTION (Story MOTIR-7905 · MOTIR-7918; panel 1): a door that lands on
  // a session whose planner is waiting for an answer scrolls the question into view and puts the
  // cursor in the composer, ONCE per opened session. A question that arrives LIVE in a thread
  // the viewer is already in is not "opened on" and steals nothing. (`railRef` is declared
  // above, with `busy`: the question's own-words reply focuses the composer through it too.)
  const openedRef = useRef<string | null>(null);
  const openedSessionId = state.session?.id ?? null;
  const hasPendingQuestion = question !== null;
  useEffect(() => {
    if (openedSessionId === null || state.phase === 'loading') return;
    if (openedRef.current === openedSessionId) return;
    openedRef.current = openedSessionId;
    if (!hasPendingQuestion) return;
    document.getElementById(PENDING_QUESTION_ID)?.scrollIntoView({ block: 'center' });
    railRef.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus();
  }, [openedSessionId, hasPendingQuestion, state.phase]);
  const failedAgain =
    failureAt !== null &&
    firstFailure !== null &&
    firstFailure.sessionId === failureSessionId &&
    failureAt > firstFailure.at;
  // PLAN SOMETHING NEW (MOTIR-7650; design panels 1 + 5): offered on the viewer's
  // OWN open `conversation` session only — never on a guide conversation (A3.5), a
  // read-only reopen, somebody else's session, or an ended one, which already
  // shows its own way forward. Disabled, with its reason, while a run streams.
  const restartable =
    Boolean(onConfirmRestart) &&
    state.session !== null &&
    !ended &&
    !state.readOnly &&
    state.session.origin === 'conversation' &&
    state.session.startedByViewer !== false;
  const restartBusy = busy || Boolean(state.restarting);
  // THE PLAN SOMETHING NEW DIALOG (MOTIR-11261; design MOTIR-11260). The rail owns
  // whether it is open, whether a confirm is in flight, and whether the last one
  // failed; the hook owns the restart itself.
  const restartControlRef = useRef<HTMLButtonElement>(null);
  const [restartDialogOpen, setRestartDialogOpen] = useState(false);
  const [restartConfirming, setRestartConfirming] = useState(false);
  const [restartFailed, setRestartFailed] = useState(false);
  // Where focus goes when the dialog closes: back to the control on Keep planning,
  // to the new session's composer after a restart (design § focus).
  const restartFocusComposerRef = useRef(false);
  // The plan line (panels 3 and 3b): a plan being written stops; a plan waiting
  // for review stays with the earlier session. The same facts `hasUndecidedPlan`
  // and `writingPlan` read for the composer.
  const restartPlan: PlanRestartDialogPlan = state.liveReview
    ? 'writing'
    : state.review && !state.decided
      ? 'waiting'
      : null;
  // The control and the dialog's buttons are disabled while anything is in
  // flight, so these handlers run only when their press is legal.
  const openRestartDialog = () => {
    setRestartFailed(false);
    restartFocusComposerRef.current = false;
    setRestartDialogOpen(true);
  };
  const keepPlanningFromDialog = () => {
    setRestartDialogOpen(false);
    setRestartFailed(false);
  };
  const confirmRestartFromDialog = async (confirm: () => Promise<boolean>) => {
    setRestartFailed(false);
    setRestartConfirming(true);
    let ok = false;
    try {
      ok = await confirm();
    } catch {
      ok = false;
    }
    setRestartConfirming(false);
    if (ok) {
      restartFocusComposerRef.current = true;
      setRestartDialogOpen(false);
    } else {
      setRestartFailed(true);
    }
  };
  // The confirm is ANSWERABLE while it is the latest turn of an open session
  // (A3.2): a later turn leaves it as a record without its buttons.
  const lastTurn = turns.at(-1) ?? null;
  const confirmPending =
    !ended && !state.readOnly && lastTurn?.confirm === 'new_session' && Boolean(onAnswerRestart);
  // ANOTHER HOLDER'S CARD (AMENDMENT 23 §4) disables the composer while it is in
  // the tray; taking it out of the tray (other targets remaining) re-enables it.
  const held = state.targetHeld ?? null;
  const heldBlocks =
    held !== null &&
    (targets.length === 0 || targets.some((target) => target.identifier === held.target));
  const copied = copiedTurnCount(state.session);
  // THE CARRY (MOTIR-7932): the owner of an ended session whose plan still waits
  // gets the LIVE composer, with its gloss, in place of the ended slot (design
  // states 1–2). A carry refused because the plan was decided gives way to the slot.
  const carries =
    ended &&
    Boolean(onCarrySend) &&
    !state.carryDecided &&
    carriesWaitingPlan(state.session, state.readOnly);
  // The plan on screen moved here with the conversation (design state 4).
  const planMovedHere =
    Boolean(state.carriedFrom) && state.session?.copiedFromSessionId === state.carriedFrom;
  const stale = state.stalePlan ?? null;
  const staleTurnShown = stale !== null && turns.some((turn) => turn.id === stale.turnId);
  const staleNotice =
    stale !== null ? (
      <div className="flex items-start gap-2">
        <span
          aria-hidden="true"
          className="flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-(--el-accent) text-xs font-semibold text-(--el-accent-text)"
        >
          <BrandMark variant="mark" tone="inverted" size={PLAN_AT_WORK_GLYPH_PX} />
        </span>
        <div className="min-w-0 flex-1">
          <StalePlanNotice
            finishedCards={stale.finishedCards}
            onPlanAgain={() => onPlanAgain?.()}
            pending={stale.pressing}
            accepted={stale.outcome === 'accepted' || stale.outcome === 'superseded'}
            refused={stale.outcome === 'refused'}
            restored={stale.outcome === 'restored'}
            writing={state.phase === 'streaming'}
          />
        </div>
      </div>
    ) : null;
  const tGrill = useTranslations('sharpen.question');
  const tGrillMarkers = useTranslations('sharpen.markers');
  // GRILL ME FAILED, AND THE RUN HANDED OFF ANYWAY (MOTIR-8781): the thread is drawn only
  // in the conversation phase, and the plan run leaves that phase at once, so a grilling
  // whose turn failed (or never opened) would otherwise be invisible — the person turned
  // it on, was never asked, and the plan was written without them. Say so, once.
  const grillFailedNotice = grillFailedAfterHandoff({
    writing,
    on: grillOptIn.on,
    session: grill.session,
    error: grill.error,
  });
  const composerPlaceholder = heldBlocks
    ? ts('refused.placeholder', { key: held.target })
    : grillQuestion || convQuestion
      ? tGrill(grillOwnWords ? 'ownWordsPlaceholder' : 'composerPlaceholder')
      : question || isOpenUnclear(runPause)
        ? tc('composerPlaceholderAnswer')
        : startPhase === 'live' || startPhase === 'starting'
          ? t(
              startPrompt?.face === 'replan'
                ? 'startPrompt.placeholderReplan'
                : 'startPrompt.placeholderPlan',
            )
          : askingForReason
            ? tc('composerPlaceholderReplan')
            : targets.length > 0
              ? tc('composerPlaceholderTargets')
              : tc('composerPlaceholder');

  // What the THREAD is anchored at, per the server (`PlanChangeSessionDto`) —
  // not the local tray. A sent turn is scoped by the session it landed in, so
  // the chips on the turn come from the record, not from what is picked now.
  const turnTargetKeys = state.session?.targetKeys ?? [];
  // …and what a PROJECT-thread turn sent from here was anchored on (MOTIR-7050):
  // the report widget's triage bug, drawn in the same target row. There is no
  // item header and nothing in the composer's tray — the turn is about the bug,
  // the conversation is still the project's.
  const turnAnchors = state.turnAnchors ?? {};

  // THE RAIL FOLLOWS THE NEWEST ACT — while the reader has not scrolled away
  // (MOTIR-4069; `design/ai-chat/plan-change-run-live.mock.html` sheet 5).
  // Measured: nine act lines fit at the 1366×768 floor after the ordinary
  // opening, and a real run emits several times that, so the transcript WILL
  // scroll in its first thirty seconds. Following is what keeps the record
  // readable; NOT following once the reader has scrolled up is what makes the
  // pinned running bar (which repeats the live line) the right place to look
  // instead. `useFollowNewest` holds the rule, shared with the plan page.
  // What the act rail draws. The hook keeps `progress` equal to the newest act,
  // so the two agree; a caller that hands the rail a live line and no record
  // (a host that never accumulated one) still gets that line drawn rather than
  // an empty region — the rail never says LESS than it was told.
  const acts: PlanChangeProgress[] =
    state.acts.length > 0 ? state.acts : state.progress ? [state.progress] : [];
  // THE PLANNER'S NARRATION (MOTIR-8064): the stored read, grouped per session —
  // the window plus the earlier pages the reader paged in, one derivation.
  const narration = state.narration ?? null;
  const narrationEntries = narration
    ? mergeNarrationEntries(state.narrationKept?.earlier ?? [], narration.entries)
    : [];
  const narrationGroups = narration
    ? groupNarration(
        { sessions: narration.sessions, entries: narrationEntries },
        state.narrationKept?.live ?? [],
      )
    : [];
  // THE WORKING-TURN ROW is drawn whenever its content is (MOTIR-9213): the
  // hand-off, the act record or the planner notes — and whenever Motir AI is at
  // work on the turn before its first act lands (a plan the rail watches being
  // written, an MCP agent's included, or a job streaming), so the mark that says
  // so is on screen from the work's first moment.
  // ONE RUN BLOCK PER PLANNER JOB, under the turn that started it (Bug MOTIR-11487;
  // design MOTIR-11486 § "The ordering rule"). The working row holds the run on
  // screen — the live one, else the newest — and every other run is drawn as a
  // finished block under its own turn, so the rail reads in the order it happened.
  const runs = narrationRuns(narrationGroups);
  const liveJobId =
    state.phase === 'streaming'
      ? state.jobId
      : state.liveReview
        ? (state.session?.lastJobId ?? null)
        : null;
  // The run on screen: the live job's own run; else the run still holding a live
  // session (plan.py, an agent over MCP, a session keyed by no job); else the newest.
  const workRun =
    (liveJobId !== null ? runs.find((run) => run.key === `ai:${liveJobId}`) : undefined) ??
    runs.findLast((run) => run.groups.some((group) => group.live)) ??
    (liveJobId === null ? (runs.at(-1) ?? null) : null);
  const workRunKey = workRun?.key ?? null;
  const workGroups = workRun?.groups ?? [];
  const workRowShown =
    writing ||
    acts.length > 0 ||
    workGroups.length > 0 ||
    Boolean(state.liveReview) ||
    state.phase === 'streaming';
  // The fold is ONE rail-wide state across the run blocks (design § "The
  // collapse-all control across run blocks").
  const notesFold = usePlannerNotesFold();
  const narrationEarlier = narrationEarlierCount(narrationEntries);
  const narrationTotal = narration ? narration.earlierCount + narration.entries.length : 0;
  // The notes a run's own sticky bar counts: its own sentences, and — for the
  // first run only, which the unread earlier page belongs to — the ones not yet in hand.
  const runTotal = (run: RailRun | null) =>
    run === null
      ? 0
      : run.groups.reduce((n, group) => n + group.messages.length, 0) +
        (run === runs[0] ? narrationTotal - narrationEntries.length : 0);
  // EVERY VERSION'S BRIEFING where it closed (design § "The earlier version, kept as
  // history"), drawn only while the plan in hand is undecided, as the briefing is.
  const reviewShown = Boolean(state.review) && !state.decided && !index.isEmpty;
  const layout = layoutRail({
    turns,
    runs,
    versions: reviewShown ? (state.review?.versions ?? []) : [],
    workRunKey,
    workJobId: liveJobId ?? workRun?.jobId ?? null,
    workShown: workRowShown,
  });
  // A revision this rail is following is writing: no decide panel at all (design
  // § "The panel rule"). The hand-off is the revision's one word on the decision.
  // A Visitor never gets one, in any state (design panel 7): the rail is theirs to
  // read, and nothing on it is theirs to decide.
  // "Writing" covers the revision's whole job, its conversation phase included: the
  // host holds the gate as rewriting from the moment a plan run streams into the
  // plan in hand (`PlanningWorkspaceHost`'s `planGateView`), before the job settles
  // into planning, and the held branch must not show under the follow-up then either.
  const revisingHere =
    state.phase === 'streaming' && state.planId !== null && Boolean(state.review) && !state.decided;
  const panelShown =
    reviewShown && !rewritingPlan && !revisingHere && readerRoutes.identifier === null;
  // The revision ended without a new version (failed): its failure line goes under
  // its run, ABOVE the old version's panel, which is decidable again.
  const failureAbovePanel =
    panelShown && !layout.currentTrailing && failure !== null && !awaitsResume;
  // WHAT LANDED LAST, per source that writes into the transcript while the planner
  // works: the act record, the plan's notes, and the notes stored on the conversation
  // and on each grilling (Grill me's live notes come from nowhere else). The notes are
  // named, not counted: their reads are windows, whose length stops growing (MOTIR-13944).
  const landed = [
    acts.length > 0 ? String(acts.length) : null,
    newestNarrationKey(state.narrationKept?.planId, narration?.entries),
    newestConversationNoteKey(state.session?.notes),
    newestConversationNoteKey(grill.session?.notes),
    newestConversationNoteKey(convGrillSession?.notes),
  ];
  const { ref: logRef, onScroll: onLogScroll } = useFollowNewest<HTMLDivElement>(
    landed.some((key) => key !== null) ? JSON.stringify(landed) : null,
  );

  // The briefing's chips: the summary's own refs (MOTIR-9697) over the session's
  // turn map, so a link no chat turn mentions still resolves live.
  const briefingRefs = {
    ...state.session?.workItemRefs,
    ...state.review?.summaryRefs,
  };
  // THE CURRENT VERSION'S BRIEFING (MOTIR-8149). A plan with no summary (written
  // before the briefing existed) keeps the canned pair: its section 3 says what was
  // left untouched and section 6 gives the counts, so the pair would only repeat it.
  const currentBriefing = state.review?.summary?.trim() ? (
    <Bubble role="assistant" testId="plan-change-briefing">
      <PlanBriefing summary={state.review.summary} workItemRefs={briefingRefs} />
    </Bubble>
  ) : (
    <>
      <Bubble role="assistant">
        {tc('summary', {
          added: index.counts.added,
          changed: index.counts.changed,
          removed: index.counts.removed,
        })}
      </Bubble>
      <Bubble role="assistant">{tc('lockedNote')}</Bubble>
    </>
  );
  // A VERSION'S BRIEFING where it closed (MOTIR-11487; design § "The earlier version,
  // kept as history"). The current one is drawn as it always was; an earlier one keeps
  // its text under the bubble's label slot — not dimmed, struck or folded — or, when it
  // closed before briefings were kept, one line in its place with its count.
  const versionBriefing = (version: PlanVersionDto, earlier: boolean) =>
    !earlier ? (
      <Fragment key={`version:${version.id}`}>{currentBriefing}</Fragment>
    ) : version.summary ? (
      <Bubble
        key={`version:${version.id}`}
        role="assistant"
        testId="plan-change-earlier-briefing"
        label={tc('revision.earlierVersion')}
      >
        <PlanBriefing summary={version.summary} workItemRefs={briefingRefs} />
      </Bubble>
    ) : (
      <Bubble key={`version:${version.id}`} role="assistant" testId="plan-change-earlier-unkept">
        <span className="text-(--el-text-secondary)">
          {tc('revision.earlierVersionUnkept', { count: version.itemCount })}
        </span>
      </Bubble>
    );
  // THE RUN ON SCREEN (MOTIR-9213's working row and what sits above it), drawn in
  // the transcript where its run goes — under the turn that started it — and kept
  // under one key, so moving it never remounts the act record's live region.
  const workBlock = (
    <Fragment key="plan-work">
      {/* The RUN, narrated: the shipped drafting row + a polite live region fed
            by the job's real progress frames. */}
      {/* The HAND-OFF (ADR Consequence 3). An ask turn that resolved to a plan
            change streams twice; naming the re-reading is what keeps the wait
            from reading as "that failed, it is trying again". The waiting row
            below never unmounts — only its text changes. */}
      {state.progress?.kind === 'redirected' ? (
        <p
          className="text-center text-xs text-(--el-text-secondary)"
          data-testid="plan-change-handoff"
        >
          {tc('handoff')}
        </p>
      ) : null}

      {/* THE ACT RAIL (MOTIR-4069) — an accumulating record, not a replacing
            line. Three columns: glyph · mono act label · the line
            (`design/ai-chat/plan-change-run-live.mock.html` sheet 3).

            ⚠️ THE SKIM AXIS IS THE MIDDLE COLUMN, NOT COLOUR. Every act line is
            the same ink; what a reader runs their eye down is a fixed-width
            column of short mono words, with the glyph as a second, non-textual
            cue. Deliberate: the rail already carries three coloured states
            (assistant, user, the accent review block) and a fourth hue would
            compete with them rather than help.

            It keeps the shipped `aria-live="polite"` region and its test id; since
            the per-call lines (MOTIR-7975) the region holds an announcer and the
            record is its sibling (`PlanActRecord`). */}
      {/* THE HAND-OFF BEFORE GENERATION (Story MOTIR-6012 · MOTIR-6037; design
            Part XXII §22.6, Panel 9). The moment a PLAN run starts writing, the planner
            says so in its own turn — a KEYED bubble, like `lockedNote`, so the words
            are the catalogue's and never the model's — and that the reader may leave:
            the run carries on server-side and the plan will be waiting in To approve.
            A revision of the plan in hand gets its own form. The link is a real
            anchor to the tab (§22.9). */}
      {/* THE CONVERSATION PHASE (MOTIR-8203): until the run settles what it is
            planning, the planner says only what is true — it is working out the
            ask and may still have a question. Keyed, like the hand-off it gives way
            to at `target_settled`; a question ends the run before either is due. */}
      {/* THE GRILLING (MOTIR-8447 routes it, MOTIR-8177 draws it): the session's
            turns on the rail's own surfaces, its pending question carrying the
            pending-question anchor when the run itself is not waiting on one. Gone
            at the hand-off — except an ENDED session's summary, which stays above
            the hand-off (design G5). */}
      {grill.session && (conversing || (writing && grill.session.status === 'ended')) ? (
        <SharpenThread
          session={grill.session}
          pending={grill.pending}
          error={grill.error}
          {...(question ? {} : { anchorId: PENDING_QUESTION_ID })}
          onAct={(action, opts) => {
            setGrillOwnWords(false);
            grill.act(action, opts);
          }}
          onStop={grill.stop}
          onSomethingElse={() => {
            setGrillOwnWords(true);
            railRef.current?.querySelector('textarea')?.focus();
          }}
          onRetry={grill.retry}
        />
      ) : null}
      {grillFailedNotice ? (
        <Bubble role="assistant" testId="grill-handoff-failed">
          {tGrillMarkers(grill.error === 'outOfCredits' ? 'handoffNoCredit' : 'handoffFailed')}
        </Bubble>
      ) : null}
      {/* PART 1's QUICK REPLY (MOTIR-10738): once the run's `conversation_ack`
            arrives, the bubble says back what the person asked for, in their
            language. Model output, so it is drawn as plain text. Until it arrives,
            and when it never does, the keyed line stands. */}
      {conversing ? (
        <Bubble role="assistant" testId="plan-conversation-phase">
          {conversationAck ?? tp('handoff.conversing')}
        </Bubble>
      ) : null}
      {/* AN ASK TURN'S QUICK REPLY (MOTIR-11797): every message the person sends gets
            one, so the turn being read answers within seconds — the turn's first
            assistant bubble, above the progress notes, gone once the answer lands. Model
            output, so plain text; nothing is drawn until it arrives. */}
      {askAck ? (
        <Bubble role="assistant" testId="plan-ask-ack">
          {askAck}
        </Bubble>
      ) : null}
      {/* THE WORKING TURN IS ONE ROW (MOTIR-9213; design § _The Motir mark at
            work_ › _Where the mark sits_, `planning-workspace--mark-at-work.mock.html`
            panels 1–4): the turn Motir AI is working on gathers the hand-off, the
            act record and the planner notes beside ONE avatar, the only mark in the
            overlay that ever moves. It flows while `motirAtWork` and holds the still
            mark otherwise. The wrapper is always mounted, so the act record's live
            region never remounts; the avatar is drawn only while the row has content. */}
      <div
        className="flex items-start gap-2"
        {...(workRowShown ? { 'data-testid': 'plan-work-row' } : {})}
      >
        {workRowShown ? (
          <PlanAtWorkMark
            progress={state.liveReview?.progress ?? null}
            failing={state.liveFailing}
            // A plan run in its planning phase, or any plan on screen, is read by
            // the plan's own progress, whatever stream is still open: a stalled,
            // failing or finished plan holds the mark still. That includes the
            // run's own plan once it has left `generating` and been handed over.
            turnStreaming={
              state.phase === 'streaming' &&
              runPhase !== 'planning' &&
              !state.liveReview &&
              !(state.planId !== null && state.review?.id === state.planId)
            }
          />
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          {/* The hand-off gives up its own avatar: it is the row's first message. */}
          {writing ? (
            <div
              data-testid="plan-handoff"
              className={`min-w-0 rounded-(--radius-card) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8) text-sm wrap-anywhere ${BUBBLE_FILL.default}`}
            >
              {tp.rich(rewritingPlan ? 'handoff.rewriting' : 'handoff.writing', {
                link: (chunks) => (
                  <Link
                    href={workbenchTabHref('approvals')}
                    className="font-semibold underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
                  >
                    {chunks}
                  </Link>
                ),
              })}
            </div>
          ) : null}

          <PlanActRecord
            acts={acts}
            streaming={state.phase === 'streaming'}
            sessionHeads={narrationGroups.some((group) => group.session !== null)}
            heads={narrationHeadLines(narrationGroups, tc)}
            autoResume={state.liveReview?.progress?.autoResume ?? null}
          />
          {/* THE PLANNER'S OWN WORDS (Story MOTIR-8060 · MOTIR-8064;
                `plan-change-run-live--narration.mock.html`): one group per session
                under its stored step words, from the review read — so it is all
                here again on reopen, after the plan ends, and for a Visitor. It is
                not a turn: no thread reader sees it. */}
          <PlanNarration
            inset="rail"
            groups={workGroups}
            total={runTotal(workRun)}
            earlierCount={workRun !== null && workRun === runs[0] ? narrationEarlier : 0}
            fold={notesFold}
            loadingEarlier={state.narrationKept?.loadingEarlier ?? false}
            {...(onShowEarlierNarration ? { onShowEarlier: onShowEarlierNarration } : {})}
            // The control rides only on a run this screen is following: a
            // finished plan has no check left to skip.
            {...(onSkipFinalCheck && state.phase === 'streaming'
              ? { onSkipCheck: onSkipFinalCheck }
              : {})}
            canManageSettings={canManageSettings}
          />
        </div>
      </div>
    </Fragment>
  );
  // A FINISHED run's block (design rule 3): its still avatar and its own notes, under
  // its own sticky bar. No hand-off and no act record — those belong to a run on screen.
  const runBlock = (run: RailRun) => (
    <div
      key={`run:${run.key}`}
      className="flex items-start gap-2"
      data-testid="plan-run-block"
      data-run={run.key}
    >
      <PlanAtWorkMarkView atWork={false} />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <PlanNarration
          inset="rail"
          groups={run.groups}
          total={runTotal(run)}
          earlierCount={run === runs[0] ? narrationEarlier : 0}
          loadingEarlier={state.narrationKept?.loadingEarlier ?? false}
          {...(onShowEarlierNarration ? { onShowEarlier: onShowEarlierNarration } : {})}
          fold={notesFold}
        />
      </div>
    </div>
  );
  const slotNode = (slot: Exclude<RailSlot, { kind: 'turn' }>) =>
    slot.kind === 'work'
      ? workBlock
      : slot.kind === 'run'
        ? runBlock(slot.run)
        : versionBriefing(slot.version, slot.earlier);

  return (
    <aside
      ref={railRef}
      className="flex h-full min-h-0 flex-col border-l border-(--el-border) bg-(--el-surface)"
      aria-label={t('railLabel')}
    >
      <div className="flex items-center gap-2 border-b border-(--el-border-soft) px-4 py-3">
        <span className="size-2 rounded-full bg-(--el-success)" aria-hidden="true" />
        <span className="font-mono text-xs font-semibold tracking-wide text-(--el-text-secondary) uppercase">
          {t('railLabel')}
        </span>
        <Pill tone="neutral" className="ml-auto" data-testid="planning-mode-chip">
          {guideOrigin
            ? t('guideSeed.chip')
            : followUp
              ? t('mode.followUp')
              : t(MODE_LABEL_KEY[launch.mode])}
        </Pill>
        {restartable ? (
          <RestartControl
            ref={restartControlRef}
            disabled={restartBusy}
            streaming={busy}
            onPress={openRestartDialog}
          />
        ) : null}
      </div>
      {onConfirmRestart ? (
        <PlanRestartDialog
          open={restartDialogOpen}
          plan={restartPlan}
          confirming={restartConfirming}
          failed={restartFailed}
          onKeepPlanning={keepPlanningFromDialog}
          onConfirm={() => void confirmRestartFromDialog(onConfirmRestart)}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (restartFocusComposerRef.current) {
              restartFocusComposerRef.current = false;
              railRef.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus();
            } else {
              restartControlRef.current?.focus();
            }
          }}
        />
      ) : null}

      {/* HISTORY (MOTIR-9307; design MOTIR-9305 panel 1): the viewer's own past
          conversations, collapsed, between the head and the thread. A member's
          alone — a Visitor's reader routes carry the project identifier. */}
      {onOpenSession && readerRoutes.identifier === null ? (
        <PlanHistorySection
          currentSessionId={state.session?.id ?? null}
          onOpenSession={(sessionId, targetKeys) => {
            if (sessionId !== state.session?.id) onOpenSession(sessionId, targetKeys);
          }}
        />
      ) : null}

      {/* THE PROVIDER-LIMIT RETRYING BANNER (MOTIR-9622; design panels 2–5): between the head
          (and History) and the log, outside its scroll, so it stays in view while turns scroll. A
          failure wins — the host passes it only when the session carries none. */}
      {providerLimit === 'retrying' && !ended && failure === null ? (
        <ProviderLimitRetryingBanner />
      ) : null}

      <div
        ref={logRef}
        onScroll={onLogScroll}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4"
        role="log"
      >
        {/* THE RETURN, acknowledged (MOTIR-4770 · design panel 5). One line,
            above the opener: the round trip closed, and the session picks up
            where it left off. */}
        {justReturnedFromOnboarding ? (
          <p
            data-testid="planning-return-ack"
            className="flex items-start gap-2 rounded-(--radius-control) bg-(--el-tint-mint) px-(--spacing-control-x) py-(--spacing-control-y) text-xs leading-relaxed text-(--el-text-strong)"
          >
            <Check className="mt-px size-3.5 flex-none" aria-hidden />
            <span>{t('returnAck')}</span>
          </p>
        ) : null}

        {/* WHICH conversation this is (MOTIR-6024; design §19.8). A NAMED one
            reopened from the Plans page says where it came from; a FRESH start
            with an earlier conversation for this scope points to it — until this
            conversation has a turn, when the rail is about it instead. */}
        {state.reopened && launch.via === 'planning' ? (
          // REOPENED FROM PLANNING (MOTIR-7831; design `design/workbench/design-notes.md`
          // § 36.6): the Planning tab's row carries `planVia=planning`, so this line names
          // that entrance. Only the plan's own requester reaches that tab, so there is one
          // form and no *started by {name}* twin; the glyph is the tab's `PenLine`, in the
          // slot the `approvals` line gives `Inbox`.
          <p
            data-testid="planning-reopened-from-planning"
            className="flex items-start gap-2 rounded-(--radius-control) border border-(--el-border) bg-(--el-page-bg) px-(--spacing-control-x) py-(--spacing-control-y) text-xs leading-relaxed text-(--el-text-strong)"
          >
            <PenLine className="mt-px size-3.5 flex-none" aria-hidden />
            <span>
              {tWorkbenchPlanning('reopened', {
                when: relativeTime(new Date(state.reopened.lastActivityAt)),
              })}
            </span>
          </p>
        ) : state.reopened && launch.via === 'resume' ? (
          // REOPENED FROM TO RESUME (MOTIR-7917; design `design/workbench/design-notes.md`
          // § 37.2): a failed session's **Open** carries `planVia=resume`. The tab is the
          // reader's own list, so — as with Planning — there is one form and no *started
          // by {name}* twin.
          <p
            data-testid="planning-reopened-from-resume"
            className="flex items-start gap-2 rounded-(--radius-control) border border-(--el-border) bg-(--el-page-bg) px-(--spacing-control-x) py-(--spacing-control-y) text-xs leading-relaxed text-(--el-text-strong)"
          >
            <RotateCcw className="mt-px size-3.5 flex-none" aria-hidden />
            <span>
              {tWorkbenchPlanningSession('reopened', {
                when: relativeTime(new Date(state.reopened.lastActivityAt)),
              })}
            </span>
          </p>
        ) : state.reopened && launch.via === 'approvals' ? (
          // REOPENED FROM TO APPROVE (MOTIR-6037; design Part XXII §22.2, §22.5): the
          // row's address carries `planVia=approvals`, so this line names the entrance
          // the reader actually used — MOTIR-6019's shape, its own glyph.
          <p
            data-testid="planning-reopened-from-approvals"
            className="flex items-start gap-2 rounded-(--radius-control) border border-(--el-border) bg-(--el-page-bg) px-(--spacing-control-x) py-(--spacing-control-y) text-xs leading-relaxed text-(--el-text-strong)"
          >
            <Inbox className="mt-px size-3.5 flex-none" aria-hidden />
            <span>
              {state.reopened.mine
                ? tp('surface.reopenedYours', {
                    when: relativeTime(new Date(state.reopened.lastActivityAt)),
                  })
                : tp('surface.reopened', {
                    name: state.reopened.startedBy?.name ?? ts('someone'),
                    when: relativeTime(new Date(state.reopened.lastActivityAt)),
                  })}
            </span>
          </p>
        ) : state.reopened ? (
          <p
            data-testid="planning-reopened-session"
            className="flex items-start gap-2 rounded-(--radius-control) border border-(--el-border) bg-(--el-page-bg) px-(--spacing-control-x) py-(--spacing-control-y) text-xs leading-relaxed text-(--el-text-strong)"
          >
            <History className="mt-px size-3.5 flex-none" aria-hidden />
            <span>
              {state.reopened.mine
                ? ts('reopenedYours', {
                    when: relativeTime(new Date(state.reopened.lastActivityAt)),
                  })
                : ts('reopened', {
                    name: state.reopened.startedBy?.name ?? ts('someone'),
                    when: relativeTime(new Date(state.reopened.lastActivityAt)),
                  })}
            </span>
          </p>
        ) : !state.session && state.earlier ? (
          <EarlierNotice earlier={state.earlier} projectName={projectName} />
        ) : null}

        {/* TAKEN BACK (AMENDMENT 23 §3; MOTIR-7633 sheet 4): the open landed on the
            person's own OPEN session that holds this card. Gone once they send,
            because the session the send returns carries no take-back. */}
        {state.session?.takenBack ? (
          <TakenBackNotice label={state.session.targetKeys[0] ?? null} projectName={projectName} />
        ) : null}
        {/* …and when it took back a CARRY (MOTIR-7932; design state 5), the plan
            the person opened still waits where it was, one link away. */}
        {state.session?.takenBack && state.takenBackWaitingPlanId ? (
          <WaitingPlanStillWaits
            planId={state.takenBackWaitingPlanId}
            label={state.session.targetKeys[0] ?? null}
            projectName={projectName}
          />
        ) : null}

        {/* WHERE THE CONVERSATION WAS (MOTIR-6298; design §23.11 · sheet 10 B): an
            MCP agent planned this in its own harness. The reopened line's idiom,
            led by the `bot` glyph the plan page uses for `writtenByHarness`. */}
        {conversationElsewhere ? (
          <p
            data-testid="planning-mcp-no-turns"
            className="flex items-start gap-2 rounded-(--radius-control) border border-(--el-border) bg-(--el-page-bg) px-(--spacing-control-x) py-(--spacing-control-y) text-xs leading-relaxed text-(--el-text-strong)"
          >
            <Bot className="mt-px size-3.5 flex-none" aria-hidden />
            <span>{ts('mcpNoTurns', { harness: conversationElsewhere.harness })}</span>
          </p>
        ) : null}

        {/* THE SWAP (MOTIR-7650; design panel 4): the overlay is on the NEW session
            after Plan something new, and this one line points back at the one that
            just closed. Its live region tells a screen reader what changed. */}
        {state.restartedFrom && state.session && !ended ? (
          <>
            <RestartedDivider
              fromSessionId={state.restartedFrom}
              anchorKey={state.session.targetKeys[0] ?? null}
            />
            <p className="sr-only" aria-live="polite">
              {tr('swapped')}
            </p>
          </>
        ) : null}

        {/* THE START PROMPT (MOTIR-10624; design MOTIR-10623 panels 2–6) stands IN
            PLACE OF the opener on the card's Plan / Re-plan door: the question is the
            opening line, and after the start it stays as the record of what was asked. */}
        {startPrompt && startPhase !== null ? (
          <PlanStartPrompt
            target={startPrompt.target}
            face={startPrompt.face}
            phase={startPhase}
            typed={draft.trim() !== ''}
            busy={busy || convHold === 'held'}
            onStart={() => {
              if (draft.trim() === '') {
                startFromPrompt(startPrompt);
                return;
              }
              sendTyped(draft);
              setDraft('');
            }}
          />
        ) : (
          /* The opener — the canvas already shows the plan, so "empty" is never a
            blank screen; only the conversation is empty (design panel 6). */
          <Bubble role="assistant">
            <span>
              {guideOrigin
                ? t('guideSeed.lead', {
                    target: launch.itemKey ?? '',
                    guided: guideOrigin.guidedKey,
                  })
                : followUp
                  ? launch.itemKey
                    ? t('lead.followUp', { choice: followUp.choiceKey, item: launch.itemKey })
                    : t('lead.followUpProject', {
                        choice: followUp.choiceKey,
                        project: projectName,
                      })
                  : t(leadKey(launch), {
                      project: projectName,
                      item: launch.itemKey ?? '',
                    })}
            </span>{' '}
            {guideOrigin ? null : (
              <span>
                {followUp ? tc('openerFollowUp', { label: followUp.label }) : tc('opener')}
              </span>
            )}
          </Bubble>
        )}
        {followUp ? <FollowUpCard pick={followUp} /> : null}
        {guideOrigin ? <GuideOriginCard guide={guideOrigin} /> : null}

        {/* REFUSED IN PLACE (AMENDMENT 23 §4; MOTIR-7633 sheet 5): another
            person's session or plan holds the card. Nothing was sent. */}
        {held ? <TargetRefusal held={held} /> : null}

        {/* The starter hints sit WITH the opener (design panel 6's `emptyhint`),
            not docked above the composer — they are a continuation of the
            opening line, and they PREFILL the composer rather than sending. */}
        {showStarters ? (
          <div className="flex flex-wrap gap-1.5 pl-9">
            {STARTERS.map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => setDraft(tc(`starters.${key}`))}
                className="inline-flex items-center gap-1 rounded-(--radius-control) bg-(--el-surface-soft) px-(--spacing-control-x) py-(--spacing-control-y) text-xs font-medium text-(--el-text-secondary) hover:bg-(--el-muted) hover:text-(--el-text) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
              >
                <Sparkles className="size-3" aria-hidden="true" />
                {tc(`starters.${key}`)}
              </button>
            ))}
          </div>
        ) : null}

        {pauseAnchor < 0 ? pauseBlock : null}
        {layout.slots.map((slot) => {
          if (slot.kind !== 'turn') return slotNode(slot);
          const i = slot.index;
          const turn = turns[i]!;
          return (
            <Fragment key={turn.id}>
              {/* On a conversation a decision ended, the marker stays where the decision
                happened and the kept requests' offers follow it (MOTIR-11521). */}
              {i === firstAfterDecisionIndex && state.session ? (
                <SessionEndMarker session={state.session} />
              ) : null}
              {/* What the answering session said while it worked (MOTIR-10235),
                stored against the conversation, above the answer it produced. */}
              {turn.role === 'assistant' ? (
                <ConversationNotes
                  notes={notesOfJob(state.session?.notes, turn.jobId)}
                  live={false}
                />
              ) : null}
              <Turn
                turn={turn}
                targetKeys={
                  turnTargetKeys.length > 0 ? turnTargetKeys : anchorKeysOf(turn, turnAnchors)
                }
                workItemRefs={state.session?.workItemRefs ?? {}}
                debugOutcome={debugOutcomeFor(turn, turns, turnAnchors)}
                disposition={dispositionMarkerFor(turns, i)}
                isPending={question?.id === turn.id}
                questionPick={
                  question?.id === turn.id && onPickQuestionOption
                    ? {
                        pending: busy,
                        onPick: onPickQuestionOption,
                        onOwnWords: () => railRef.current?.querySelector('textarea')?.focus(),
                      }
                    : null
                }
                // Keyed on the ASSISTANT turn that carries it — `correction.turnId`
                // names the USER turn the re-run replays, which is a different turn.
                correction={latest && turn.id === latest.id ? correctable : null}
                restartConfirm={
                  confirmPending && turn.id === lastTurn?.id && onAnswerRestart
                    ? { pending: restartBusy, onAnswer: onAnswerRestart }
                    : null
                }
                afterConfirm={i > 0 && turns[i - 1]?.confirm === 'new_session'}
                midRun={midRunPropsFor(turn, i, turns, state, onSelectProposal)}
                outageRetry={
                  latest && turn.id === latest.id && turn.codeUnreadable === 'declined'
                    ? { onRetry, disabled: busy || userTurns.length === 0 }
                    : null
                }
                planOffer={
                  turn.role === 'assistant' &&
                  (turn.offer?.kind === 'plan' || turn.offer?.kind === 'log_bug') &&
                  turn.id !== heldOfferTurnId
                    ? planOfferPropsFor(turn, i)
                    : null
                }
              />
              {/* A REOPENED unanswered turn's quick reply (MOTIR-11797), above its notes. */}
              {turn.role === 'user' && reopenedAskAckFor(state, turn.jobId) ? (
                <Bubble role="assistant" testId="plan-ask-ack-reopened">
                  {reopenedAskAckFor(state, turn.jobId)}
                </Bubble>
              ) : null}
              {/* An answer that settled with no reply keeps what it said (MOTIR-10235). */}
              {turn.role === 'user' ? (
                <ConversationNotes
                  notes={notesOfUnansweredJob(
                    state.session?.notes,
                    turn.jobId,
                    answeredJobs,
                    state.jobId,
                  )}
                  live={false}
                />
              ) : null}
              {/* GRILL ME BEFORE PLANNING: the grilling over this answer's offer, and
                the offer itself — held while it is open, shown once it ended. */}
              {turn.id === heldOfferTurnId && convHold && turn.offer ? (
                <ConversationGrill
                  session={convGrillSession}
                  hold={convHold}
                  pending={convGrill.pending}
                  error={convGrill.error}
                  endedBySwitch={convGrill.endedBySwitch}
                  writing={convGrill.writing}
                  overRequirement={convGrill.overRequirement}
                  {...(question || grillQuestion ? {} : { anchorId: PENDING_QUESTION_ID })}
                  onAct={(action, opts) => {
                    setGrillOwnWords(false);
                    convGrill.act(action, opts);
                  }}
                  onStop={() => setOffConfirm('stop')}
                  onSomethingElse={() => {
                    setGrillOwnWords(true);
                    railRef.current?.querySelector('textarea')?.focus();
                  }}
                  onRetry={convGrill.retry}
                  {...(onDeclinePlanOffer ? { onDecline: () => onDeclinePlanOffer(turn.id) } : {})}
                  declining={offerAnsweringTurnId === turn.id}
                  offer={
                    <PlanOffer
                      turnId={turn.id}
                      offer={turn.offer}
                      workItemRefs={state.session?.workItemRefs ?? {}}
                      {...planOfferPropsFor(turn, i)}
                      // An offer that carries its requirement holds the answers — the grilling's
                      // end wrote them into it (MOTIR-10255) — and the left pane shows that
                      // document; listing them here says it twice.
                      settled={
                        convGrillSession &&
                        convGrillSession.status === 'ended' &&
                        !turn.offer.requirement
                          ? {
                              settled: convGrillSession.settled,
                              assumptions: convGrillSession.assumptions,
                              empty:
                                convGrillSession.endReason === 'nothing_to_ask'
                                  ? 'clearEnough'
                                  : 'nothingSettled',
                            }
                          : null
                      }
                    />
                  }
                />
              ) : null}
              {/* THE COPIED DIVIDER (AMENDMENT 23 §6; MOTIR-7633 sheet 3), under the
              last turn carried over from the ended session. */}
              {copied > 0 && i === copied - 1 && state.session?.copiedFromSessionId ? (
                <>
                  <CopiedDivider
                    fromSessionId={state.session.copiedFromSessionId}
                    anchorKey={state.session.targetKeys[0] ?? null}
                  />
                  {planMovedHere ? <PlanMovedLine /> : null}
                </>
              ) : null}
              {i === pauseAnchor ? pauseBlock : null}
              {turn.codeUnsearchable && turn.codeUnsearchable.length > 0 ? (
                <CodeUnsearchableBanner repos={turn.codeUnsearchable} where="conversation" />
              ) : null}
              {/* THE STALE ANSWER (design state 10), under the turn it answers. */}
              {staleTurnShown && turn.id === stale?.turnId ? staleNotice : null}
            </Fragment>
          );
        })}
        {stale !== null && !staleTurnShown ? staleNotice : null}

        {/* A MID-RUN QUESTION whose answer is still being written (MOTIR-7998;
            design state 1), below the act rail it does not touch. */}
        {state.midRunAsk ? (
          <PendingAsk
            text={state.midRunAsk.text}
            ack={state.midRunAsk.ack ?? null}
            inThread={
              lastTurn?.role === 'user' &&
              Boolean(lastTurn.runJobId) &&
              lastTurn.body === state.midRunAsk.text
            }
          />
        ) : null}

        {/* STOPPED — a MARKER, not an alert (MOTIR-4068).
            It uses the shipped `system`-marker line verbatim: centred,
            `text-xs`, `--el-text-secondary`. Deliberately NOT the error block
            below it — no `role="alert"`, no `--el-tint-rose`, no failure glyph,
            nothing dimmed or struck through. A stopped run is a DECISION, and
            `design/ai-chat/plan-change-run-live.mock.html` sheet 4 lists the
            affordances it may not borrow, so a reviewer checks a claim rather
            than an impression.

            The review block BELOW stays live: what was proposed before the stop
            is worth exactly what it was worth a second earlier, and Approve /
            Discard are both reachable from here. That is the whole card.
            (Sheet 2's state D, top to bottom: the act record, this marker, the
            surviving proposal — which is why it sits ABOVE the review block
            since MOTIR-4069 moved the record up.) */}
        {state.stopped ? (
          <p
            className="text-center text-xs text-(--el-text-secondary)"
            data-testid="plan-change-stopped"
          >
            {tc('stopped')}
          </p>
        ) : null}

        {/* The proposal, said in words — the rail mirrors the canvas bar's counts
            so the numbers are readable without hunting the board.
            ⚠️ PENDING ONLY, and `!state.decided` is what says so (MOTIR-3206) —
            the SAME predicate `PlanningWorkspaceHost` gives the canvas bar it
            mirrors, so the two gates cannot disagree about whether one is owed.
            Before MOTIR-3162 a null `review` carried that meaning; once the
            review survived its decision, this block kept a LIVE Approve /
            Discard pair (and "nothing is saved yet") on a plan that was already
            approved or declined. */}
        {reviewShown ? (
          <>
            {/* The CURRENT version's briefing, in its shipped place when nothing
                follows it; under its own run (in the transcript above) once a
                follow-up has started a revision (MOTIR-11487). */}
            {layout.currentTrailing ? currentBriefing : null}
            {/* A FAILED revision (design panel 4): its failure line under its run,
                then the old version's panel, decidable again. */}
            {failureAbovePanel && failure ? (
              <WaitingPlanFailureLine
                failure={failure}
                again={failedAgain}
                planAgain={!state.session?.waitingPlan}
              />
            ) : null}
            {/* NO DECIDE PANEL WHILE A REVISION WRITES (design § "The panel rule"):
                not the held branch, not a disabled one. The hand-off says it. */}
            {!panelShown ? null : gated ? (
              <GatedReviewBlock
                view={gateView}
                busy={busy}
                declining={declining}
                staleRefused={staleRefused}
                approveProgress={approveProgress}
                decidedFirst={state.errorCode === 'decided'}
                onApprove={onApprove}
                onRequestDecline={onRequestDecline}
                onCancelDecline={onCancelDecline}
                onConfirmDecline={onConfirmDecline}
                deciding={state.phase === 'deciding'}
                decidedFirstLines={{ title: tRefusal('unattributed'), next: tRefusal('next') }}
              />
            ) : (
              <div
                data-testid="plan-change-review"
                className="flex flex-col gap-2 rounded-(--radius-card) border border-(--el-accent) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8)"
              >
                <span className="text-xs font-semibold text-(--el-text-strong)">
                  {tc('nothingSavedYet')}
                </span>
                {/* The gate itself lives on the canvas bar; this MIRRORS it so the
                  decision is reachable from wherever the reader is looking. While the
                  approve runs the verbs step aside for its progress (MOTIR-5249). */}
                {approveProgress ? <PlanApproveProgress {...approveProgress} place="rail" /> : null}
                {approveProgress?.state === 'running' ? null : (
                  <div className="flex items-center justify-end gap-2">
                    <Button variant="ghost" size="sm" onClick={onDiscard} disabled={busy}>
                      {tc('discard')}
                    </Button>
                    {/* A STOPPED plan offers no Approve (Bug MOTIR-11701): its walk is owed
                        cards, and the failure line above offers the Resume that writes them. */}
                    {state.review?.status === 'stopped' ? null : (
                      <Button
                        variant="primary"
                        size="sm"
                        leftIcon={<Check className="size-4" aria-hidden="true" />}
                        onClick={onApprove}
                        disabled={busy}
                      >
                        {tc('approve')}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        ) : null}

        {/* After an approve the thread CONTINUES — a plan change is rarely one
            change (design panel 6, "after approve").
            ⚠️ KEYED ON THE DECISION, not on the ABSENCE of a review (MOTIR-3206).
            This read `state.approved && !state.review`, which was the same fact
            while approve NULLED the review; MOTIR-3162 made the review survive
            its decision, so the second conjunct became permanently false and
            this line stopped rendering at all — the user approved and the rail
            said nothing about what landed. `decided` is what the surviving
            review no longer says, and it is also what a NEW run resets
            (`usePlanChangeConversation`'s start reducer clears `decided`, not
            `approved`), so this still clears when the next proposal opens. */}
        {state.decided === 'accepted' && state.approved ? (
          <Bubble role="assistant">
            {tc('approved', {
              created: state.approved.created.length,
              updated: state.approved.updated.length,
              removed: state.approved.removed.length,
            })}
          </Bubble>
        ) : null}

        {/* DECLINED HERE (MOTIR-6037; Panel 6) — a MARKER in the shipped `system` line,
            not a planner turn and not an alert: a person ended the question. */}
        {declinedHere ? (
          <p
            className="text-center text-xs text-(--el-text-secondary)"
            data-testid="plan-declined-marker"
          >
            {tp('surface.declined')}
          </p>
        ) : null}

        {/* QUEUED — what the user typed while the run was working (MOTIR-4274).
            Rendered from `state.queued` rather than from the thread because a
            mid-run turn lives in the MAILBOX, a different table from
            `plan_change_turn`; it is not in `session.turns` and cannot be.

            ⚠️ THE BUBBLE IS NOT RE-TINTED, deliberately. The obvious move is a
            warm tint on the pending turn and it is wrong here:
            `--el-warning-surface` already carries the planner's ASKING state on
            this exact surface, and two warm pending-ish states one scroll apart
            are less legible than one (`design/ai-chat/plan-change-run-live.mock.html`
            sheet 2). The pending fact is carried by a WORD, a GLYPH and a MARKER
            instead — and the queued/read distinction by all three changing. */}
        {state.queued
          .filter((turn) => !threadOwned.has(turn.id))
          .map((turn) => (
            <div key={turn.id} className="flex flex-col gap-1">
              <Bubble role="user" label={<QueuedLabel read={turn.read} />}>
                {turn.text}
              </Bubble>
              <p
                className="text-center text-xs text-(--el-text-secondary)"
                data-testid={turn.read ? 'plan-change-queued-read' : 'plan-change-queued'}
              >
                {turn.read ? tc('queuedReadMarker') : tc('queuedMarker')}
              </p>
            </div>
          ))}

        {/* An ASKED plan's STALE and DECIDED-FIRST refusals are said in the review block
            itself, in the design's words (MOTIR-6037; Panels 5–6), not as a failure. */}
        {/* THE ATTEMPT FAILED AND CLOSED THE SESSION (AMENDMENT 23 §2; MOTIR-7633
            sheet 1): the failure line, with NO Try again — a retry would append to
            a session that accepts no turn — then the end marker. */}
        {ended && state.session?.endReason === 'failed' ? (
          <p
            role="alert"
            data-testid="planning-failed-closed"
            className="rounded-(--radius-card) bg-(--el-tint-rose) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8) text-sm text-(--el-text-strong)"
          >
            {tc('error.failedClosed')}
          </p>
        ) : null}
        {ended && state.session && firstAfterDecisionIndex < 0 ? (
          <SessionEndMarker session={state.session} />
        ) : null}
        {/* The plan this ended session made was CARRIED to a newer one (design
            state 4, right) — read from the server's row, so a reload says it too. */}
        {ended && state.session?.planMovedToSessionId ? (
          <PlanMovedAwayLine
            toSessionId={state.session.planMovedToSessionId}
            anchorKey={state.session.targetKeys[0] ?? null}
          />
        ) : null}
        {/* THE CARRY IN FLIGHT (design state 3): the turn under the end marker, and
            the one act it is waiting on. */}
        {state.carrying ? (
          <>
            <Bubble role="user">{state.carrying.text}</Bubble>
            <ol
              aria-live="polite"
              data-testid="planning-carry-moving"
              className="flex flex-col gap-1.5 rounded-(--radius-card) bg-(--el-surface-soft) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8)"
            >
              <li className="flex items-start gap-2 text-xs text-(--el-text)">
                <Spinner size="sm" aria-hidden="true" />
                <span className="min-w-0 flex-1">{ts('carry.moving')}</span>
              </li>
            </ol>
          </>
        ) : null}
        {/* DECIDED WHILE TYPING (design state 6): refused in place, the words kept. */}
        {ended && state.carryDecided ? <CarryDecidedNotice text={state.carryDecided.text} /> : null}

        {/* THE FAILURE LINE (Story MOTIR-7905 · MOTIR-7918; panels 3–5): where the walk stopped,
            why, and Resume. The plan so far stays on the canvas. */}
        {awaitsResume && failure ? (
          <FailedWaitingNotice
            failure={failure}
            failedAgain={failedAgain}
            resuming={state.resuming === true}
            resumeError={state.resumeError ?? null}
            canResume={canResume && Boolean(onResume)}
            starterName={state.reopened?.startedBy?.name ?? null}
            onResume={() => onResume?.()}
            {...(onDiscarded && state.session
              ? {
                  discard: {
                    sessionId: state.session.id,
                    origin:
                      state.session.origin === 'mcp' ? ('mcp' as const) : ('conversation' as const),
                    summary: {
                      itemCount: (state.liveReview ?? state.review)?.items.length ?? 0,
                      hasKeptPlan: Boolean(state.session.waitingPlan),
                      keptPlanTitle: state.session.waitingPlan?.title ?? null,
                      holdsWork: failure.holdsWork === true,
                    },
                    onDone: onDiscarded,
                  },
                }
              : {})}
          />
        ) : null}
        {/* …beside a plan that WAITS (design panel 6): the walk is Resume's, the plan stays reachable. */}
        {awaitsResume && state.session?.waitingPlan ? (
          <AlsoWaitingPlan session={state.session} />
        ) : null}
        {/* A failure beside a waiting plan (situation 2; MOTIR-7941): ONE current failure line, an
            open composer, no Resume — the next turn continues the session. With NO plan waiting
            it is an attempt motir-ai cannot resume (MOTIR-9121): the same line says the next
            message plans again. */}
        {failure && !awaitsResume && !failureAbovePanel ? (
          <WaitingPlanFailureLine
            failure={failure}
            again={failedAgain}
            planAgain={!state.session?.waitingPlan}
          />
        ) : null}

        {state.errorCode === GUIDE_OFFER_CLOSED && !ended ? (
          // The offer closed under the send (declined, replaced, or a scope it does not
          // fit): said in place, nothing retried, and no Try again to press (MOTIR-8693).
          <p
            role="alert"
            className="rounded-(--radius-card) bg-(--el-tint-rose) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8) text-sm text-(--el-text-strong)"
          >
            {t('guideSeed.offerClosed')}
          </p>
        ) : null}

        {state.errorCode &&
        state.errorCode !== GUIDE_OFFER_CLOSED &&
        !ended &&
        (failure === null || isTurnRefusal(state.errorCode)) &&
        state.errorCode !== 'timedOut' &&
        !(gated && (state.errorCode === 'stale' || state.errorCode === 'decided')) ? (
          <div className="flex flex-col items-start gap-2">
            <p
              role="alert"
              className="rounded-(--radius-card) bg-(--el-tint-rose) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8) text-sm text-(--el-text-strong)"
            >
              {isPlanDecisionRefusal(state.errorCode) ? (
                <PlanDecisionRefusalText
                  code={state.errorCode}
                  refusal={state.decisionRefusal ?? null}
                />
              ) : (
                tc(errorKey(state.errorCode))
              )}
            </p>
            {/* A refusal the server explained is not retried: pressing again sends the
                same plan, and the sentence above says what must change first. */}
            {isTurnRefusal(state.errorCode) || isPlanDecisionRefusal(state.errorCode) ? null : (
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<RefreshCw className="size-4" aria-hidden="true" />}
                onClick={onRetry}
                disabled={busy || userTurns.length === 0}
              >
                {tc('retry')}
              </Button>
            )}
          </div>
        ) : null}

        {/* Out of credits is NOT an error: nothing failed, the capability is
            cloud-gated. The shipped paywall carries the owner/member face. */}
        {state.outOfCredits ? <AiPaywall triggeredOutOfCredits /> : null}
      </div>

      {/* The composer carries the `@` TARGET picker + the tray (MOTIR-1491) — the
          message field and the target set are one control, because the targets
          scope the turn the field sends. */}
      {/* THE RUN HAS ENDED, so a change was not forwarded (MOTIR-7998; design
          state 11): the reason sits in the footer, directly above the composer. */}
      {refusal ? <ForwardRefusal refusal={refusal} restored={refusalRestored} /> : null}
      {carries ? (
        <div className="border-t border-(--el-border)" data-testid="planning-carry">
          <WaitingPlanComposerGloss />
          <PlanChangeComposer
            bare
            draft={draft}
            onDraftChange={setDraft}
            targets={targets}
            onAddTarget={onAddTarget}
            onRemoveTarget={onRemoveTarget}
            onSubmit={(text) => {
              setLastSent(text);
              onCarrySend?.(text);
            }}
            placeholder={composerPlaceholder}
            disabled={Boolean(state.carrying) || state.phase === 'deciding' || heldBlocks}
          />
        </div>
      ) : ended && state.session ? (
        <EndedComposerSlot
          {...(state.carryDecided ? { carryDecided: true } : {})}
          session={state.session}
          readOnly={state.readOnly}
          label={state.session.targetKeys[0] ?? null}
          projectName={projectName}
          {...(onStartNewSession ? { onStartNew: onStartNewSession } : {})}
          pending={busy}
        />
      ) : awaitsResume && !canResume ? null : state.readOnly ? (
        // A member without `ai:plan` reads a reopened conversation and cannot
        // continue it — the composer is REPLACED by the reason (design §19.8,
        // panel 6), in the composer's own slot.
        <div className="border-t border-(--el-border) px-3 py-3" data-testid="planning-read-only">
          {/* …and a run Motir is writing on it is still SAID (bug MOTIR-10428):
              the same running bar, with no Stop — this reader may not end it. */}
          {reopenedPlanJobId(state) !== undefined ? (
            <PlanChangeRunningBar running={{ line: tc('progress.watching'), stopping: false }} />
          ) : null}
          <p className="flex items-start gap-2 text-xs leading-relaxed text-(--el-text-secondary)">
            <Lock className="mt-px size-3.5 flex-none" aria-hidden />
            <span>{ts('readOnly')}</span>
          </p>
        </div>
      ) : (
        <PlanChangeComposer
          draft={draft}
          onDraftChange={setDraft}
          targets={targets}
          onAddTarget={onAddTarget}
          onRemoveTarget={onRemoveTarget}
          onSubmit={(text) => {
            // A typed message while a grilling question waits IS an own-words
            // answer to it (design G3) — one act to the session, not a turn.
            if (grillQuestion) {
              setGrillOwnWords(false);
              grill.act('own_words', { text });
              return;
            }
            // BEFORE PLANNING, the same — and while the grilling holds an offer with
            // no question pending (loading, a failed turn, out of credits), a typed
            // message reaches nobody: a "yes" must never start the held plan.
            if (convQuestion) {
              setGrillOwnWords(false);
              convGrill.act('own_words', { text });
              return;
            }
            if (convHold === 'held') return;
            if (initialDraft && userTurns.length === 0) setSeededSend(text);
            sendTyped(text);
          }}
          placeholder={composerPlaceholder}
          // A held message stays in the field (the send above reached nobody).
          clearOnSubmit={!(convHold === 'held' && !convQuestion)}
          // The start prompt focuses the composer, not the button (design
          // § Accessibility): typing conditions is what a keyboard user can do at
          // once, and Start is one Shift+Tab away.
          autoFocus={askingForReason || initialDraftCaret !== undefined || liveStart !== null}
          {...(initialDraftCaret !== undefined ? { caretAt: initialDraftCaret } : {})}
          // ⚠️ NO LONGER `busy` (MOTIR-4274). The composer stays LIVE while a run
          // works — that is the whole point of the mailbox, and it is a BEHAVIOUR
          // change rather than a styling one: `busy` put a real `disabled`
          // attribute on the `@` trigger, the input AND Send, so a user could not
          // type at all. What a mid-run send DOES is the hook's branch; what it
          // may do is here.
          //
          // `deciding` still locks it, and correctly: an approve or a discard is a
          // write against the plan, and a turn sent mid-decision would race it.
          // `loading` too — there is no thread to append to yet.
          disabled={
            state.phase === 'loading' ||
            state.phase === 'deciding' ||
            heldBlocks ||
            // A session waiting to resume takes no ordinary turn — the server refuses the
            // submit (MOTIR-7916), and Resume is the only thing that restarts the walk.
            awaitsResume ||
            Boolean(state.stalePlan?.pressing) ||
            // A start in flight holds the field until the turn is accepted, so a
            // press plus a Send cannot start twice (design panel 5).
            startPhase === 'starting'
          }
          // The pending question travels to the composer, not to a header pill:
          // measured at the rail's real 22rem the header row is already full, and
          // the bar belongs beside the control whose behaviour actually changed.
          awaitingQuestion={question?.question ?? null}
          beforeField={
            grillVisible ? (
              <GrillMeControl
                on={grillOptIn.on}
                onChange={changeGrillSwitch}
                hint={grill.session?.status !== 'open' && !grill.pending && convHold !== 'held'}
                beforePlanning={beforeAnyRun}
              />
            ) : null
          }
          // THE RUNNING BAR — present exactly while a run is in flight, and gone
          // the moment it is not. `onStop` is what makes it offerable: a caller
          // that does not supply one gets the shipped composer unchanged.
          running={
            state.phase === 'streaming' && onStop
              ? {
                  // The live act's OWN line, so the bar and the rail's newest row
                  // say the same thing — a note repeats the planner's words, a
                  // lookup names its family (MOTIR-4069).
                  // With per-call lines (MOTIR-7975) that is the open step's newest
                  // call, and with parallel author sessions `{line} · {title}`.
                  // An ADOPTED run has no act yet until its stream replays one
                  // (MOTIR-10428): nothing was sent from this screen, so the bar
                  // says the plan is being written rather than "Sending…".
                  line: runningBarLine(acts, tc, locale, typeLabel) ?? tc('progress.watching'),
                  stopping: state.stopping,
                  onStop,
                  ...(paused && runPause ? { paused: { kind: runPause.kind } } : {}),
                }
              : null
          }
          onSeeQuestion={() => {
            // The pending question is the ONE element carrying this id (only one
            // question can be pending), so a lookup is exact — and focusing it,
            // not merely scrolling, is what makes "See it" work for a keyboard or
            // screen-reader user rather than only for a sighted mouse.
            const el = document.getElementById(PENDING_QUESTION_ID);
            el?.scrollIntoView({ block: 'center' });
            el?.focus();
          }}
        />
      )}
      <GrillOffConfirmDialog
        open={offConfirm !== null}
        settledCount={grillSettledCount}
        onKeep={() => setOffConfirm(null)}
        onConfirm={confirmGrillOff}
      />
    </aside>
  );
}

/** The two refusals of a TURN on a session that waits — said in place, never retried. */
function isTurnRefusal(code: string): boolean {
  return code === 'PLAN_REVISION_IN_FLIGHT' || code === 'SESSION_AWAITING_RESUME';
}

/** The mid-run inputs for the turn at `index` (MOTIR-7998): its matching mailbox
 *  entry, the late revision, and the answer-side flags. */
function midRunPropsFor(
  turn: PlanChangeTurnDto,
  index: number,
  turns: readonly PlanChangeTurnDto[],
  state: PlanChangeConversationState,
  onSelectProposal: ((planItemId: string) => void) | undefined,
): MidRunTurnProps {
  const entryId = turn.forwarded?.mailboxEntryId;
  const origin = turn.role === 'assistant' ? originatingUserTurn(turns, turn) : null;
  return {
    queuedEntry: entryId ? (state.queued.find((q) => q.id === entryId) ?? null) : null,
    lateRevision: state.lateRevision ?? null,
    revisedLate:
      turn.revisedLate ??
      (entryId && state.lateRevision?.entryIds?.includes(entryId)
        ? { revisionJobId: state.lateRevision.revisionJobId }
        : null),
    answeredAside: Boolean(origin?.runJobId) && !origin?.forwarded && !origin?.revisedLate,
    offerStale: Boolean(turn.forwardOffer) && forwardOfferStale(turns, index),
    onSelectProposal,
  };
}

/** `FAILED` / `EMPTY` / `immutable` / `SESSION_UNAVAILABLE` / any typed code →
 *  the copy that explains it. Anything unrecognized falls back to the generic,
 *  recoverable failure line — never a raw code on screen. */
function errorKey(code: string): string {
  switch (code) {
    case 'EMPTY':
      return 'error.empty';
    case 'immutable':
      return 'error.immutable';
    // Someone (or another tab) already approved or declined this plan — there is
    // nothing left to confirm, and nothing was written twice.
    case 'decided':
      return 'error.decided';
    case 'discard':
      return 'error.discard';
    // The decide door's refusals of a plan (MOTIR-6038): a revision holds it, the
    // reader's version moved, or nobody has been asked about it yet.
    case 'held':
      return 'error.held';
    case 'stale':
      return 'error.stale';
    case 'notDecidable':
      return 'error.notDecidable';
    case 'walkIncomplete':
      return 'error.walkIncomplete';
    case 'SESSION_UNAVAILABLE':
      return 'error.session';
    // A turn on a session that waits (MOTIR-7941): a revision already runs, or the session holds
    // a failed walk that only Resume continues. Said in place; the draft is kept.
    case 'PLAN_REVISION_IN_FLIGHT':
      return 'error.revisionInFlight';
    case 'SESSION_AWAITING_RESUME':
      return 'error.awaitingResume';
    // The ask job ran and produced nothing at all. NOT the honest "I could not
    // find that" — that is prose the handler returns, and it lands as an ordinary
    // answer bubble with no citations. This is the empty case, and core writes
    // nothing for it rather than inventing a body for the assistant.
    case 'ASK_SILENT':
      return 'error.askSilent';
    // Motir AI never answered within the submit's budget (MOTIR-9255): the turn is
    // kept, and Try again re-sends it under its key, so nothing is charged twice.
    case MOTIR_AI_UNAVAILABLE:
      return 'error.unavailable';
    default:
      return 'error.body';
  }
}

/**
 * The `user` turn an ASSISTANT turn came out of — the turn a correction re-runs.
 *
 * They are joined by `jobId`, which both carry for the same run: the ask service
 * binds the user turn to its job at submit, and files the answer against the
 * same id at settle. Position in the thread is deliberately NOT used: a
 * correction appends a SECOND assistant turn beside the superseded one, so
 * "the turn just above" stops being the answer to anything the moment the
 * affordance is used once.
 */
function originatingUserTurn(
  turns: readonly PlanChangeTurnDto[],
  assistant: PlanChangeTurnDto,
): PlanChangeTurnDto | null {
  if (!assistant.jobId) return null;
  return turns.find((t) => t.role === 'user' && t.jobId === assistant.jobId) ?? null;
}

/** A stable empty key list, so a turn with no targets re-renders nothing. */
const EMPTY_KEYS: readonly string[] = [];

/**
 * The work item a turn was anchored on (MOTIR-7050), or null. The PERSISTED
 * anchor first (MOTIR-7064) — it is what a reloaded thread has — and the
 * hook's send-time seed only for a turn the server has not echoed one on.
 */
function anchorOf(
  turn: PlanChangeTurnDto,
  anchors: Readonly<Record<string, string>>,
): string | null {
  return turn.anchorKey ?? anchors[turn.id] ?? null;
}

/** A project-thread turn's target row: its anchor, or nothing. */
function anchorKeysOf(
  turn: PlanChangeTurnDto,
  anchors: Readonly<Record<string, string>>,
): readonly string[] {
  const key = anchorOf(turn, anchors);
  return key ? [key] : EMPTY_KEYS;
}

/**
 * What a confirmed log-a-bug offer landed, for the answer turn that carries it
 * (MOTIR-7050 · MOTIR-9323) — or null for every other turn.
 *
 * The landing is read off the answer turn itself (`debugLanding`, recorded with
 * the confirm — MOTIR-7064), so a reloaded thread draws the same line. The
 * anchor is read off the USER turn the answer came out of (joined by the job id,
 * `originatingUserTurn`), because the
 * enriched-anchor copy names that triage bug as the card left as it is.
 */
function debugOutcomeFor(
  turn: PlanChangeTurnDto,
  turns: readonly PlanChangeTurnDto[],
  anchors: Readonly<Record<string, string>>,
): DebugOutcome | null {
  if (turn.role !== 'assistant' || !turn.jobId) return null;
  const landing = turn.debugLanding;
  if (!landing) return null;
  const origin = originatingUserTurn(turns, turn);
  return { landing, anchorKey: origin ? anchorOf(origin, anchors) : null };
}

/** The LAST assistant turn on the thread, or null. Only that one carries the
 *  correction marker — a superseded answer keeps its bubble but loses its
 *  affordance, so a thread never offers two ways to re-run one user turn. */
function latestAssistantTurn(turns: readonly PlanChangeTurnDto[]): PlanChangeTurnDto | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (turn && turn.role === 'assistant') return turn;
  }
  return null;
}

interface TurnProps {
  turn: PlanChangeTurnDto;
  /** The thread's anchor set — rendered on a user turn so the reader SEES what
   *  the planner was pointed at (design panel 3). Empty on the project thread. */
  targetKeys: readonly string[];
  /** Resolved `motir:` reference summaries for the whole thread — an assistant
   *  turn's findings report renders its references as the shipped chip. */
  workItemRefs: WorkItemRefMap;
  /** The DEBUG turn's landing, on the assistant turn carrying its diagnosis
   *  (MOTIR-7050) — its OUTCOME LINE. Null on every other turn. */
  debugOutcome: DebugOutcome | null;
  /** How the question preceding this turn was disposed of, when this turn is what
   *  disposed of it (design states C and E). Null on every other turn. */
  disposition: QuestionDisposition | null;
  /** This turn IS the question the thread is currently waiting on. */
  isPending: boolean;
  /**
   * The pending question's OPTIONS as replies (MOTIR-11700) — one button per option and
   * the own-words button, under the question. Null on every other turn, and on a host
   * that takes no pick (the options are then drawn in the bubble only).
   */
  questionPick?: {
    pending: boolean;
    onPick: (option: { id: string; label: string }) => void;
    onOwnWords: () => void;
  } | null;
  /**
   * The CORRECTION this assistant turn offers — null on every other turn, and
   * null on an assistant turn that is not the latest one.
   *
   * `direction` is what the flip would produce, and it decides the label alone:
   * the server derives the real direction from the turn's own recorded intent,
   * so a stale label can mislabel a button but can never run the wrong thing.
   */
  correction: {
    turnId: string;
    direction: 'plan_change' | 'ask';
    /** The re-run is in flight — the marker stays, disabled, rather than
     *  vanishing and taking the affordance with it mid-wait. */
    pending: boolean;
    /** This turn IS the result of a correction — the passive line above it says
     *  why a second assistant turn exists. */
    corrected: boolean;
    onCorrect: (turnId: string) => void;
  } | null;
  /** The Plan something new confirm's two answers (MOTIR-7650), on the confirm
   *  turn while it is still answerable. Null on every other turn. */
  restartConfirm: {
    pending: boolean;
    onAnswer: (answer: 'confirm' | 'keep') => void;
  } | null;
  /** This system turn sits right after a confirm — it is the Keep planning
   *  marker (A3.3), which the decision identifies by position. */
  afterConfirm: boolean;
  /** The MID-RUN conversation's per-turn inputs (MOTIR-7998). */
  midRun: MidRunTurnProps;
  /** Try again under a declined outage turn (MOTIR-8141) — null on every turn but the
   *  latest assistant one. */
  outageRetry: { onRetry: () => void; disabled: boolean } | null;
  /** The PLAN OFFER's row inputs (MOTIR-9294) — null on every turn but an assistant
   *  turn carrying a stored offer. */
  planOffer: Omit<PlanOfferProps, 'turnId' | 'offer' | 'workItemRefs'> | null;
}

/** What a turn needs to draw the mid-run conversation: the mailbox entry its
 *  forward went down as, the late revision, and the answer-side flags. */
interface MidRunTurnProps {
  /** The `state.queued` entry matching this turn's `forwarded.mailboxEntryId`. */
  queuedEntry: QueuedTurn | null;
  lateRevision: { planId: string } | null;
  /** The turn's late revision: its own persisted mark, or — for a change the
   *  end-of-run claim revised — the revision that carried its mailbox entry. */
  revisedLate: PlanChangeTurnDto['revisedLate'];
  /** This answer was given on the side — it owes the passive line. */
  answeredAside: boolean;
  /** This answer's forward offer has gone stale. */
  offerStale: boolean;
  onSelectProposal: ((planItemId: string) => void) | undefined;
}

/** The one pending question's DOM id — the composer's "See it" jump target.
 *  A constant is exact because at most one question is ever pending. */
const PENDING_QUESTION_ID = 'plan-change-pending-question';

/**
 * One persisted turn, by ROLE — a TOTAL `Record` over the role union, not a chain
 * of branches with a fall-through (MOTIR-2226).
 *
 * The totality is the point, and it is a bug fix rather than a style preference.
 * Before this card the component branched `system` → marker and fell through to a
 * numbered USER bubble for everything else, so the very first `assistant` turn to
 * exist would have rendered as if the person had typed it — the wrong speaker, in
 * a thread whose entire purpose is who said what. A `Record` keyed on the union
 * makes the next role a COMPILE error instead of a silent mis-attribution, so
 * this cannot ship twice.
 */
const TURN_RENDERERS: Record<PlanChangeTurnRoleDto, (props: TurnProps) => React.ReactNode> = {
  // The submission MARKER — its body is the accumulated intent that went out,
  // which is provenance, not conversation, so it renders as a quiet divider.
  system: function SystemTurn({ afterConfirm }: TurnProps) {
    const tc = useTranslations('planningWorkspace.conversation');
    const tr = useTranslations('planningWorkspace.restart');
    return (
      <p
        className="text-center text-xs text-(--el-text-secondary)"
        data-testid={afterConfirm ? 'planning-restart-kept' : 'plan-change-marker'}
      >
        {afterConfirm ? tr('kept') : tc('submitted')}
      </p>
    );
  },

  // The PLANNER speaking. A findings report is an ORDINARY assistant bubble —
  // same fill, ink, avatar and width as the opener and the proposal summary,
  // because the design's whole finding is that no new treatment is needed to read
  // as the planner. A QUESTION is that same bubble with two token values swapped
  // and the existing label slot filled: the distinction never rests on wording,
  // and never on colour alone (a word, a glyph, and the composer's own change).
  assistant: function AssistantTurn({
    turn,
    workItemRefs,
    isPending,
    questionPick,
    correction,
    debugOutcome,
    restartConfirm,
    midRun,
    outageRetry,
    planOffer,
  }: TurnProps) {
    const tc = useTranslations('planningWorkspace.conversation');
    const tr = useTranslations('planningWorkspace.restart');
    const asking = turn.question !== null;
    // A question's options (MOTIR-11700): drawn in the bubble, and — while it is the
    // question the thread waits on — as replies under it.
    const options = asking && turn.questionOptions ? pickerOptionsOf(turn.questionOptions) : null;
    // THE PLAN SOMETHING NEW CONFIRM (MOTIR-7650; A3.2): a planner bubble with the
    // fixed question, read from the CATALOGUE so it speaks the viewer's locale —
    // never the stored body. Not a question: no asking tint, no label.
    if (turn.confirm === 'new_session') {
      return (
        <div data-testid="planning-restart-confirm-turn">
          <Bubble role="assistant">
            <span>{tr('confirm.body')}</span>
            {restartConfirm ? (
              <span role="group" aria-label={tr('control')} className="mt-2 flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => restartConfirm.onAnswer('confirm')}
                  disabled={restartConfirm.pending}
                  data-testid="planning-restart-confirm"
                >
                  {tr('confirm.yes')}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => restartConfirm.onAnswer('keep')}
                  disabled={restartConfirm.pending}
                  data-testid="planning-restart-keep"
                >
                  {tr('confirm.keep')}
                </Button>
              </span>
            ) : null}
          </Bubble>
        </div>
      );
    }
    // THE OUTAGE, DECLINED (MOTIR-8141): a plan-writing turn that wrote nothing because
    // the code could not be read. The notice alone, never the failure treatment.
    if (turn.codeUnreadable === 'declined') {
      return <CodeUnreadableDeclinedTurn retry={outageRetry} />;
    }
    return (
      <>
        {/* Why a SECOND assistant turn exists, in the passive marker voice. It
            sits above the new turn rather than replacing the superseded one:
            a correction is a second answer, not an erasure. */}
        {correction?.corrected ? (
          <p
            className="text-center text-xs text-(--el-text-secondary)"
            data-testid="plan-change-corrected"
          >
            {tc(correction.direction === 'ask' ? 'correctedToPlan' : 'correctedToAsk')}
          </p>
        ) : null}
        <Bubble
          role="assistant"
          tone={asking ? 'asking' : 'default'}
          testId={asking ? 'plan-change-question' : 'plan-change-report'}
          // Only the PENDING question is the "See it" target, and it is
          // programmatically focusable so the jump lands for a keyboard user too.
          anchorId={isPending ? PENDING_QUESTION_ID : undefined}
          label={
            asking ? (
              <>
                <MessageCircleQuestionMark className="size-3" aria-hidden="true" />
                {tc('asking')}
              </>
            ) : undefined
          }
        >
          {/* An answer given WITHOUT the code carries the notice first (MOTIR-8141). */}
          {turn.codeUnreadable === 'answered' ? <CodeUnreadableAskNotice /> : null}
          {/* The shipped render path, so a report's `[KEY](motir:<id>)` references
              become the same live `WorkItemRefChip` they are everywhere else —
              never a second inline treatment invented for this surface. THIS IS
              ALSO HOW AN ANSWER CITES: a citation is that chip, in the sentence
              that rests on it, and there is no trailing source list. */}
          {turn.offer?.afterDecision ? (
            // A kept too-far request offered after the decision (MOTIR-11521): no model
            // wrote this turn, so its words are the catalogue's lead line and cue.
            <AfterDecisionLead
              position={turn.offer.afterDecision.position}
              total={turn.offer.afterDecision.total}
              live={(turn.offer.state ?? 'undecided') === 'undecided'}
            />
          ) : (
            <MarkdownView
              value={turn.body}
              workItemRefs={workItemRefs}
              renderProposalRef={(planItemId, label) => (
                <ProposalRef
                  planItemId={planItemId}
                  label={label}
                  {...(midRun.onSelectProposal ? { onSelect: midRun.onSelectProposal } : {})}
                />
              )}
            />
          )}
          {/* The size of the evidence base — a NUMBER, not a second chip list.
              An answer may rest on items its prose never names, and `citations`
              is the grounding contract; saying how many keeps that checkable
              without re-rendering what the body already showed. */}
          {/* A DEBUG result's foot is its OUTCOME LINE instead (MOTIR-7050): the
              one card the turn wrote, built from the settle's result rather than
              the model's words — so it names the card even when the prose does
              not. Its citation IS that card, so a count beside it says nothing. */}
          {debugOutcome ? (
            <DebugOutcomeLine outcome={debugOutcome} workItemRefs={workItemRefs} />
          ) : turn.citations.length > 0 ? (
            <p
              className="mt-1.5 border-t border-(--el-border-soft) pt-1.5 text-xs text-(--el-text-secondary)"
              data-testid="plan-change-citation-count"
            >
              {tc('answeredFrom', { count: turn.citations.length })}
            </p>
          ) : null}
          {turn.forwardOffer ? <ForwardOffer turn={turn} stale={midRun.offerStale} /> : null}
          {options ? (
            <QuestionOptionList options={options} testId="plan-change-question-options" />
          ) : null}
        </Bubble>
        {options && questionPick ? (
          <QuestionOptionReplies
            testId="plan-change-question-replies"
            options={options}
            disabled={questionPick.pending}
            onPick={(option) => questionPick.onPick({ id: option.id, label: option.label })}
            optionTestId={(id) => `plan-change-question-option-${id}`}
            groupLabel={tc('questionOptions.group')}
            ownWordsLabel={tc('questionOptions.ownWords')}
            ownWordsTestId="plan-change-question-own-words"
            onOwnWords={questionPick.onOwnWords}
          />
        ) : null}
        {/* THE PLAN OFFER (MOTIR-9294; design `plan-offer.mock.html`): under the answer
            bubble, aligned with its left edge, a sibling of the mid-run panels. A
            cannot-start or being-planned line carries its own avatar spacer. */}
        {planOffer && turn.offer ? (
          turn.offer.state === 'undecided' &&
          turn.offer.cannotStart &&
          !turn.offer.afterDecision ? (
            <PlanOffer
              turnId={turn.id}
              offer={turn.offer}
              workItemRefs={workItemRefs}
              {...planOffer}
            />
          ) : (
            <div className="pl-9">
              <PlanOffer
                turnId={turn.id}
                offer={turn.offer}
                workItemRefs={workItemRefs}
                {...planOffer}
              />
            </div>
          )
        ) : null}
        {midRun.answeredAside ? <AnsweredAside /> : null}
        {/* The CORRECTION (ADR §3, as amended by AMENDMENT 3) — an interactive
            line in the shipped marker vocabulary, distinguished from the passive
            markers by ink AND underline rather than by colour alone.

            ⚠️ ONLY TOWARDS AN ANSWER. Under an answer there is NO "Propose
            changes instead": whether a turn becomes a planning run is the
            planner's call alone, never a button (MOTIR-7924). A person who wants
            changes says so in the composer, and the planner decides.

            As wide as its label, not as the transcript: the log is a flex
            column, and a stretched button caught clicks anywhere on its row. */}
        {correction && correction.direction === 'ask' ? (
          <button
            type="button"
            onClick={() => correction.onCorrect(correction.turnId)}
            disabled={correction.pending}
            data-testid="plan-change-correct"
            data-direction={correction.direction}
            className="w-fit self-center rounded-(--radius-control) text-center text-xs font-semibold text-(--el-link) underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none disabled:cursor-not-allowed disabled:text-(--el-text-secondary) disabled:no-underline"
          >
            {correction.pending ? tc('correcting') : tc('correctToAsk')}
          </button>
        ) : null}
      </>
    );
  },

  // What the person typed — just the message, with NO label (MOTIR-7497): the
  // turn number, `refine` and `answer` were internal bookkeeping shown to the
  // person. An answer to a question is still marked, by the disposition line
  // below, never by a label on the bubble.
  user: function UserTurn({ turn, targetKeys, disposition, midRun }: TurnProps) {
    const tc = useTranslations('planningWorkspace.conversation');
    const tt = useTranslations('planningWorkspace.targets');
    return (
      <>
        <Bubble
          role="user"
          testId="conversation-user-turn"
          {...(turn.forwarded && midRun.queuedEntry
            ? { label: <QueuedLabel read={midRun.queuedEntry.read} /> }
            : {})}
        >
          {targetKeys.length > 0 ? (
            <span className="mb-1 flex flex-wrap items-center gap-1">
              <span className="text-[10px] font-semibold tracking-wide uppercase opacity-80">
                {tt('turnLabel', { count: targetKeys.length })}
              </span>
              {targetKeys.map((key) => (
                <PlanningTargetKeyChip key={key} identifier={key} tone="on-accent" />
              ))}
            </span>
          ) : null}
          {turn.body}
        </Bubble>
        {/* The question's disposition, in the shipped marker vocabulary. A
            superseded question is MARKED, never dimmed, struck through or
            removed: the transcript does not rewrite itself, and the reader has to
            be able to see later WHY a plan rests on an assumption they never
            confirmed. */}
        {disposition ? (
          <p
            className="text-center text-xs text-(--el-text-secondary)"
            data-testid={`plan-change-${disposition}`}
          >
            {tc(disposition === 'answered' ? 'answeredMarker' : 'supersededMarker')}
          </p>
        ) : null}
        {/* A question typed mid-run is UNLABELLED (state 2); a forwarded change
            carries its queued / read marks, a late one its revision note. */}
        {turn.forwarded || midRun.revisedLate ? (
          <ForwardedMarks
            entry={midRun.queuedEntry}
            acknowledge
            revisedLate={midRun.revisedLate}
            lateRevision={midRun.lateRevision}
          />
        ) : null}
      </>
    );
  },
};

/** THE PLAN SOMETHING NEW CONTROL (MOTIR-7650; design panel 1) — the rail head's
 *  last item. A press opens the confirm dialog (MOTIR-11261). While a run streams
 *  it stays in place, disabled, and names why in its tooltip (panel 5). */
const RestartControl = forwardRef<
  HTMLButtonElement,
  {
    disabled: boolean;
    streaming: boolean;
    onPress: () => void;
  }
>(function RestartControl({ disabled, streaming, onPress }, ref) {
  const tr = useTranslations('planningWorkspace.restart');
  const button = (
    <Button
      ref={ref}
      variant="secondary"
      size="sm"
      leftIcon={<SquarePen className="size-3.5" aria-hidden="true" />}
      aria-haspopup="dialog"
      onClick={onPress}
      disabled={disabled}
      data-testid="planning-restart-control"
    >
      {tr('control')}
    </Button>
  );
  if (!streaming) return button;
  // A disabled button gets no pointer events, so the tooltip hangs off a wrapper.
  return (
    <Tooltip content={tr('disabledStreaming')} delayMs={300}>
      <span className="inline-flex" tabIndex={0} aria-label={tr('disabledStreaming')}>
        {button}
      </span>
    </Tooltip>
  );
});

/**
 * The words of a decided conversation's offer turn (Story MOTIR-11515 · MOTIR-11521;
 * design `plan-offer--after-decision.mock.html`): the lead line, and — only while the
 * offer is live and more than one request was kept — which request this is out of how
 * many. A count, never a list: later requests are not turns yet.
 */
function AfterDecisionLead({
  position,
  total,
  live,
}: {
  position: number;
  total: number;
  live: boolean;
}) {
  const t = useTranslations('planningWorkspace.planOffer.afterDecision');
  return (
    <>
      <p data-testid="plan-offer-after-decision-lead">{t('lead')}</p>
      {live && total > 1 ? (
        <p
          className="mt-1 text-xs text-(--el-text-secondary)"
          data-testid="plan-offer-after-decision-cue"
        >
          {position === total ? t('cueLast', { position, total }) : t('cue', { position, total })}
        </p>
      ) : null}
    </>
  );
}

function Turn(props: TurnProps) {
  const Render = TURN_RENDERERS[props.turn.role];
  return <Render {...props} />;
}

/** The ASKING variant swaps exactly two token values on the shipped bubble — the
 *  design's own finding, measured against the real emitted markup: the
 *  assistant/user contrast already reads, so a question needs a tint and a label,
 *  not a new component. Charcoal `--el-warning-text` on `--el-warning-surface` is
 *  the tint-background recipe (finding #35), ~10:1 in both themes. */
const BUBBLE_FILL: Record<'default' | 'asking', string> = {
  default: 'bg-(--el-chat-bubble-ai) text-(--el-text)',
  asking: 'bg-(--el-warning-surface) text-(--el-warning-text)',
};

/** A debug turn's landing, as its outcome line reads it. */
interface DebugOutcome {
  landing: DebugLandingDto;
  /** The triage bug the turn was anchored on (the widget path), or null (the orb). */
  anchorKey: string | null;
}

/**
 * THE OUTCOME LINE (MOTIR-7050; `design/ai-chat/debug-turn.mock.html` panels 2–4,
 * `design-notes.md` § "⭐ Debug with Motir AI" §4) — the one new element a debug
 * turn adds to the rail. It sits in the `answeredFrom` foot slot (hairline
 * `--el-border-soft`, 12px `--el-text`) with a leading glyph in
 * `--el-text-secondary`: `FilePenLine` for a write, `SearchCheck` for none.
 *
 * One sentence per A1.4 row, chosen from the landing — never from the prose:
 *
 *  · `diagnose` onto the anchored bug → `wroteAnchor` ("It stays in Triage");
 *  · `diagnose` onto any other card (a new bug) → `filed`, the bug it filed;
 *  · `enrich_existing` → `enrichedAnchor` / `enriched`, the card that already
 *    covers it — and, on the widget path, the anchor named as left as it is, in
 *    plain text, because the turn did not touch it;
 *  · `ungrounded` → nothing was written, and no card is named.
 *
 * The card is the shipped `WorkItemRefChip` (its click opens the shipped peek).
 * Its summary is the thread's own resolved reference when there is one — the
 * reply cites the card, so the session read resolved it — and otherwise the
 * landing's own key and title, so a card the thread could not resolve still
 * reads as the card it is rather than as a deleted one.
 */
function DebugOutcomeLine({
  outcome,
  workItemRefs,
}: {
  outcome: DebugOutcome;
  workItemRefs: WorkItemRefMap;
}) {
  const tc = useTranslations('planningWorkspace.conversation');
  const { landing, anchorKey } = outcome;
  const key = landing.workItemKey;
  const wrote = landing.outcome !== 'ungrounded' && key !== null;
  const Glyph = wrote ? FilePenLine : SearchCheck;

  let body: React.ReactNode;
  if (!wrote) {
    body = tc('debug.ungrounded');
  } else {
    const summary = outcomeChipSummary(key, landing.title, workItemRefs);
    const chip = () => <WorkItemRefChip summary={summary} fallbackLabel={key} />;
    const messageKey =
      landing.outcome === 'enrich_existing'
        ? anchorKey && anchorKey.toUpperCase() !== key.toUpperCase()
          ? 'debug.enrichedAnchor'
          : 'debug.enriched'
        : // Onto the anchor only when the card written IS the anchor: a confirmed
          // log-a-bug offer can file a new bug from an anchored turn (MOTIR-9323).
          !landing.createdInTriage && anchorKey && anchorKey.toUpperCase() === key.toUpperCase()
          ? 'debug.wroteAnchor'
          : 'debug.filed';
    body = tc.rich(messageKey, { key, anchorKey: anchorKey ?? '', chip });
  }

  return (
    <p
      className="mt-1.5 flex items-start gap-1.5 border-t border-(--el-border-soft) pt-1.5 text-xs text-(--el-text)"
      data-testid="plan-change-debug-outcome"
      data-outcome={landing.outcome}
    >
      <Glyph className="mt-px size-3.5 flex-none text-(--el-text-secondary)" aria-hidden="true" />
      {/* `wi-chip-host` — the chip's own rules reach it outside MarkdownView (MOTIR-7068). */}
      <span className="wi-chip-host min-w-0">{body}</span>
    </p>
  );
}

/** The chip's summary for the one card a debug turn wrote. */
function outcomeChipSummary(
  key: string,
  title: string | null,
  workItemRefs: WorkItemRefMap,
): WorkItemRefSummaryDto | undefined {
  const resolved = workItemRefs[key] ?? workItemRefs[key.toUpperCase()];
  if (resolved) return resolved;
  if (title === null) return undefined;
  // A debug turn writes to a BUG — a triage bug, a bug it filed, or the card
  // that already covers the report. Only the key and title crossed the settle,
  // so no status dot is drawn rather than a guessed one.
  return {
    accessible: true,
    id: key,
    identifier: key,
    title,
    kind: 'bug',
    archived: false,
    status: null,
    // Only a key and a title crossed the settle — not carried, not "none".
    type: null,
    assignee: null,
  };
}

export function Bubble({
  role,
  label,
  tone = 'default',
  testId,
  anchorId,
  children,
}: {
  role: 'user' | 'assistant';
  label?: React.ReactNode;
  /** Assistant only — `asking` is the question variant (design state B). */
  tone?: 'default' | 'asking';
  testId?: string;
  /** A DOM id + programmatic focusability, for a control that jumps here. */
  anchorId?: string;
  children: React.ReactNode;
}) {
  const isUser = role === 'user';
  return (
    <div
      className={`flex items-start gap-2 ${isUser ? 'flex-row-reverse' : ''}`}
      {...(testId ? { 'data-testid': testId } : {})}
      {...(anchorId ? { id: anchorId, tabIndex: -1 } : {})}
    >
      <span
        aria-hidden="true"
        className={`flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-full text-xs font-semibold ${
          isUser
            ? 'bg-(--el-muted) text-(--el-text-secondary)'
            : 'bg-(--el-accent) text-(--el-accent-text)'
        }`}
      >
        {isUser ? '·' : <BrandMark variant="mark" tone="inverted" size={PLAN_AT_WORK_GLYPH_PX} />}
      </span>
      {/* ⚠️ THE USER BUBBLE KEEPS ITS LINE BREAKS, and until MOTIR-6238 it did
          not: `{turn.body}` is a bare text child here, with no `white-space`
          rule, so every newline in a typed or pasted message collapsed to a
          single space and a ten-line list arrived as one run-on sentence. Three
          classes, and each answers something the others do not
          (`design/ai-chat/planning-workspace--multiline-composer.mock.html`
          sheets 9 and 10):

            • `whitespace-pre-wrap` honours the newlines — and only that. A long
              unbroken token (a URL, a key) then overflows, because pre-wrap
              still refuses to break inside a word.
            • `wrap-anywhere` breaks it. The same class the shipped rail already
              uses for exactly this on the revision-held title
              (`PlanReviewRail.tsx:308`) — the surface's own treatment, not a
              new one.
            • `min-w-0` is what lets the flex item shrink at all, so the break
              happens inside the bubble instead of widening it past the rail.

          ⚠️ THE ASSISTANT BUBBLE TAKES `min-w-0` + `wrap-anywhere` TOO
          (MOTIR-8725). It renders Markdown through `MarkdownView`, so it needs
          no `whitespace-pre-wrap` — but blocking its own paragraphs never made
          it fit the rail. Without `min-w-0` this flex item kept `min-width:
          auto`, grew to the min-content of its widest token (an inline `code`
          span, a URL, an outcome line's chip) and pushed the guide's log into
          a sideways scroll. `wrap-anywhere` inherits into the prose and the
          inline code; a code BLOCK is `white-space: pre`, which it does not
          reach, so a block still scrolls inside its own frame
          (`CopyableCodeBlock`). */}
      <div
        className={
          isUser
            ? 'min-w-0 rounded-(--radius-card) bg-(--el-chat-bubble-user) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8) text-sm whitespace-pre-wrap text-(--el-accent-text) wrap-anywhere'
            : `min-w-0 rounded-(--radius-card) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8) text-sm wrap-anywhere ${BUBBLE_FILL[tone]}`
        }
      >
        {label ? (
          <span className="mb-0.5 flex items-center gap-1 font-mono text-[10px] font-semibold tracking-wide uppercase opacity-80">
            {label}
          </span>
        ) : null}
        {children}
      </div>
    </div>
  );
}

/**
 * The FRESH-START pointer (MOTIR-6024; design §19.8, panel 3): nothing resumed,
 * and this scope has an earlier conversation. One line above the opener, on
 * the information notice tint, linking to that conversation's row on the Plans
 * page. Not dismissible and not persisted — it goes once this conversation has
 * a turn. The pointer names only a conversation that has reached planning
 * (MOTIR-9304); with none, `earlier` is null and no notice renders at all.
 */
function EarlierNotice({
  earlier,
  projectName,
}: {
  earlier: EarlierSessionDto;
  projectName: string;
}) {
  const ts = useTranslations('planningWorkspace.session');
  const routes = useReaderRoutes();
  const [first, ...rest] = earlier.targetKeys;
  const link = (chunks: React.ReactNode) => (
    <Link
      href={routes.view(`/plans?session=${encodeURIComponent(earlier.id)}`)}
      className="font-semibold underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
    >
      {chunks}
    </Link>
  );
  const mono = (chunks: React.ReactNode) => <span className="font-mono">{chunks}</span>;
  // The anchor's own words: the first key in mono, "and N more" for the rest,
  // or the project's name when the conversation was project-wide.
  const anchorNode: React.ReactNode = first
    ? rest.length > 0
      ? ts.rich('anchorMore', { first, count: rest.length, key: mono })
      : mono(first)
    : projectName;
  const label = first ?? projectName;
  const anchor = () => anchorNode;
  const body = !earlier.mine
    ? ts.rich('earlierOther', {
        label,
        anchor,
        name: earlier.startedBy?.name ?? ts('someone'),
        link,
      })
    : first
      ? ts.rich('earlierAnchored', { label, anchor, link })
      : ts.rich('earlierProject', { project: projectName, link });
  return (
    <p
      data-testid="planning-earlier-session"
      className="flex items-start gap-2 rounded-(--radius-control) bg-(--el-notice-info-bg) px-(--spacing-control-x) py-(--spacing-control-y) text-xs leading-relaxed text-(--el-text-strong)"
    >
      <History className="mt-px size-3.5 flex-none" aria-hidden />
      <span>{body}</span>
    </p>
  );
}

/**
 * THE REVIEW BLOCK OF AN ASKED PLAN (Story MOTIR-6012 · MOTIR-6037; design Part XXII
 * §22.4–§22.5, `plan-review--decide.mock.html` Panels 2–7, 10). The rail's mirror of the
 * canvas bar, speaking the gate's words: *Nothing saved yet*, the consequence line (or
 * the held reason in its place), and Decline · Approve. Decline confirms once in the
 * approve language's band, which REPLACES the verbs here. A reader who may not decide
 * sees the question and who it waits on, and no verbs at all.
 */
function GatedReviewBlock({
  view,
  busy,
  deciding,
  declining,
  staleRefused,
  approveProgress = null,
  decidedFirst,
  decidedFirstLines,
  onApprove,
  onRequestDecline,
  onCancelDecline,
  onConfirmDecline,
}: {
  view: PlanGateView;
  busy: boolean;
  deciding: boolean;
  declining: boolean;
  staleRefused: boolean;
  approveProgress?: PlanApproveProgressView | null;
  /** The door answered *already decided*: somebody else pressed first (Panel 6). */
  decidedFirst: boolean;
  decidedFirstLines: { title: string; next: string };
  onApprove: () => void;
  onRequestDecline?: () => void;
  onCancelDecline?: () => void;
  onConfirmDecline?: (noteMd: string | null) => void;
}) {
  const tc = useTranslations('planningWorkspace.conversation');
  const tp = useTranslations('approvalGate.planApproval.surface');

  if (decidedFirst) {
    // SOMEBODY DECIDED FIRST — `approvalGate.refusal.alreadyDecided`, verbatim. The
    // refusal names no decider, so the unattributed sentence is the honest one.
    return (
      <div
        data-testid="plan-change-review"
        className="flex flex-col gap-2 rounded-(--radius-card) border border-(--el-border) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8)"
      >
        <p role="alert" className="text-xs font-medium text-(--el-text)">
          {decidedFirstLines.title}
        </p>
        <p className="text-xs text-(--el-text-secondary)">{decidedFirstLines.next}</p>
      </div>
    );
  }

  if (declining && onCancelDecline && onConfirmDecline) {
    return (
      <div
        data-testid="plan-change-review"
        className="flex shrink-0 flex-col overflow-hidden rounded-(--radius-card) border border-(--el-accent)"
      >
        <div className="px-3 py-2">
          <span className="text-xs font-semibold text-(--el-text-strong)">
            {tc('nothingSavedYet')}
          </span>
        </div>
        <PlanDeclineConfirm
          deciding={deciding}
          onCancel={onCancelDecline}
          onConfirm={onConfirmDecline}
        />
      </div>
    );
  }

  const held = view.kind === 'held';
  return (
    <div
      data-testid="plan-change-review"
      className="flex flex-col gap-2 rounded-(--radius-card) border border-(--el-accent) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8)"
    >
      <span className="text-xs font-semibold text-(--el-text-strong)">{tc('nothingSavedYet')}</span>
      {view.kind === 'seeOnly' ? (
        <span
          data-testid="plan-decide-see-only"
          className="flex items-start gap-1.5 text-xs text-(--el-text-secondary)"
        >
          <Lock className="mt-px size-3.5 flex-none" aria-hidden="true" />
          <SeeOnlyLine waitingOn={view.waitingOn} />
        </span>
      ) : approveProgress?.state === 'running' ? (
        // The approve is running: its progress stands where the verbs were, so there
        // is no Approve left to press twice (MOTIR-5249; Part XXV §25.4).
        <PlanApproveProgress {...approveProgress} place="rail" />
      ) : (
        <>
          {approveProgress?.state === 'timedOut' ? (
            <PlanApproveProgress {...approveProgress} place="rail" />
          ) : staleRefused ? (
            <PlanStaleBand place="rail" />
          ) : (
            <span id="plan-change-review-line" className="text-xs text-(--el-text-secondary)">
              {view.kind === 'held'
                ? view.heldBy
                  ? tp('heldBy', { harness: view.heldBy })
                  : tp('held')
                : tp('consequence')}
            </span>
          )}
          <div className="flex items-center justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={onRequestDecline}
              disabled={busy || held}
              aria-describedby={held ? 'plan-change-review-line' : undefined}
            >
              {tp('decline')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              leftIcon={<Check className="size-4" aria-hidden="true" />}
              onClick={onApprove}
              disabled={busy || held}
              aria-describedby={held ? 'plan-change-review-line' : undefined}
            >
              {tp('approve')}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * THE *FOLLOW-UP TO A CHOICE* CARD (design MOTIR-6432, revision 2; MOTIR-6435) —
 * what the conversation is ABOUT, pinned under the opener: the choice's key and
 * title, what was chosen and its best-if line (the chosen record's own chips),
 * and who chose it when, in the chosen record's own words. `--el-text-secondary`
 * on `--el-surface-soft` clears AA; the label and best-for sit in mint / sky tint
 * chips with `--el-text-strong` ink.
 */
function FollowUpCard({ pick }: { pick: PlanningSeedPickDTO }) {
  const t = useTranslations('planningWorkspace');
  const tc = useTranslations('approvalGate.choice');
  const relativeTime = useRelativeTime();
  const when = pick.decidedAt ? relativeTime(new Date(pick.decidedAt)) : '';
  return (
    <div
      data-testid="pick-followup-card"
      className="rounded-(--radius-card) border border-(--el-border-soft) bg-(--el-surface-soft) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8)"
    >
      <p className="text-[11px] font-semibold tracking-wider text-(--el-text-secondary) uppercase">
        {t('followUpCard.label')}
      </p>
      <p className="mt-1.5 text-[13px] font-medium text-(--el-text)">
        <span className="font-mono">{pick.choiceKey}</span> · {pick.choiceTitle}
      </p>
      <p className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-(--el-text-secondary)">
        <span className="text-(--el-text)">{tc('record.chose')}</span>
        <span className="inline-flex items-center rounded-(--radius-badge) bg-(--el-tint-mint) px-(--spacing-chip-x) py-(--spacing-chip-y) text-xs font-medium text-(--el-text-strong)">
          {pick.label}
        </span>
        <span>{tc('bestIfYouWant')}</span>
        <span className="inline-flex items-center rounded-(--radius-badge) bg-(--el-tint-sky) px-(--spacing-chip-x) py-(--spacing-chip-y) text-xs font-medium text-(--el-text-strong)">
          {pick.bestFor}
        </span>
      </p>
      {pick.decidedByLabel ? (
        <p className="mt-1.5 text-xs text-(--el-text-secondary)">
          {tc('record.lead', { name: pick.decidedByLabel, when })}
        </p>
      ) : null}
    </div>
  );
}
