import { defineJob } from '../defineJob';
import type { GenerationFirstBuildRequestedData } from '../types';

// A FIRST-BUILD GENERATION JOB'S SUPERVISION (Story MOTIR-8361 · MOTIR-13155) —
// one pass per run of the queue, advancing the booted container's supervision by
// one poll and deferring until the container settles; then the job's terminal
// state is written in its own memoized step (`generationJobService.settleJob`).
//
// Emitted by the start entry AFTER it booted the container, carrying ids and the
// booted SESSION and nothing secret (`GenerationFirstBuildRequestedData` says why
// the boot happens in the request and not here).
//
// ⚠️ `retryPolicy: 'none'`, as `hosted-run/supervise`: the boot replays the start
// entry's session, a worker restart refunds the attempt, and a blind retry would
// only re-enter a supervision already recorded. `idempotency` keeps a double emit
// to ONE supervision per job — never a second boot, never a second runner.
export const generationFirstBuild = defineJob(
  {
    id: 'generation/first-build',
    retryPolicy: 'none',
    idempotency: 'event.data.idempotencyKey',
  },
  async (ctx, services) => {
    const data = ctx.event.data as GenerationFirstBuildRequestedData;
    return services.generationJob.runGenerationJob(ctx.runId, data, {
      steps: {
        run: <T>(id: string, fn: () => T | Promise<T>): Promise<T> =>
          // ONE cast, at the boundary — `hostedRunSupervise`'s shape and reason:
          // every value crossing this seam is JSON-serializable by contract.
          ctx.step.run(id, fn as () => Promise<T>) as unknown as Promise<T>,
      },
    });
  },
);
