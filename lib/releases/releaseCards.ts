import type { StatusCategoryDto } from '@/lib/dto/workflows';
import { isReopenHeldByMark } from '@/lib/issues/obsolescence';
import type { WorkItemObsolescenceDto } from '@/lib/dto/workItems';
import { PLANNING_STATUS_KEY } from '@/lib/planChange/targetLock';
import {
  LADDER,
  ladderKeysFrom,
  rankOfStatus,
  rungOfChildren,
  type LadderRung,
} from '@/lib/workItems/statusLadder';
import { resolveStatusIntent } from '@/lib/workflows/statusIntent';

/**
 * WHICH CARDS A RELEASE CHANGE REACHES, and what it does to each (Story MOTIR-7139 ·
 * MOTIR-13913). Pure: `workItemReleaseService` reads the cards, asks here, and either
 * answers the result as the review or stores it, so the two cannot disagree.
 */

type Statuses = ReadonlyArray<{ key: string; category: StatusCategoryDto }>;

/** What the rules read of a card. */
export interface ReleaseScopeCard {
  id: string;
  parentId: string | null;
  status: string;
  releaseId: string | null;
  /** Neither archived nor in triage: only such a card comes with its parent. */
  live: boolean;
  /** A card with a live child follows its children instead of being moved or held. */
  hasChildren: boolean;
}

/** One card, with the topmost picked parent that brings it. */
export interface PlacedCard<C> {
  card: C;
  pickedParentId: string | null;
}

export interface ReleaseCardSets<C> {
  added: PlacedCard<C>[];
  skippedDone: PlacedCard<C>[];
  leaving: PlacedCard<C>[];
  keepsStatus: PlacedCard<C>[];
  movesToToDo: PlacedCard<C>[];
  unchanged: PlacedCard<C>[];
  cleared: PlacedCard<C>[];
  /** Picked cards that are finished and not already where they were asked to go. */
  pickedDone: C[];
}

/** Statuses of the in-progress category that are planned, not started. */
const NOT_STARTED: readonly string[] = [PLANNING_STATUS_KEY, 'to_plan'];

const categoriesOf = (statuses: Statuses) => new Map(statuses.map((s) => [s.key, s.category]));

export function setsForRelease<C extends ReleaseScopeCard>({
  cards,
  pickedIds,
  target,
  statuses,
}: {
  /** The picked cards and every live card below them. */
  cards: readonly C[];
  pickedIds: ReadonlySet<string>;
  /** A release's id, `null` to clear, or `'new'` for one that is not stored yet. */
  target: { releaseId: string } | 'new' | null;
  statuses: Statuses;
}): ReleaseCardSets<C> {
  const categoryOf = categoriesOf(statuses);
  const byId = new Map(cards.map((card) => [card.id, card]));
  const isDone = (card: C) => categoryOf.get(card.status) === 'done';
  const sets: ReleaseCardSets<C> = {
    added: [],
    skippedDone: [],
    leaving: [],
    keepsStatus: [],
    movesToToDo: [],
    unchanged: [],
    cleared: [],
    pickedDone: [],
  };

  /** The picked cards above `card` that it comes with, topmost first. */
  const pickedAbove = (card: C): C[] => {
    const above: C[] = [];
    for (
      let child = card, parent = card.parentId ? byId.get(card.parentId) : undefined;
      parent && child.live;
      child = parent, parent = parent.parentId ? byId.get(parent.parentId) : undefined
    ) {
      if (pickedIds.has(parent.id)) above.unshift(parent);
    }
    return above;
  };

  for (const card of cards) {
    const picked = pickedIds.has(card.id);
    const above = pickedAbove(card);

    if (target === null) {
      // A child is cleared with a picked parent only out of the release they share.
      const bringer = picked ? above[0] : above.find((p) => p.releaseId === card.releaseId);
      const placed = { card, pickedParentId: bringer?.id ?? null };
      if (picked) (card.releaseId === null ? sets.unchanged : sets.cleared).push(placed);
      else if (bringer && card.releaseId !== null) {
        (isDone(card) ? sets.skippedDone : sets.cleared).push(placed);
      }
      continue;
    }

    // A finished card is not added, so it brings nothing with it either.
    const bringer = above.find((p) => !isDone(p));
    if (!picked && !bringer) continue;
    const placed = { card, pickedParentId: bringer?.id ?? null };
    if (target !== 'new' && card.releaseId === target.releaseId) {
      sets.unchanged.push(placed);
      continue;
    }
    if (isDone(card)) {
      sets.skippedDone.push(placed);
      if (picked) sets.pickedDone.push(card);
      continue;
    }
    sets.added.push(placed);
    if (card.releaseId !== null) sets.leaving.push(placed);
    if (NOT_STARTED.includes(card.status)) sets.keepsStatus.push(placed);
    else if (
      card.releaseId === null &&
      categoryOf.get(card.status) === 'in_progress' &&
      !card.hasChildren
    ) {
      sets.movesToToDo.push(placed);
    }
  }
  return sets;
}

/** A parent above the moved cards, with its live children as they are stored. */
export interface ParentAbove {
  id: string;
  parentId: string | null;
  status: string;
  obsolescence: WorkItemObsolescenceDto | null;
  children: ReadonlyArray<{ id: string; status: string }>;
  /** An undecided plan holds it, so its status does not follow its children. */
  planHeld: boolean;
}

/**
 * WHICH PARENTS FOLLOW THE MOVED CARDS TO TO DO: what the upward recompute
 * (`parentStatusRollupService`) will answer once the moves are stored. It reads the same
 * ladder, and stands down for the same reasons. Worked out from the lowest parent up,
 * because each one's answer is a fact about the parent above it.
 */
export function parentsFollowingToToDo(
  movedIds: readonly string[],
  parents: readonly ParentAbove[],
  statuses: Statuses,
): string[] {
  const todoKey = todoStatusKey(statuses);
  if (todoKey === null) return [];
  const byId = new Map(parents.map((p) => [p.id, p]));
  const depthOf = (parent: ParentAbove): number => {
    const above = parent.parentId ? byId.get(parent.parentId) : undefined;
    return above ? depthOf(above) + 1 : 0;
  };
  const ladder = ladderKeysFrom(statuses);
  const rank = (key: string) => rankOfStatus(key, statuses, ladder);
  const next = new Map(movedIds.map((id) => [id, todoKey]));

  const following: string[] = [];
  for (const parent of [...parents].sort((a, b) => depthOf(b) - depthOf(a))) {
    if (!parent.children.some((child) => next.has(child.id))) continue;
    const rung = rungOfChildren(
      parent.children.map((child) => next.get(child.id) ?? child.status),
      statuses,
    );
    const wanted = rung && keyOfRung(rung, statuses);
    if (!wanted || parent.planHeld || rank(wanted) === rank(parent.status)) continue;
    const category = statuses.find((s) => s.key === wanted)?.category;
    if (isReopenHeldByMark(parent.obsolescence, category)) continue;
    next.set(parent.id, wanted);
    if (wanted === todoKey) following.push(parent.id);
  }
  return following;
}

const keyOfRung = (rung: LadderRung, statuses: Statuses): string | null =>
  resolveStatusIntent(statuses, LADDER.find((entry) => entry.rung === rung)!.target);

/** The status a started card goes back to, or null in a workflow with no to-do status. */
export const todoStatusKey = (statuses: Statuses): string | null => keyOfRung('todo', statuses);
