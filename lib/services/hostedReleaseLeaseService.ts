import type { Prisma } from '@/generated/prisma/client';
import { ReleaseInProgressError, ReleaseLeaseLostError } from '@/lib/hosting/errors';
import { hostedReleaseRepository } from '@/lib/repositories/hostedReleaseRepository';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';

// WHO IS RUNNING A RELEASE (Bug MOTIR-13481). A release is committed as
// `releasing` before its migration and deploy run, and only the process running
// it moves it on. When that process stops part way — a crash, or a worker deploy
// whose drain is shorter than a migration — nothing else did, and the row refused
// every later release of the application for good.
//
// So the running process HOLDS the release: it renews a lease for as long as it
// runs, however long that is. A lapsed lease means the process is gone, and the
// release is settled to `failed`:
//   * by the next release, rollback or idle-policy change of the application,
//     which settles it under the application's lock and then goes ahead
//     (`refuseInFlight`);
//   * by the sweep (`system.hosted-release-sweep`), so the row does not keep
//     reading as in progress when nobody releases again.
//
// ⚠️ AGE NEVER SETTLES A RELEASE THAT HOLDS A LEASE. A 15-minute migration is as
// alive as a 5-second one; only a missed heartbeat tells them from a dead one.
//
// ⚠️ A LEASE IS NOT A LOCK. A process cut off from the database for longer than
// the lease is still running when it is settled. `assertHeld` is what stops it:
// the release path asks right before the migration and right before the deploy,
// and going live is conditional on the row still being `releasing`.

/** How long one renewal holds a release. Shorter than the total wait of the jobs
 *  that retry while a release is in flight (`CONFIG_REDEPLOY_*`, two minutes, is
 *  the tighter), so a job run again after its worker stopped outlasts the
 *  release its first run left behind. */
export const RELEASE_LEASE_MS = 90_000;

/** The heartbeat: three missed beats still leave the release held. */
export const RELEASE_LEASE_RENEW_MS = 20_000;

/** How long one renewal may take before it counts as missed. A connection that
 *  dropped without a reset never answers, so without this bound one such renewal
 *  would stop every later beat. Well under the beat, so the next one runs on
 *  another connection. */
export const RELEASE_LEASE_RENEW_DEADLINE_MS = 5_000;

/** When the server ends a renewal whose client went away. Longer than Prisma's
 *  5-second transaction timeout, so a client that is only slow ends its own. */
export const RELEASE_LEASE_ABANDONED_MS = 10_000;

/** The `failure_reason` of a release whose process stopped. */
export const RELEASE_INTERRUPTED_REASON = 'interrupted: the process running the release stopped';

/** How many applications one sweep settles; the rest wait for the next. */
export const RELEASE_SWEEP_BATCH = 100;

export interface ReleaseLeaseTimings {
  leaseMs: number;
  renewMs: number;
  deadlineMs: number;
}

const DEFAULT_TIMINGS: ReleaseLeaseTimings = {
  leaseMs: RELEASE_LEASE_MS,
  renewMs: RELEASE_LEASE_RENEW_MS,
  deadlineMs: RELEASE_LEASE_RENEW_DEADLINE_MS,
};

/** A renewal that did not answer in time. */
class LeaseRenewalTimeoutError extends Error {
  override readonly name = 'LeaseRenewalTimeoutError';
}

/** `work`, or a `LeaseRenewalTimeoutError` once `ms` have passed. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new LeaseRenewalTimeoutError()), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export interface HeldRelease {
  /** Renew now, or throw: `ReleaseLeaseLostError` when the release was settled,
   *  or the renewal's own error when it failed or did not answer in time. */
  assertHeld(): Promise<void>;
  /** Stop the heartbeat, waiting for a renewal already on the wire, at most
   *  until its deadline. */
  stop(): Promise<void>;
}

/** The first hold, in the transaction that opens the release, so no committed
 *  `releasing` row is without one. The workspace is already bound there. */
