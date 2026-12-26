import { defineJob } from '../defineJob';
import { SUB_HOURLY_CADENCE } from '../schedules';

// THE BUDGET SWEEP of directly built apps (Story MOTIR-13447 · MOTIR-13556).
//
// `system.direct-build-budget-sweep` lists the live build records that hold a gateway key and
// re-applies the budget rule to each through `directBuildBudgetSweepService`, in a step of its
// own: where the builder's organisation holds a plan, the ceiling on the app's existing key
// is lifted. A failed record is ANSWERED in its step, not thrown: the rest of the run goes on,
// and the next fire walks it again. Nothing is marked, so a fire that never ran or a worker
// that died part-way is made good by the next fire.

/** Every 5 minutes: the one sub-hourly cadence, so a plan reaches its apps within minutes. */
export const DIRECT_BUILD_BUDGET_SWEEP_CRON = SUB_HOURLY_CADENCE;

export const directBuildBudgetSweep = defineJob(
  {
    id: 'system.direct-build-budget-sweep',
    cron: DIRECT_BUILD_BUDGET_SWEEP_CRON,
    // `latest`: the pass reads what holds now and repeats in full, so one pass after the
    // worker returns covers every fire it missed.
    catchUp: 'latest',
    retryPolicy: 'idempotent',
  },
  async (ctx, services) => {
    const due = await ctx.step.run('list-direct-builds-for-budget', () =>
      services.directBuildBudgetSweep.listDue(),
    );
    const result = { selected: due.length, lifted: 0, unchanged: 0, failed: 0 };
    for (const record of due) {
      const { outcome } = await ctx.step.run(`direct-build-budget:${record.recordId}`, () =>
        services.directBuildBudgetSweep.tryLiftOne(record),
      );
      result[outcome] += 1;
    }
    return result;
  },
);
