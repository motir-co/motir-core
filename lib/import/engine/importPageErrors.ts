// What a source page's per-issue errors MEAN (MOTIR-13865) — pure, and shared by
// the dry-run preview and the real run, so the two cannot disagree about which
// issues are missing.
//
// A connector reports two different things in `page.errors`. One is an issue it
// could not give at all (a Jira issue that failed to map). The other is a note on
// an issue it DID give (a CSV row with no title, a GitHub issue whose comments
// were unavailable): that issue is in `page.issues` and is imported like any
// other. Only the first is a failure.

import type { SourceIssueError, SourceIssuePage } from '../connectors/types';
import type { ImportPlanRow } from './types';

export interface PageErrors {
  /** Issues the source could not give. They are not in the page's `issues`. */
  unread: SourceIssueError[];
  /** Notes on issues that did arrive, by external id. */
  notes: Map<string, SourceIssueError[]>;
}

export function splitPageErrors(page: Pick<SourceIssuePage, 'issues' | 'errors'>): PageErrors {
  const arrived = new Set(page.issues.map((issue) => issue.externalId));
  const unread: SourceIssueError[] = [];
  const notes = new Map<string, SourceIssueError[]>();
  for (const error of page.errors) {
    if (error.externalId === null || !arrived.has(error.externalId)) {
      unread.push(error);
      continue;
    }
    notes.set(error.externalId, [...(notes.get(error.externalId) ?? []), error]);
  }
  return { unread, notes };
}

/** The notes on one issue that arrived which say it is incomplete in Motir. Comments
 *  are imported once, so a source refusing them on a later run takes nothing away
 *  from an issue that already has them (MOTIR-13902). */
export function incompleteNotes(
  notes: SourceIssueError[] | undefined,
  row: Pick<ImportPlanRow, 'plan' | 'commentsMissing'>,
): string[] {
  const lacksComments = row.plan === 'create' || row.commentsMissing;
  return (notes ?? [])
    .filter((note) => note.about !== 'comments' || lacksComments)
    .map((note) => note.message);
}
