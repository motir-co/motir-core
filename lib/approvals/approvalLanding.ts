'use client';

import { useEffect, useRef } from 'react';
import type { ApprovalGateKindDTO, GateDecision } from '@/lib/dto/approvalGate';

// THE APPROVE LANDS (Story MOTIR-12503; design `design/workbench/design-notes.md` § 46).
//
// The rules every landing surface shares — the approval frame (`ApprovalGateControl`), the
// Waiting-on-you row (`ApprovalRow`) and the approve-and-merge rows (`MergeOutcomeSlot`) — so
// the three cannot disagree about which press lands, how loud it is, or how long it holds.
// The motion itself is CSS (`app/globals.css`, *THE APPROVE LANDS*); these surfaces only
// write the attributes it keys on, for one landing.
//
// ⚠️ THE TRIGGER IS THE PRESS, NEVER THE STATE (§ 46.9 decision 2). A gate is equally
// `approved` when somebody else decided it, on GitHub, by a system approval or in another
// tab, and none of those may move (§ 46.5). So every surface lands from its OWN successful
// press, and a decision it only reads paints still.

/** How loud a landing is (§ 46.3): `full` pops the pill; `quiet` only hands over and washes. */
export type ApprovalLandingVariant = 'full' | 'quiet';

/**
 * How long a landing's attributes stay on the DOM. Under reduced motion it is the held
 * success outline's whole life (§ 46.6: *held 1200 ms and then removed with no fade*);
 * with motion it is a ceiling the landing never reaches (750 ms in the default style), and
 * the surface clears earlier on the landing's own `animationend`.
 */
export const APPROVAL_LANDING_HOLD_MS = 1200;

/** The approve-and-merge rows land top to bottom, this far apart (§ 46.4, `--merge-stagger`). */
export const MERGE_LANDING_STAGGER_MS = 80;

/** The keyframes whose end is a landing's end — the wash, the longest part of every landing. */
export const APPROVAL_LANDING_END = 'approval-band-wash';

/** The keyframes whose end is a QUEUED row's end — it only arrives (§ 46.4). */
export const MERGE_QUEUED_END = 'approval-band-arrive';

/**
 * Whether a successful press of `decision` lands. An Approve (and its kinds' words for it —
 * *Confirm*, *Mark done*, the approve-and-merge press) and a choice answered do; Request
 * changes, Overturn and Decline are decisions, but not ones to celebrate (§ 46.5 rule 3).
 */
export function landsOnDecision(decision: GateDecision): boolean {
  return decision === 'approve' || decision === 'choose';
}

/**
 * The landing a kind takes (§ 46.3). A choice picks one option of several and Mark done
 * reports your own work finished — neither is a verdict on somebody else's work, so they
 * take the QUIET variant: the hand-over and the wash, no pop and no ring.
 */
export function approvalLandingVariant(kind: ApprovalGateKindDTO): ApprovalLandingVariant {
  return kind === 'decision_choice' || kind === 'manual_work' ? 'quiet' : 'full';
}

/**
 * Run `onDone` once `ms` after `active` turns true — the ceiling every landing clears at,
 * whether or not an `animationend` arrived (none does under reduced motion, in a hidden tab,
 * or when a style's durations are zero). Cancelled when `active` turns false first, and
 * restarted when `landingKey` changes under it.
 */
export function useLandingTimeout(
  active: boolean,
  onDone: () => void,
  ms: number = APPROVAL_LANDING_HOLD_MS,
  /** A new landing while one is still active — the timer starts again for it. */
  landingKey?: string,
): void {
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  });
  useEffect(() => {
    if (!active) return;
    const id = setTimeout(() => done.current(), ms);
    return () => clearTimeout(id);
  }, [active, ms, landingKey]);
}
