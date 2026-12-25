import type { HostedApplicationState, Prisma } from '@/generated/prisma/client';
import { ApplicationReleaseInProgressError } from '@/lib/hosting/errors';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import {
  hostedApplicationRepository,
  type HostedApplicationStateFields,
} from '@/lib/repositories/hostedApplicationRepository';

// AN EXPIRY RELEASE AND A TAKEOVER NEVER HOLD ONE APPLICATION TOGETHER (MOTIR-13526).
//
// The expiry sweep takes a directly built app down for good: its key, its running release
// and its database. A takeover moves the application out of Motir and keeps a final export
// of that database. Each is told the other holds the application by one fact:
//
//   - a release holds it from the instant its build record is marked `releaseStartedAt`
//     until the record is marked `expiredAt`;
//   - a takeover holds it while the application reads `handing_over` or `grace`.
//
// Reading the other side's fact and then writing one's own is not enough: two transactions
// can each read "free" and both write. So BOTH sides lock the application's row first, in
// the transaction that makes their claim, and read the other side's fact under that lock.
// Whichever commits first is seen by the other, and exactly one of them claims.
//
// Both methods run in the CALLER's transaction, which must have the application's workspace
// bound: `build_record` answers no rows without it.

/** The states in which a takeover holds the application. */
export const TAKEOVER_STATES: readonly HostedApplicationState[] = ['handing_over', 'grace'];

/** The application a takeover asks for, as far as this rule reads it. */
export interface TakeoverSubject {
  id: string;
  projectRepositoryId: string;
}

export type TakeoverMove = 'moved' | 'unmoved' | 'release_in_progress';

export const takeoverReleaseExclusionService = {
  /**
   * THE RELEASE'S SIDE. Lock the application and say whether a takeover holds it. The
   * caller marks its release begun in the same transaction only on `false`, and that mark
   * is then what refuses every takeover. An application that is gone holds nothing.
   */
  async lockAndCheckTakeover(
    applicationId: string,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const state = await hostedApplicationRepository.lockState(applicationId, tx);
    return state !== null && TAKEOVER_STATES.includes(state);
  },

  /**
   * THE TAKEOVER'S SIDE. Move the application's state for a takeover, ONLY while it is in
   * `from`, as `setStateIfIn` does, and never out of `live` while a release holds it.
   *
   * Only a move out of `live` asks: an application a takeover already holds stays the
   * takeover's to move on, whatever its build record says.
   */
  async tryMove(
    app: TakeoverSubject,
    from: readonly HostedApplicationState[],
    to: HostedApplicationState,
    fields: HostedApplicationStateFields,
    tx: Prisma.TransactionClient,
  ): Promise<TakeoverMove> {
    const state = await hostedApplicationRepository.lockState(app.id, tx);
    if (state === 'live' && from.includes('live')) {
      const release = await buildRecordRepository.findReleaseInProgressByRepositoryId(
        app.projectRepositoryId,
        tx,
      );
      if (release) return 'release_in_progress';
    }
    const moved = await hostedApplicationRepository.setStateIfIn(app.id, from, to, fields, tx);
    return moved ? 'moved' : 'unmoved';
  },

  /**
   * `tryMove` for a caller that has nothing to do but stop. Answers whether it wrote.
   *
   * @throws ApplicationReleaseInProgressError — a release holds the application; nothing
   *   was written.
   */
  async move(
    app: TakeoverSubject,
    from: readonly HostedApplicationState[],
    to: HostedApplicationState,
    fields: HostedApplicationStateFields,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const result = await takeoverReleaseExclusionService.tryMove(app, from, to, fields, tx);
    if (result === 'release_in_progress') throw new ApplicationReleaseInProgressError(app.id);
    return result === 'moved';
  },

  /**
   * Refuse before any outward call when a release already holds a `live` application. A
   * first line only: `move` is what decides, under the lock.
   *
   * @throws ApplicationReleaseInProgressError
   */
  async assertNotInRelease(app: TakeoverSubject, tx: Prisma.TransactionClient): Promise<void> {
    const release = await buildRecordRepository.findReleaseInProgressByRepositoryId(
      app.projectRepositoryId,
      tx,
    );
    if (release) throw new ApplicationReleaseInProgressError(app.id);
  },
};
