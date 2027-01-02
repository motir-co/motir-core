// A CARD HELD FOR ITS RELEASE (Story MOTIR-7139 · MOTIR-13914). Saving a release on started
// work puts the card back to To Do and stores when its hold began. From then on the card
// waits to be run again: what the old work still does (its pull request, an agent that was
// already at it, a rule that reacts to either) moves it nowhere.

/**
 * Who a status move comes from, when that decides what it does to a hold. A move that does
 * not say is a reaction to the old work, or an agent's report of it, and is refused.
 */
export type StatusMover =
  /** A run taking the card. */
  | 'run'
  /** A person moving it by hand in Motir. */
  | 'person'
  /** An agent's report, through MCP or REST. */
  | 'agent'
  /** The work being finished: a merge on the git host, or the card's parent being done. */
  | 'completion'
  /** A parent following its children, or a plan giving a card back. */
  | 'follows';

/** The statuses that mean the card's own plan is being worked on, not the card. */
const PLANNING_KEYS: ReadonlySet<string> = new Set(['planning', 'to_plan']);

/** What a move does to a card that is held. */
export type HeldMove = 'refuse' | 'keep' | 'end';

export function heldMoveFor(move: {
  toStatusKey: string;
  toCategory: string;
  cancels: boolean;
  mover: StatusMover | undefined;
}): HeldMove {
  if (move.cancels) return 'end';
  if (move.toCategory === 'todo' || PLANNING_KEYS.has(move.toStatusKey)) return 'keep';
  switch (move.mover) {
    case 'run':
    case 'person':
    case 'completion':
      return 'end';
    case 'follows':
      return move.toCategory === 'done' ? 'end' : 'keep';
    default:
      return 'refuse';
  }
}

/** A pull request at one commit, as `releaseOldHeads` stores it. */
export function oldHeadOf(pullRequestId: string, headSha: string | null): string {
  return `${pullRequestId}@${headSha ?? ''}`;
}

/**
 * Whether the green on the card's pull requests is still the one from before its hold: every
 * open one is at the commit it had when the hold ended. A new commit, or a pull request
 * linked since, makes all of them count again.
 */
export function isStillOldWork(
  oldHeads: readonly string[],
  openPullRequests: ReadonlyArray<{ id: string; headSha: string | null }>,
): boolean {
  if (oldHeads.length === 0) return false;
  const stored = new Set(oldHeads);
  return openPullRequests.every((pr) => stored.has(oldHeadOf(pr.id, pr.headSha)));
}
