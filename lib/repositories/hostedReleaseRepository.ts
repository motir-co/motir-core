import {
  Prisma,
  type HostedRelease,
  type HostedReleaseCause,
  type HostedReleaseState,
  type HostingTarget,
} from '@/generated/prisma/client';
import type { HostedReleaseRow } from '@/lib/mappers/hostedApplicationMappers';

// Single-op data access for `hosted_release` — one row per release of a commit
// on a hosted application (Story MOTIR-9797 · MOTIR-10026). Reads and
// writes take a required `tx`: the table is policy-gated, so no read runs
// outside a bound context.

/** Who restored a release (MOTIR-10035) and who asked for it (MOTIR-10103),
 *  for its DTO. */
const RELEASE_PEOPLE = {
  restoredBy: { select: { id: true, name: true } },
  requestedBy: { select: { id: true, name: true } },
} as const;

export interface HostedReleaseInsert {
  workspaceId: string;
  applicationId: string;
  commitSha: string;
  ref: string | null;
  commitSubject: string | null;
  pullRequestNumber: number | null;
  requestedById: string | null;
  cause: HostedReleaseCause;
}

/** The columns a state move may stamp alongside the state. */
export type HostedReleaseStamp = Partial<
  Pick<
    HostedRelease,
    | 'liveAt'
    | 'endedAt'
    | 'failureReason'
    | 'artifactRef'
    | 'providerReleaseId'
    | 'providerRef'
    | 'usageSettledUntil'
    | 'restoredById'
    | 'restoredAt'
  >
>;

/** The facts posting a release's GitHub deployment status reads (MOTIR-10033). */
export interface ReleaseStatusTarget {
  /** The release's own workspace — what the writes that follow bind (MOTIR-10219). */
  workspaceId: string;
  state: HostedReleaseState;
  commitSha: string;
  githubDeploymentId: string | null;
  statusPostedState: string | null;
  projectRepositoryId: string;
  productionAddress: string | null;
}

/** The facts settling a release's usage reads (MOTIR-10034). */
export interface ReleaseUsageTarget {
  /** The release's own workspace — what the usage write binds (MOTIR-10219). */
  workspaceId: string;
  state: HostedReleaseState;
  liveAt: Date | null;
  usageSettledUntil: Date | null;
  providerReleaseId: string | null;
  providerRef: string | null;
  target: HostingTarget;
  projectRepositoryId: string;
}

/**
 * How long a `releasing` row that holds NO lease is left alone. Only a process
 * on the version before leases opens one, and a deploy replaces that process;
 * an hour is well past its longest release (a 15-minute migration and a deploy).
 */
export const UNLEASED_RELEASE_GRACE_SECONDS = 60 * 60;

/**
 * A release whose process is gone (MOTIR-13481): still `releasing`, and its
 * lease has lapsed. Judged on the database's clock, the one that wrote the lease.
 * `created_at` is a UTC timestamp with no zone, so it is given one.
 */
const INTERRUPTED = Prisma.sql`"state" = 'releasing' AND COALESCE(
    "lease_expires_at",
    ("created_at" AT TIME ZONE 'UTC') + make_interval(secs => ${UNLEASED_RELEASE_GRACE_SECONDS}::double precision)
  ) < now()`;

