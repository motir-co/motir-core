import {
  DIRECT_DEPLOY_JOB_ID,
  DIRECT_DEPLOY_MAX_ATTEMPTS,
  DIRECT_DEPLOY_ROOM_MAX_ATTEMPTS,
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
// ⚠️ WHY IT WAITS, for two things, each on its own count of tries. A release of the same
// commit can be in flight that this run did not open. And the fleet can have no room to
// build the app's image, since a build shares the CI runner's accounts (MOTIR-13510): that
// passes as CI jobs finish, so no person should have to press Try again for it. The run asks
// again after a durable sleep, and the last try of either count settles the deploy.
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
    let held = 0;
    let full = 0;
    for (let attempt = 1; ; attempt++) {
      const result = await ctx.step.run(`direct-deploy-${attempt}`, () =>
        services.directBuildDeployTrigger.runDirectDeploy({
          workspaceId,
          deployId,
          lastTry: held === DIRECT_DEPLOY_MAX_ATTEMPTS - 1,
          lastRoomTry: full === DIRECT_DEPLOY_ROOM_MAX_ATTEMPTS - 1,
          waitedForRoom: full > 0,
        }),
      );
      if (result.outcome === 'in_progress') held += 1;
      else if (result.outcome === 'no_room') full += 1;
      else return result;
      await ctx.step.sleep(`direct-deploy-wait-${attempt}`, DIRECT_DEPLOY_WAIT_MS);
    }
  },
);
