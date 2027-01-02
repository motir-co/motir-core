'use client';

import { useCallback, useLayoutEffect, useRef, type RefObject, type UIEvent } from 'react';
import type { ConversationNoteDto } from '@/lib/dto/conversationNote';
import type { PlanNarrationDto } from '@/lib/dto/plans';

// FOLLOW THE NEWEST LINE (Bug MOTIR-13944; `design/ai-chat/design-notes.md`
// § "Planner narration in the chat panel"). A transcript the planner writes into
// keeps a reader who is at its bottom at its newest line, and leaves one who
// scrolled up where they are. The planning chat and the plan page share it.

/**
 * How close to the bottom (px) still counts as "reading along". A line and a
 * half: a reader who nudged the wheel is still following; one who scrolled up to
 * re-read is not.
 */
const FOLLOW_SLACK_PX = 48;

export interface FollowNewest<E extends HTMLElement> {
  /** The scrolling region. The ONE element following ever moves. */
  ref: RefObject<E | null>;
  onScroll: (event: UIEvent<E>) => void;
  /** Go to the newest line wherever the reader is, and follow from there. */
  toNewest: () => void;
}

/**
 * @param newest WHICH line is the newest, or `null` while there is none. It must
 *   change whenever one arrives, so it names the line and is never a count alone:
 *   a read that carries a window of the newest lines keeps its length while every
 *   line in it moves on. Lines added ABOVE must not change it.
 */
export function useFollowNewest<E extends HTMLElement>(newest: string | null): FollowNewest<E> {
  const ref = useRef<E>(null);
  // "Was the reader at the bottom before this line arrived": sampled on scroll, not
  // derived when a line lands, so a line that grows the region never counts as the
  // reader leaving.
  const atBottom = useRef(true);

  // `scrollTop` and not `scrollIntoView`, which would move the page as well.
  const toNewest = useCallback(() => {
    atBottom.current = true;
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const onScroll = useCallback((event: UIEvent<E>) => {
    const el = event.currentTarget;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
  }, []);

  // A layout effect: the line and the scroll land in one frame, so no scroll event
  // can fall between them and read the grown region as the reader having left.
  useLayoutEffect(() => {
    if (newest !== null && atBottom.current) toNewest();
  }, [newest, toNewest]);

  return { ref, onScroll, toNewest };
}

/** Names the newest of a plan's notes. `seq` only ever grows within a plan, so a
 *  full window names a new one each time; `entries` is ascending, as read. */
export function newestNarrationKey(
  planId: string | undefined,
  entries: readonly PlanNarrationDto[] | undefined,
): string | null {
  const last = entries?.at(-1);
  return last ? `${planId}:${last.seq}` : null;
}

/** Names the newest of a conversation's stored notes. They carry no `seq`, and the
 *  read is a window too, so the last one is named by its place, job and words. */
export function newestConversationNoteKey(
  notes: readonly ConversationNoteDto[] | undefined,
): string | null {
  const last = notes?.at(-1);
  return last ? `${notes!.length}:${last.jobId}:${last.body}` : null;
}