async function takeLease(
  releaseId: string,
  tx: Prisma.TransactionClient,
  timings: ReleaseLeaseTimings = DEFAULT_TIMINGS,
): Promise<void> {
  await hostedReleaseRepository.renewLease(releaseId, timings.leaseMs, tx);
}

/** Keep holding a release this process opened until `stop`. */
function holdRelease(
  release: { id: string; workspaceId: string },
  timings: ReleaseLeaseTimings = DEFAULT_TIMINGS,
): HeldRelease {
  const renew = () =>
    withDeadline(
      withWorkspaceServiceContext(release.workspaceId, async (tx) => {
        await hostedReleaseRepository.boundLeaseRenewal(
          { statementMs: timings.deadlineMs, idleMs: RELEASE_LEASE_ABANDONED_MS },
          tx,
        );
        return hostedReleaseRepository.renewLease(release.id, timings.leaseMs, tx);
      }),
      timings.deadlineMs,
    );
  // One renewal at a time, up to its deadline; the next beat then tries again.
  let renewing: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (renewing) return;
    renewing = renew()
      .then(() => undefined)
      .catch((error: unknown) => {
        // Not fatal: the next beat tries again, and `assertHeld` decides.
        console.warn('[hostedReleaseLease] renewing a release failed', {
          releaseId: release.id,
          error: error instanceof Error ? error.name : 'UNKNOWN',
        });
      })
      .finally(() => {
        renewing = null;
      });
  }, timings.renewMs);
  // A heartbeat never keeps a process alive that has nothing else to do.
  timer.unref();

  return {
    async assertHeld() {
      if ((await renew()) === 0) throw new ReleaseLeaseLostError(release.id);
    },
    async stop() {
      clearInterval(timer);
      await renewing;
    },
  };
}

/** Settle the application's interrupted releases to `failed`. The application's
 *  pointers are untouched: a release that never went live is neither. */
async function settleInterrupted(
  applicationId: string,
  tx: Prisma.TransactionClient,
): Promise<number> {
  const ids = await hostedReleaseRepository.lockInterruptedByApplication(applicationId, tx);
  for (const id of ids) {
    await hostedApplicationService.transitionRelease(
      id,
      'releasing',
      'failed',
      { failureReason: RELEASE_INTERRUPTED_REASON },
      tx,
    );
  }
  return ids.length;
}

/**
 * The one gate every change of what production runs passes, under the
 * application row's lock: an interrupted release is settled, and one still in
 * flight refuses the caller with `ReleaseInProgressError`.
 */
async function refuseInFlight(applicationId: string, tx: Prisma.TransactionClient): Promise<void> {
  await settleInterrupted(applicationId, tx);
  const inFlight = await hostedReleaseRepository.findInFlightByApplication(applicationId, tx);
  if (inFlight) throw new ReleaseInProgressError(applicationId, inFlight.id, inFlight.state);
}

export interface SweepInterruptedReleasesResult {
  settled: number;
  /** Applications whose settle threw; the next sweep finds them again. */
  failed: number;
}

/** Settle every interrupted release, each application in its own transaction so
 *  one that fails does not hold up the rest. */
async function sweepInterrupted(): Promise<SweepInterruptedReleasesResult> {
  const applicationIds = await withSystemContext((tx) =>
    hostedReleaseRepository.listApplicationsWithInterrupted(RELEASE_SWEEP_BATCH, tx),
  );
  const result: SweepInterruptedReleasesResult = { settled: 0, failed: 0 };
  for (const applicationId of applicationIds) {
    try {
      result.settled += await withSystemContext((tx) => settleInterrupted(applicationId, tx));
    } catch (error) {
      result.failed += 1;
      console.error('[hostedReleaseLease] settling an interrupted release failed', {
        applicationId,
        error,
      });
    }
  }
  return result;
}

export const hostedReleaseLeaseService = {
  takeLease,
  holdRelease,
  refuseInFlight,
  sweepInterrupted,
};
