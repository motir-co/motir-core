import 'server-only';
import { NextResponse } from 'next/server';
import { MotirAiError, MotirAiJobNotFoundError } from '@/lib/ai/errors';
import { failureReasonFrame, terminalStatusOf, walkPositionOf } from '@/lib/ai/jobStream';
import type { JobStreamEvent } from '@/lib/ai/types';
import type { JobWalkPosition } from '@/lib/planChange/failureRecord';

// THE PLANNING RELAY — one job's frames, from motir-ai to the browser, as SSE. The
// project relay (`/api/ai/augment/[jobId]/stream`) and the anchored one
// (`/api/work-items/[id]/ai/plan/[jobId]/stream`) differ only in how they authorize
// the subscribe; everything after that is here.
//
// ⚠️ A LOST UPSTREAM IS NOT A FAILED JOB (MOTIR-12980). Core's own connection to
// motir-ai can drop under a run that goes on and succeeds — a deploy, a restarted
// task, a read that times out. An `error` frame means the JOB failed, so a throw
// from the upstream read never becomes one: the browser's connection is broken
// instead, which `consumeStream` reports as lost, and the rail subscribes again.
// Only the job's own `failed` status produces an `error` frame.

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
} as const;

const encoder = new TextEncoder();

function encodeFrame(ev: JobStreamEvent): Uint8Array {
  return encoder.encode(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
}

export interface PlanJobRelayOptions {
  jobId: string;
  coreProjectId: string;
  /** Settle the session of an attempt that ended badly; best-effort. */
  settleFailed: (end: {
    status: 'failed' | 'canceled';
    lastPosition: JobWalkPosition | null;
  }) => Promise<unknown>;
}

/**
 * Relay `upstream` as an SSE response. The FIRST event is pulled before returning, so
 * a transport failure there is a real HTTP status instead of a 200 whose body
 * immediately errors. The relay owns the iterator, so a client disconnect cancels it
 * promptly.
 */
export async function relayPlanJob(
  upstream: AsyncIterable<JobStreamEvent>,
  opts: PlanJobRelayOptions,
): Promise<Response> {
  const iterator = upstream[Symbol.asyncIterator]();

  let first: IteratorResult<JobStreamEvent>;
  try {
    first = await iterator.next();
  } catch (err) {
    await iterator.return?.(undefined);
    return subscribeFailure(opts.jobId, err);
  }

  let browserLeft = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (frame: JobStreamEvent) => {
        if (!browserLeft) controller.enqueue(encodeFrame(frame));
      };
      const { lost } = await pump(iterator, first, opts, write, () => browserLeft);
      await iterator.return?.(undefined);
      if (browserLeft) return;
      if (lost) controller.error(new Error('the connection to motir-ai was lost'));
      else controller.close();
    },
    async cancel() {
      browserLeft = true;
      await iterator.return?.(undefined);
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}

function subscribeFailure(jobId: string, err: unknown): Response {
  if (err instanceof MotirAiJobNotFoundError) {
    return NextResponse.json({ code: err.code, error: err.message }, { status: 404 });
  }
  logUpstreamLoss(jobId, err);
  if (err instanceof MotirAiError) {
    return NextResponse.json({ code: err.code, error: err.message }, { status: 502 });
  }
  throw err;
}

function logUpstreamLoss(jobId: string, err: unknown): void {
  console.warn(`[stream] lost the motir-ai stream of job ${jobId}`, err);
}

/** Write every frame until the upstream ends or throws. `lost` is true only when it
 *  threw before the job's terminal status was relayed: after that the run's outcome
 *  has been said, and the stream simply ends. */
async function pump(
  iterator: AsyncIterator<JobStreamEvent>,
  first: IteratorResult<JobStreamEvent>,
  { jobId, coreProjectId, settleFailed }: PlanJobRelayOptions,
  write: (frame: JobStreamEvent) => void,
  hasLeft: () => boolean,
): Promise<{ lost: boolean }> {
  let result = first;
  let reasonEmitted = false;
  let over = false;
  let lastPosition: JobWalkPosition | null = null;
  while (!result.done && !hasLeft()) {
    const frame = result.value;
    // The last `walk_position` frame is the stop point when the terminal
    // problem carries none (a machine that died names no `walkStop`).
    lastPosition = walkPositionOf(frame) ?? lastPosition;
    // A failed attempt is SETTLED here, server-side, before the stream closes
    // (AMENDMENT 23's 2026-10-09 sub-amendment): a failed hosted walk RECORDS its
    // failure and leaves the session open; a canceled job, a `guide` session or a
    // plan that is not `generating` still ends it. Best-effort: the abandoned-plan
    // sweep records the same failure as the backstop, so a write that fails here
    // is not lost.
    const badEnd = terminalStatusOf(frame);
    if (badEnd) {
      await settleFailed({ status: badEnd, lastPosition }).catch((err) =>
        console.warn(`[stream] settling the session of job ${jobId} failed`, err),
      );
    }
    over ||= badEnd !== null || isSucceeded(frame);
    // ⚠️ SETTLED BEFORE the frame goes out (bug MOTIR-8336): the browser re-reads the
    // session the moment the terminal frame and its reason arrive, so a settle still in
    // flight shows it a recorded failure that a lost machine's automatic resume is about
    // to clear — and it never learns of the new attempt.
    write(frame);
    if (!reasonEmitted) {
      const reason = await failureReasonFrame(jobId, frame, coreProjectId);
      if (reason) {
        reasonEmitted = true;
        write(reason);
      }
    }
    try {
      result = await iterator.next();
    } catch (err) {
      // A browser that left cancels the upstream read itself; nothing was lost.
      if (!hasLeft()) logUpstreamLoss(jobId, err);
      return { lost: !over };
    }
  }
  return { lost: false };
}

function isSucceeded(frame: JobStreamEvent): boolean {
  return (
    frame.event === 'status' &&
    typeof frame.data === 'object' &&
    frame.data !== null &&
    (frame.data as { status?: unknown }).status === 'succeeded'
  );
}
