import { defineJob } from '../defineJob';
import type { GenerationChangeRequestedData } from '../types';

// A CHANGE JOB'S SUPERVISION (Story MOTIR-9816 · MOTIR-13580) — one pass per run of
// the queue, advancing the booted change container's supervision by one poll and
// deferring until the container settles; then the job's terminal state is written in
// its own memoized step (`generationJobService.settleJob`), with the change record's
// outcome beside it.
//
// Emitted by `startChangeGeneration` AFTER it booted the container, carrying ids and
// the booted SESSION and nothing secret.
//
// ⚠️ `retryPolicy: 'none'`, as `generation/first-build`: a blind retry would only
// re-enter a supervision already recorded. A run that dies or exhausts its one attempt
// is settled by the worker's terminal-failure hook
// (`generationJobService.settleDeadChangeRun`), so the app is never left with a change
// that reads as running for ever. `idempotency` keeps a double emit to ONE supervision.
export const generationChange = defineJob(
  {
    id: 'generation/change',
    retryPolicy: 'none',
    idempotency: 'event.data.idempotencyKey',
  },
  async (ctx, services) => {
    const data = ctx.event.data as GenerationChangeRequestedData;
    return services.generationJob.runChangeGenerationJob(ctx.runId, data, {
      steps: {
        run: <T>(id: string, fn: () => T | Promise<T>): Promise<T> =>
          // ONE cast, at the boundary — `generationFirstBuild`'s shape and reason:
          // every value crossing this seam is JSON-serializable by contract.
          ctx.step.run(id, fn as () => Promise<T>) as unknown as Promise<T>,
      },
    });
  },
);
