import { NextResponse } from 'next/server';
import { projectErrorResponse } from '@/lib/projects/projectErrorResponse';
import {
  ReleaseTrainCalendarVersionCollisionError,
  ReleaseTrainError,
  ReleaseTrainRepositoryTakenError,
} from './errors';

// The one typed-error → HTTP mapping of the release-trains routes (Story MOTIR-7138 ·
// MOTIR-13853), as `lib/savedFilters/errorResponse.ts` is for its own. Null for an error
// the route should rethrow.
//
// The body carries the refusal's VALUES beside its code, because the room words every
// refusal in the reader's own language and never shows `error`.

/** The codes that are not a 422, which is a value the service cannot accept. */
const STATUS: Record<string, number> = {
  // A project that is not live has no trains to find.
  PROJECT_NOT_LIVE: 404,
  RELEASE_TRAIN_NOT_FOUND: 404,
  // These conflict with rows already stored.
  RELEASE_TRAIN_REPOSITORY_TAKEN: 409,
  RELEASE_TRAIN_ARCHIVE_BLOCKED: 409,
  RELEASE_TRAIN_DUPLICATE_RELEASE_DATE: 409,
};

function valuesOf(err: ReleaseTrainError): Record<string, string> {
  if (err instanceof ReleaseTrainRepositoryTakenError) {
    return { repository: err.repository.name, train: err.train.name };
  }
  if (err instanceof ReleaseTrainCalendarVersionCollisionError) {
    const { version, firstDate, secondDate } = err;
    return { version, firstDate, secondDate };
  }
  return {};
}

export function releaseTrainErrorResponse(err: unknown): NextResponse | null {
  if (err instanceof ReleaseTrainError) {
    return NextResponse.json(
      { error: err.message, code: err.code, ...valuesOf(err) },
      { status: STATUS[err.code] ?? 422 },
    );
  }
  return projectErrorResponse(err);
}
