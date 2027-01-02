import { NextResponse } from 'next/server';
import { projectErrorResponse } from '@/lib/projects/projectErrorResponse';
import { WorkItemNotFoundError } from '@/lib/workItems/errors';
import {
  ProjectNotLiveError,
  ReleaseAlreadyReleasedError,
  ReleaseCardDoneError,
  ReleaseDateInvalidError,
  ReleaseHasCardsError,
  ReleaseMoveUnconfirmedError,
  ReleaseNotFoundError,
  ReleaseNotOpenError,
  ReleaseVersionRequiredError,
  ReleaseVersionTakenError,
  ReleaseVersionTooLongError,
} from './errors';

/**
 * The refusals of a release → HTTP, for both releases routes (Story MOTIR-7138 ·
 * MOTIR-13853). Null for anything else, which the route rethrows: a 500 carries none of
 * these codes, and that is how the page tells a failure it may retry from a refusal.
 *
 *   404  what the person may not know of or is not there: no such project, release or
 *        card, and a developing project, which has no releases for anyone
 *   409  a clash with what is stored
 *   422  a value that can't be accepted
 */
export function releaseErrorResponse(err: unknown): NextResponse | null {
  const refuse = (error: Error & { code: string }, status: number, more: object = {}) =>
    NextResponse.json({ error: error.message, code: error.code, ...more }, { status });

  if (err instanceof ProjectNotLiveError) return refuse(err, 404);
  if (err instanceof ReleaseNotFoundError) return refuse(err, 404, { releaseId: err.release });
  if (err instanceof ReleaseHasCardsError) return refuse(err, 409, { cardCount: err.cardCount });
  if (err instanceof WorkItemNotFoundError) {
    return refuse(err, 404, { cardId: err.idOrIdentifier });
  }
  if (err instanceof ReleaseAlreadyReleasedError) return refuse(err, 409);
  if (err instanceof ReleaseVersionTakenError) return refuse(err, 409, { version: err.version });
  // Putting cards into a release (MOTIR-13913).
  if (err instanceof ReleaseNotOpenError) {
    return refuse(err, 409, { nextOpenRelease: err.nextOpenRelease });
  }
  if (err instanceof ReleaseCardDoneError) return refuse(err, 409, { cards: err.cards });
  if (err instanceof ReleaseMoveUnconfirmedError) return refuse(err, 409, { review: err.review });
  if (
    err instanceof ReleaseVersionRequiredError ||
    err instanceof ReleaseVersionTooLongError ||
    err instanceof ReleaseDateInvalidError
  ) {
    return refuse(err, 422);
  }
  return projectErrorResponse(err);
}