export const hostedReleaseRepository = {
  async create(input: HostedReleaseInsert, tx: Prisma.TransactionClient): Promise<HostedRelease> {
    return tx.hostedRelease.create({ data: input, include: RELEASE_PEOPLE });
  },

  async findById(id: string, tx: Prisma.TransactionClient): Promise<HostedReleaseRow | null> {
    return tx.hostedRelease.findUnique({ where: { id }, include: RELEASE_PEOPLE });
  },

  /**
   * Move a release `from` → `to`, ONE conditional statement: it matches only
   * while the row is still in `from`, so a release that moved under the caller
   * changes nothing and the count is 0. Never a read-then-write.
   */
  async transitionState(
    id: string,
    from: HostedReleaseState,
    to: HostedReleaseState,
    stamp: HostedReleaseStamp,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const { count } = await tx.hostedRelease.updateMany({
      where: { id, state: from },
      data: { ...stamp, state: to },
    });
    return count;
  },

  /** The application's release still in `building` or `releasing`, if any —
   *  the one a new release must wait for (MOTIR-10030). */
  async findInFlightByApplication(
    applicationId: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedRelease | null> {
    return tx.hostedRelease.findFirst({
      where: { applicationId, state: { in: ['building', 'releasing'] } },
      orderBy: { createdAt: 'desc' },
    });
  },

  /**
   * Bound the renewal the caller's transaction is about to run, on the SERVER. A
   * client whose connection dropped cannot end its own transaction, and the row
   * lock it left would block the release's go-live and its settle until TCP gave
   * up. Both settings are local to the transaction. `idleMs` ends the CONNECTION,
   * so it must exceed Prisma's own transaction timeout: a client that is merely
   * slow then rolls back first.
   */
  async boundLeaseRenewal(
    { statementMs, idleMs }: { statementMs: number; idleMs: number },
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.$executeRaw`
      SELECT set_config('statement_timeout', ${String(statementMs)}, true),
             set_config('idle_in_transaction_session_timeout', ${String(idleMs)}, true)`;
  },

  /**
   * Hold the release for `leaseMs` from now, on the database's clock — ONE
   * conditional statement matching only while it is `releasing`, so a release
   * already settled is never held again. Returns the count written (0 or 1).
   */
  async renewLease(id: string, leaseMs: number, tx: Prisma.TransactionClient): Promise<number> {
    return tx.$executeRaw`
      UPDATE "hosted_release"
         SET "lease_expires_at" = clock_timestamp() + make_interval(secs => ${leaseMs / 1000}::double precision),
             "updated_at" = (now() AT TIME ZONE 'UTC')
       WHERE "id" = ${id}
         AND "state" = 'releasing'`;
  },

  /**
   * The application's interrupted releases, their rows LOCKED for the caller to
   * settle. A renewal takes the same row lock, so a release cannot be renewed
   * between this read and the settle. `SKIP LOCKED`: a row someone else holds is
   * being renewed, ended or settled right now, and waiting for it could deadlock
   * with a go-live, which locks the release before the application.
   */
  async lockInterruptedByApplication(
    applicationId: string,
    tx: Prisma.TransactionClient,
  ): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "hosted_release"
       WHERE "application_id" = ${applicationId} AND ${INTERRUPTED}
         FOR UPDATE SKIP LOCKED`;
    return rows.map((row) => row.id);
  },

  /** The applications with an interrupted release, across every workspace — the
   *  sweep's bounded read (MOTIR-13481). */
  async listApplicationsWithInterrupted(
    limit: number,
    tx: Prisma.TransactionClient,
  ): Promise<string[]> {
    const rows = await tx.$queryRaw<{ application_id: string }[]>`
      SELECT DISTINCT "application_id" FROM "hosted_release"
       WHERE ${INTERRUPTED}
       LIMIT ${limit}`;
    return rows.map((row) => row.application_id);
  },

  /** The application's releases, newest first. */
  async listByApplication(
    applicationId: string,
    take: number,
    tx: Prisma.TransactionClient,
  ): Promise<HostedReleaseRow[]> {
    return tx.hostedRelease.findMany({
      where: { applicationId },
      include: RELEASE_PEOPLE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
    });
  },

  /**
   * Serialize the posting of ONE release's GitHub deployment status
   * (MOTIR-10033): a transaction-scoped advisory lock, released when `tx` ends.
   */
  async lockStatusPost(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hosted-release-status:${id}`}, 0))`;
  },

  /** What posting the release's deployment status reads: its state, commit,
   *  stored handle and its application's repository and address. */
  async findStatusTarget(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<ReleaseStatusTarget | null> {
    const row = await tx.hostedRelease.findUnique({
      where: { id },
      select: {
        workspaceId: true,
        state: true,
        commitSha: true,
        githubDeploymentId: true,
        statusPostedState: true,
        application: { select: { projectRepositoryId: true, productionAddress: true } },
      },
    });
    if (!row) return null;
    return {
      workspaceId: row.workspaceId,
      state: row.state,
      commitSha: row.commitSha,
      githubDeploymentId: row.githubDeploymentId,
      statusPostedState: row.statusPostedState,
      projectRepositoryId: row.application.projectRepositoryId,
      productionAddress: row.application.productionAddress,
    };
  },

  /** Store the release's GitHub deployment id — only while none is stored, so
   *  the first handle wins. Returns the count written (0 or 1). */
  async setDeploymentHandle(
    id: string,
    handle: { githubDeploymentId: string },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const { count } = await tx.hostedRelease.updateMany({
      where: { id, githubDeploymentId: null },
      data: { githubDeploymentId: handle.githubDeploymentId },
    });
    return count;
  },

  /** Record the last deployment status posted, conditional on the one the
   *  poster read (`from`, null for none). Returns the count written. */
  async markStatusPosted(
    id: string,
    move: { from: string | null; to: string },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const { count } = await tx.hostedRelease.updateMany({
      where: { id, statusPostedState: move.from },
      data: { statusPostedState: move.to },
    });
    return count;
  },

  /** The release's workspace, or null when the release is gone. */
  async findWorkspaceId(id: string, tx: Prisma.TransactionClient): Promise<string | null> {
    const row = await tx.hostedRelease.findUnique({ where: { id }, select: { workspaceId: true } });
    return row?.workspaceId ?? null;
  },

  /** What settling a release's usage reads (MOTIR-10034): the release's own
   *  window and handle columns, and its application's target and repository. */
  /** The application a release belongs to (MOTIR-12108), or null. */
  async findApplicationId(id: string, tx: Prisma.TransactionClient): Promise<string | null> {
    const row = await tx.hostedRelease.findUnique({
      where: { id },
      select: { applicationId: true },
    });
    return row?.applicationId ?? null;
  },

  async findUsageTarget(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<ReleaseUsageTarget | null> {
    const row = await tx.hostedRelease.findUnique({
      where: { id },
      select: {
        workspaceId: true,
        state: true,
        liveAt: true,
        usageSettledUntil: true,
        providerReleaseId: true,
        providerRef: true,
        application: { select: { target: true, projectRepositoryId: true } },
      },
    });
    if (!row) return null;
    const { application, ...release } = row;
    return {
      ...release,
      target: application.target,
      projectRepositoryId: application.projectRepositoryId,
    };
  },

  /**
   * Add one settled window to the release's usage, ONE conditional statement:
   * it matches only while `usage_settled_until` is still what the settler read
   * (`expectedSettledUntil`, null the first time), so two settles of one window
   * add it once. Returns whether the row changed.
   */
  async addSettledUsage(
    id: string,
    window: { expectedSettledUntil: Date | null; seconds: number; settledUntil: Date },
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    // Raw, because a never-settled release's `usage_seconds` is NULL and an
    // ORM increment of NULL stays NULL.
    const changed = await tx.$executeRaw`
      UPDATE "hosted_release"
         SET "usage_seconds" = COALESCE("usage_seconds", 0) + ${window.seconds}::int,
             "usage_settled_until" = ${window.settledUntil}::timestamptz,
             "updated_at" = now()
       WHERE "id" = ${id}
         AND "usage_settled_until" IS NOT DISTINCT FROM ${window.expectedSettledUntil}::timestamptz`;
    return changed === 1;
  },

  /** One page of the application's releases, newest first, after the
   *  `(createdAt, id)` position `after` (MOTIR-10036). */
  async listPageByApplication(
    applicationId: string,
    page: { after: { createdAt: Date; id: string } | null; take: number },
    tx: Prisma.TransactionClient,
  ): Promise<HostedReleaseRow[]> {
    const { after, take } = page;
    return tx.hostedRelease.findMany({
      where: {
        applicationId,
        ...(after
          ? {
              OR: [
                { createdAt: { lt: after.createdAt } },
                { createdAt: after.createdAt, id: { lt: after.id } },
              ],
            }
          : {}),
      },
      include: RELEASE_PEOPLE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
    });
  },
};
