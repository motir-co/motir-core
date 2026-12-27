import { adminDb } from './adminDb';

/**
 * How many backends of THIS worker's database are waiting on a lock right now —
 * on an advisory lock only, when `event` is `'advisory'`.
 *
 * ⚠️ THE DATABASE FILTER IS THE POINT (MOTIR-13608). `pg_locks` and
 * `pg_stat_activity` cover the whole Postgres SERVER, and every Vitest worker has
 * a database of its own on the same one (`parallelDb.ts`). A poll without the
 * filter is satisfied by another worker's lock, so the race it was meant to drive
 * is never driven. `pg_locks.database` cannot carry the filter either: it is NULL
 * for a row-lock wait, which waits on a transaction id.
 *
 * This answers "is somebody WAITING". To learn that a holder HAS its lock, have the
 * holder signal from inside its own critical section instead of polling for it.
 */
export async function lockWaiters(event?: 'advisory'): Promise<number> {
  const rows = await adminDb.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_stat_activity
     WHERE datname = current_database()
       AND wait_event_type = 'Lock'
       AND (${event ?? null}::text IS NULL OR wait_event = ${event ?? null}::text)
  `;
  return rows[0]!.n;
}
