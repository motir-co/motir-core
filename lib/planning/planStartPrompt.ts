// THE START PROMPT (MOTIR-10624; design MOTIR-10623,
// `design/ai-chat/design-notes.md` § *The planner asks to start planning when the
// overlay opens from a card's Plan / Re-plan button*, with
// `design/ai-chat/planning-workspace--start-from-card.mock.html`).
//
// A launch from a card's Plan / Re-plan button (`WorkItemPlanEntrance`) opens the
// rail on a planner message that ASKS, with one Start button — instead of an
// empty conversation that waits for the person to type "plan it". This module is
// the prompt's PURE core: the one turn Start sends, and the state the prompt is in,
// DERIVED FROM THE THREAD so a reload draws the same thing.
//
// TYPED TEXT IS NOT A START (Bug MOTIR-13780). It is asked about the card: a question is
// answered, and a change comes back as an offer to confirm. The prompt therefore stays
// live while the thread has only asked, and is spent once planning started.
//
// It is framework-free on purpose, like `launcher.ts`: the rail and the tests
// read the same derivation.

import type { PlanningTarget } from '@/lib/planning/planningTargets';

/** Which of the button's two faces launched the overlay: the card has no plan
 *  yet (`plan`) or already has children (`replan`) — `WorkItemPlanEntrance`'s
 *  own split, carried on the address as the mode. */
export type PlanStartFace = 'plan' | 'replan';

/** What the overlay hands the rail once the anchor RESOLVED for this viewer. */
export interface PlanStartPromptSpec {
  /** The card the prompt names — the resolved anchor. */
  target: PlanningTarget;
  face: PlanStartFace;
  /** The page-level claim the start is held under (`claimPickAutoSend`), one per
   *  anchor, so a remount or a double press cannot send it twice. */
  claimKey: string;
}

/**
 * The state the prompt is drawn in (design panels 2–6):
 *
 * - `live` — nothing has been planned yet, whatever was asked: the question, Start,
 *   and the help line.
 * - `starting` — Start was pressed and the turn is not accepted yet: the button's
 *   loading state, the composer held.
 * - `spent` — planning started from here, by Start or by a confirmed offer: the
 *   question stays as the record of what was asked, with the *Planning started* chip.
 */
export type PlanStartPhase = 'live' | 'starting' | 'spent';

/** The page-level claim key for an anchor's confirmed start. Distinct from the
 *  expansion nudge's `start:<KEY>` so the two doors never spend each other's. */
export function planStartClaimKey(identifier: string): string {
  return `confirm-start:${identifier}`;
}

/** Whether a sent turn is this prompt's start turn. A thread started before
 *  MOTIR-13780 may carry typed conditions under the line, and is still a started one. */
export function isStartTurn(body: string, startLine: string): boolean {
  return body === startLine || body.startsWith(`${startLine}\n\n`);
}

/** A user turn as the phase reads it: its words, and whether it was only ASKED. */
export interface PlanStartUserTurn {
  body: string;
  intent?: string | null;
}

/** Whether a user turn went to the planner. An asked turn planned nothing. */
export function isPlanningTurn(turn: PlanStartUserTurn): boolean {
  return turn.intent !== 'ask';
}

/**
 * The prompt's phase, or `null` when the rail draws today's opener instead.
 *
 * Live while no user turn went to the planner, so the person can ask and still start.
 * Spent once one did in a conversation this box began: its first turn is the start turn,
 * or a question asked here first. That is read from the thread, which is what makes a
 * reload draw the same chip. `null` for a thread that began by planning some other way:
 * the prompt would be a question nobody asked.
 */
export function planStartPhase(input: {
  userTurns: readonly PlanStartUserTurn[];
  startLine: string;
  starting: boolean;
}): PlanStartPhase | null {
  const [first] = input.userTurns;
  if (!first || !input.userTurns.some(isPlanningTurn)) return input.starting ? 'starting' : 'live';
  return !isPlanningTurn(first) || isStartTurn(first.body, input.startLine) ? 'spent' : null;
}
