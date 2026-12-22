// Typed errors for the code-graph source door (MOTIR-12694), which
// `app/api/code-graph/source/[token]/route.ts` maps to status codes.
//
// ⚠️ NO MESSAGE CARRIES THE TOKEN OR THE HOST'S LINK. Both are bearer secrets.

/**
 * The door does not open: the token is malformed, forged or expired, or the host
 * has no archive at the commit it names. One class, and one 404, for all of them —
 * the caller (the code graph's fetcher) needs only "this source is not there",
 * and a door that told a stranger which tokens are real but expired would be
 * answering a question nobody legitimate asks.
 */
export class CodeGraphSourceNotFoundError extends Error {
  /** Why, for the server's own log line. Never sent to the caller. */
  readonly reason: string;

  constructor(reason: string) {
    super(`the code-graph source is not available (${reason})`);
    this.name = 'CodeGraphSourceNotFoundError';
    this.reason = reason;
  }
}

/**
 * The host could not be asked: it timed out, could not be reached, answered a
 * server error or broke its redirect contract. RETRYABLE — the token is good.
 */
export class CodeGraphSourceUnavailableError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`the code-graph source host is unavailable (${reason})`);
    this.name = 'CodeGraphSourceUnavailableError';
    this.reason = reason;
  }
}

/**
 * A first-index resume named a repository that is not in the project's set
 * (MOTIR-12758). The Code page draws Resume only on the project's own rows, so this
 * is a crafted or stale call; the action answers it as nothing to resume.
 */
export class CodeGraphResumeRepoNotInProjectError extends Error {
  constructor(readonly repoRef: string) {
    super(`the repository ${repoRef} is not in this project's set`);
    this.name = 'CodeGraphResumeRepoNotInProjectError';
  }
}

/**
 * A skipped-folders read or change named a repository that is not in the project's set
 * (MOTIR-13140). The Code page draws the control only on the project's own rows, so
 * this is a crafted or stale call; the action answers it as the repository not being
 * the code graph's.
 */
export class SkippedFoldersRepoNotInProjectError extends Error {
  constructor(readonly repoRef: string) {
    super(`the repository ${repoRef} is not in this project's set`);
    this.name = 'SkippedFoldersRepoNotInProjectError';
  }
}
