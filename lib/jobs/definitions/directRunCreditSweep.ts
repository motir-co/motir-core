import { defineJob } from '../defineJob';
import { SUB_HOURLY_CADENCE } from '../schedules';

// THE RUN-CREDIT SWEEP of directly built apps (Story MOTIR-8367 · MOTIR-13657).
//
// `system.direct-run-credit-sweep` lists every run whose credits are not fixed yet and takes
// one reading of each through `directRunCreditSweepService`, in a step of its own: a run still
// going gets a fresh figure, and an ended one whose reading failed gets its last. A failed run
// is ANSWERED in its step, not thrown, so the rest of the pass goes on and the next fire reads
// it again.

/** Every 5 minutes: the one sub-hourly cadence, so a live figure moves while a run goes. */
export const DIRECT_RUN_CREDIT_SWEEP_CRON = SUB_HOURLY_CADENCE;

export const directRunCreditSweep = defineJob(
  {
    id: 'system.direct-run-credit-sweep',
    cron: DIRECT_RUN_CREDIT_SWEEP_CRON,
    // `latest`: a pass reads what holds now, so one covers every fire that was missed.
    catchUp: 'latest',
    retryPolicy: 'idempotent',
  },
  async (ctx, services) => {
    const due = await ctx.step.run('list-direct-runs-for-credit', () =>
      services.directRunCreditSweep.listDue(),
    );
    const result = { selected: due.length, recorded: 0, unchanged: 0, unread: 0, failed: 0 };
    for (const run of due) {
      const { outcome } = await ctx.step.run(`direct-run-credit:${run.generationJobId}`, () =>
        services.directRunCreditSweep.recordOne(run),
      );
      result[outcome] += 1;
    }
    return result;
  },
);
