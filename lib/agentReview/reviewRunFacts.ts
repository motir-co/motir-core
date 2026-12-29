import { dispatchRunLabel } from '@/lib/howToTest/author';
import type { ReviewRunFactsDTO } from '@/lib/dto/reviewState';

/** The columns of a review run its readers are told about. */
export interface ReviewRunFactsRow {
  dispatchRunId: string;
  origin: ReviewRunFactsDTO['origin'];
  startedAt: Date;
  createdById: string | null;
  agentName: string | null;
}

/**
 * WHAT IS REVIEWING, as every surface names it (MOTIR-11948): the run's label, when it
 * started, the agent it runs in and whether the reader started it. One mapping, so the review
 * part and a *Reviewing* row on Waiting on you (MOTIR-13763) describe one run the same way.
 */
export function toReviewRunFacts(row: ReviewRunFactsRow, viewerId: string): ReviewRunFactsDTO {
  return {
    dispatchRunId: row.dispatchRunId,
    origin: row.origin,
    label: dispatchRunLabel('review', row.startedAt),
    startedAt: row.startedAt.toISOString(),
    agentName: row.agentName,
    byViewer: row.createdById !== null && row.createdById === viewerId,
  };
}
