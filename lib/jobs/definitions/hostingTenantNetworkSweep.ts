import { defineJob } from '../defineJob';

/**
 * THE IDLE TENANT NETWORK SWEEP'S SCHEDULE (MOTIR-13738).
 *
 * Every hour, the shared network of each enterprise tenant AWS account that has
 * held no app and no database for 7 days is deleted
 * (`tenantNetworkSweepService.runSweep`); the next deploy builds it again. Hourly
 * is close enough for a period counted in days, and is how soon a failed delete
 * is asked for again. Within the hourly cadence, so it needs no
 * `SUB_HOURLY_CADENCE_EXCEPTIONS` entry.
 */
export const HOSTING_TENANT_NETWORK_SWEEP_CRON = '50 * * * *';

export const hostingTenantNetworkSweep = defineJob(
  {
    id: 'system.hosting-tenant-network-sweep',
    cron: HOSTING_TENANT_NETWORK_SWEEP_CRON,
    // `latest`: a pass reads the accounts as they are now, so a missed one is not
    // work to replay.
    catchUp: 'latest',
    // `none`: the next hour's pass is the retry, for one account and for all.
    retryPolicy: 'none',
  },
  (ctx, services) =>
    ctx.step.run('hosting-tenant-network-sweep', () => services.tenantNetworkSweep.runSweep()),
);
