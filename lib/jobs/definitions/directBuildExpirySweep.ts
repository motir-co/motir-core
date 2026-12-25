import { defineJob } from '../defineJob';

// THE EXPIRY SWEEP of directly built apps (Story MOTIR-8365 · MOTIR-13397).
//
// `system.direct-build-expiry-sweep` lists the build records whose expiry has passed and
// takes each app down through `directBuildExpirySweepService`, in a step of its own. A failed
// release is ANSWERED in its step, not thrown: its record stays due, the rest of the run goes
// on, and the next fire finishes it from the step that failed.

/** Every 5 minutes — the one sub-hourly cadence (`SUB_HOURLY_CADENCE`,
 *  `lib/jobs/schedules.ts`), so an app is taken down within minutes of its expiry. */
export const DIRECT_BUILD_EXPIRY_SWEEP_CRON = '*/5 * * * *';

export const directBuildExpirySweep = defineJob(
  {
    id: 'system.direct-build-expiry-sweep',
    cron: DIRECT_BUILD_EXPIRY_SWEEP_CRON,
    // `latest`: the predicate is "the expiry has passed now", so one pass after the worker
    // returns covers every fire it missed.
    catchUp: 'latest',
    retryPolicy: 'idempotent',
  },
  async (ctx, services) => {
    const due = await ctx.step.run('list-direct-builds-due', () =>
      services.directBuildExpirySweep.listDue(),
    );
    let released = 0;
    let failed = 0;
    for (const record of due) {
      const { outcome } = await ctx.step.run(`direct-build-expiry:${record.recordId}`, () =>
        services.directBuildExpirySweep.tryReleaseOne(record),
      );
      if (outcome === 'released') released += 1;
      if (outcome === 'failed') failed += 1;
    }
    return { selected: due.length, released, failed };
  },
);
