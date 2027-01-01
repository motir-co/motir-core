import { defineJob } from '../defineJob';

// The release trains' hourly recalculation (Story MOTIR-7138 · MOTIR-13854): every active
// train of a live project is brought back to its next three releases. A write tops its own
// train up; this pass is for the train no write did.
//
// `latest` and `idempotent`: a pass works out what each train is missing from its stored
// date and cadence, so one run answers for every missed one, and a second adds nothing.
// Hourly, because a schedule is measured in days; :20 is a minute no other hourly job has.
export const RELEASE_TRAINS_RECALCULATE_CRON = '20 * * * *';

export const releaseTrainsRecalculate = defineJob(
  {
    id: 'system.release-trains-recalculate',
    cron: RELEASE_TRAINS_RECALCULATE_CRON,
    catchUp: 'latest',
    retryPolicy: 'idempotent',
  },
  (ctx, services) =>
    ctx.step.run('recalculate-release-trains', () => services.releaseTrainSweep.recalculateAll()),
);
