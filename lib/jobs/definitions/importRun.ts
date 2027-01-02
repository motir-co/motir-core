import { defineJob } from '../defineJob';
import type { ImportRunRequestedData } from '../types';

// An issue import (MOTIR-13898). `importService.startRun` emits the event in the
// transaction that claims the import, and this job runs it to its end, so the run
// does not depend on the page that started it.
//
// No step: an import can last long and has to start over safely anyway. A worker
// that goes away gives the run back to the queue, and the next pass takes it over
// and goes on with what is left (`importPersistService`, *A run can be cut short
// anywhere*).
//
// `retryPolicy: 'none'`: a run that failed is closed as `failed` and its screen
// offers Retry, so a second attempt would find nothing of its own to run.
export const importRun = defineJob(
  {
    id: 'import/run.requested',
    retryPolicy: 'none',
    idempotency: 'event.data.idempotencyKey',
  },
  (ctx, services) => services.import.executeRun(ctx.event.data as ImportRunRequestedData),
);
