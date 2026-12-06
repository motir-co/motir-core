// THE DATABASE POOL'S MAXIMUM, FROM CONFIGURATION (MOTIR-12612).
//
// `DATABASE_POOL_MAX` pins how many connections the pool `lib/db.ts` builds may
// hold. The web, the worker and the relay all build their pool there, so one
// setting covers all three. motir-infra sends it per service so every dev
// ceiling fits its database twice over (a deploy runs old and new tasks side by
// side): 20 for the pool plus 3 for auth and the other clients gives 23 a task
// for web and worker; the relay holds about 20.
//
// Unset, empty or whitespace-only means "not configured": the pool is built as
// before and holds pg's own default of 10. An empty value counts as unset because
// a task definition can easily send one.
//
// Anything else must be a whole number from 1 to 100, written as digits only.
// 100 is Postgres's stock connection limit, so no per-process pool above it is
// ever useful. The check is a strict digits match on the trimmed string, not a
// numeric coercion: `Number()` and `parseInt` accept `1e1`, `2.5` or
// `20 connections` in one shape or another, and a pool size is never one of
// those. A refused value throws, so a misconfigured task fails at start with the
// setting and the value named instead of running on a pool size nobody chose.

export const DATABASE_POOL_MAX_SETTING = 'DATABASE_POOL_MAX';
export const DATABASE_POOL_MAX_MIN = 1;
export const DATABASE_POOL_MAX_MAX = 100;

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The configured pool maximum, or undefined when `DATABASE_POOL_MAX` is unset,
 * empty or whitespace-only. Throws on any value that is not a whole number from
 * 1 to 100.
 */
export function readDatabasePoolMax(env: Env): number | undefined {
  const raw = env[DATABASE_POOL_MAX_SETTING];
  const value = raw?.trim();
  if (!value) return undefined;
  const max = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (max >= DATABASE_POOL_MAX_MIN && max <= DATABASE_POOL_MAX_MAX) return max;
  throw new Error(
    `${DATABASE_POOL_MAX_SETTING} must be a whole number from ${DATABASE_POOL_MAX_MIN} to ` +
      `${DATABASE_POOL_MAX_MAX}; got ${JSON.stringify(raw)}. Unset it to keep pg's default of 10.`,
  );
}
