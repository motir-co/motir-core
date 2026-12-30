import type { GenerationJob } from '@/generated/prisma/client';
import { capQuotaOf, isNearCap } from '@/lib/appSurface/appBudget';
import { creditsFromAppQuota } from '@/lib/appSurface/appCredits';
import { readGatewayAppKeySpend } from '@/lib/gateway/appKeyClient';
import { GatewayAppKeyError } from '@/lib/gateway/errors';
import { limitsFor } from '@/lib/hosting/buildDirectlyLimits';
import { directRunCreditRepository } from '@/lib/repositories/directRunCreditRepository';
import { buildOfJob } from '@/lib/services/directRunCreditService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// Whether an app has spent enough of its own build budget for a run to stop and ask
// (Story MOTIR-13273 · MOTIR-13748).
//
// ⚠️ THE APP, NEVER THE RUN. The budget belongs to the app and its first build and every
// change spend from it, so the figure compared is everything the app has spent.
//
// ⚠️ AN OUTAGE NEVER REMOVES THE CHECK-IN. When the gateway does not answer, the app's
// recorded run credits stand in for its spend, against the limits table's budget.
//
// Every read here runs outside a transaction: no row lock is held across the gateway call.

/** `none` for an app with no budget of its own, which is never asked about it. */
export type AppCheckInStanding = 'none' | 'not_due' | 'due';

export const appBudgetCheckInService = {
  /** Where the app the job builds stands against its own build budget, read now. */
  async read(job: GenerationJob): Promise<AppCheckInStanding> {
    const { workspaceId } = job;
    const build = await withWorkspaceServiceContext(workspaceId, (tx) => buildOfJob(job, tx));
    if (!build) return 'none';
    const { perAppCreditBudget: budget } = await limitsFor({ userId: build.userId, workspaceId });
    if (budget === null) return 'none';
    // An app with no key yet has spent nothing.
    if (build.gatewayKeyRef === null) return 'not_due';
    try {
      const spend = await readGatewayAppKeySpend(build.gatewayKeyRef);
      const cap = capQuotaOf(budget, spend);
      if (cap === null) return 'none';
      return isNearCap(spend.usedQuota, cap) ? 'due' : 'not_due';
    } catch (err) {
      if (!(err instanceof GatewayAppKeyError)) throw err;
      console.warn('[appBudgetCheckIn] the app spend was not read; the recorded runs stand in', {
        workspaceId,
        buildRecordId: build.id,
        generationJobId: job.id,
        error: err.name,
      });
    }
    const runs = await withWorkspaceServiceContext(workspaceId, (tx) =>
      directRunCreditRepository.listByBuildRecord(build.id, tx),
    );
    const spent = runs.reduce((sum, run) => sum + run.creditsSpent, 0);
    return isNearCap(spent, creditsFromAppQuota(budget)) ? 'due' : 'not_due';
  },
};
