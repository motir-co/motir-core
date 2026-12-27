import { InvalidAppsCursorError } from '@/lib/hosting/errors';

// The opaque cursor for the Apps room's list of running built apps (Story
// MOTIR-13080 · MOTIR-13358): a base64url JSON tuple `(createdAt, id)`, the codec
// the production release history uses (`releaseCursor.ts`). Both halves are
// load-bearing — `createdAt` is the sort key and `id` the tiebreak, because two
// build records created in the same millisecond tie and an unbroken tie makes a
// page boundary skip or repeat one.

export interface AppsCursor {
  /** ISO 8601 — the creation time of the last app on the previous page. */
  createdAt: string;
  /** That app's build record id. */
  id: string;
}

/** Encode a `(createdAt, id)` position into the opaque page token. */
export function encodeAppsCursor(cursor: AppsCursor): string {
  return Buffer.from(JSON.stringify([cursor.createdAt, cursor.id]), 'utf8').toString('base64url');
}

/**
 * Decode the opaque token back to its position, validating every field, so a
 * hand-edited token is refused instead of reaching the query as `Invalid Date`.
 */
export function decodeAppsCursor(raw: string): AppsCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidAppsCursorError();
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) throw new InvalidAppsCursorError();
  const [createdAt, id] = parsed as [unknown, unknown];
  if (typeof createdAt !== 'string' || Number.isNaN(new Date(createdAt).getTime())) {
    throw new InvalidAppsCursorError();
  }
  if (typeof id !== 'string' || id.length === 0) throw new InvalidAppsCursorError();
  return { createdAt, id };
}
