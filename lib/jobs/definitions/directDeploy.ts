import {
  DIRECT_DEPLOY_JOB_ID,
  DIRECT_DEPLOY_MAX_ATTEMPTS,
  DIRECT_DEPLOY_WAIT_MS,
  type DirectDeployRequestedData,
} from '@/lib/services/directBuildDeployTriggerService';
import type { CarriedDeploy } from '@/lib/services/directBuildReleaseService';
import { defineJob } from '../defineJob';

// A DIRECTLY BUILT APP GOES ONLINE (Story MOTIR-13272 · MOTIR-13488) — one run per time a
// deploy starts going online. The work is all in
// `directBuildDeployTriggerService.runDirectDeploy`; this file is the trigger, the wait and
// the dedup key, as `productionMergeRelease` is for a merge.
//
// ⚠️ WHY IT WAITS. A release of the same commit can be in flight that this run did not
// open. The run then asks again after a durable sleep, and its last try settles the deploy.
//
// `idempotency` on `<deployId>:<when it last moved>`: asked twice for one transition the
// queue holds one run, and a retry is a new transition. `retryPolicy: 'none'` because the
// release service records its own failures; anything thrown past it reaches the worker's
// terminal-failure hook, which fails the deploy.

export const directDeploy = defineJob(
  {
    id: DIRECT_DEPLOY_JOB_ID,
    retryPolicy: 'none',
    idempotency: 'event.data.idempotencyKey',
  },
  async (ctx, services): Promise<CarriedDeploy> => {
    const { workspaceId, deployId } = ctx.event.data as DirectDeployRequestedData;
    for (let attempt = 1; ; attempt++) {
      const lastTry = attempt === DIRECT_DEPLOY_MAX_ATTEMPTS;
      const result = await ctx.step.run(`direct-deploy-${attempt}`, () =>
        services.directBuildDeployTrigger.runDirectDeploy({ workspaceId, deployId, lastTry }),
      );
      if (result.outcome !== 'in_progress' || lastTry) return result;
      await ctx.step.sleep(`direct-deploy-wait-${attempt}`, DIRECT_DEPLOY_WAIT_MS);
    }
  },
);
