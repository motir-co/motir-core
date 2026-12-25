import { defineJob } from '../defineJob';

/**
 * THE INTERRUPTED-RELEASE SWEEP (Bug MOTIR-13481).
 *
 * A production release whose process stopped part way is settled to `failed`.
 * The next release of the application settles it too, so this is not what
 * unblocks a release: it is what stops the row reading as in progress when
 * nobody releases again. The decision is all in `hostedReleaseLeaseService`.
 *
 * Worst case before the row is settled: the 90-second lease plus the gap to the
 * next tick, about 6.5 minutes.
 */
export const HOSTED_RELEASE_SWEEP_CRON = '*/5 * * * *';

export const hostedReleaseSweep = defineJob(
  {
    id: 'system.hosted-release-sweep',
    cron: HOSTED_RELEASE_SWEEP_CRON,
    // `latest`: one pass sees every lapsed lease the missed ones would have.
    catchUp: 'latest',
    // A settled release stops matching, so a pass run again settles nothing twice.
    retryPolicy: 'idempotent',
  },
  (ctx, services) =>
    ctx.step.run('hosted-release-sweep', () => services.hostedReleaseLease.sweepInterrupted()),
);
