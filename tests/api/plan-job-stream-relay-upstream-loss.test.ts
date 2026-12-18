import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import type { ProjectContext } from '@/lib/projects';
import type { JobStreamEvent } from '@/lib/ai/types';
import { MotirAiJobNotFoundError, MotirAiUnavailableError } from '@/lib/ai/errors';
import {
  createTestWorkItem,
  makeWorkItemFixture,
  type WorkItemFixture,
} from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// CORE LOSING ITS OWN CONNECTION TO MOTIR-AI IS NOT THE JOB FAILING (MOTIR-12980).
//
// Both planning relays used to answer ANY throw from the upstream read with an
// `event: error` frame — the same shape as a job's terminal failure — so the rail
// showed a failure for a run that was still going. The relay now breaks the
// browser's connection instead, which `consumeStream` reads as a lost connection,
// and logs the cause.
//
// Only the boundary client and the two context resolvers the test env cannot
// supply are mocked; the permission gate runs against the real Postgres.

const session = { current: null as { user: { id: string; email: string; name: string } } | null };
const activeCtx = { current: null as ProjectContext | null };

vi.mock('@/lib/auth', () => ({ getSession: async () => session.current }));
vi.mock('@/lib/projects', () => ({ getActiveProject: async () => activeCtx.current }));

const streamJobMock = vi.fn();
const getJobMock = vi.fn();
vi.mock('@/lib/ai/motirAiClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/ai/motirAiClient')>();
  return {
    ...real,
    streamJob: (...args: unknown[]) => streamJobMock(...args),
    getJob: (...args: unknown[]) => getJobMock(...args),
  };
});

const { planSessionEndService } = await import('@/lib/services/planSessionEndService');
const { GET: augmentStream } = await import('@/app/api/ai/augment/[jobId]/stream/route');
const { GET: anchoredStream } =
  await import('@/app/api/work-items/[id]/ai/plan/[jobId]/stream/route');

const BASE = 'http://localhost:3000';
const status = (s: string): JobStreamEvent => ({
  event: 'status',
  data: { jobId: 'job-1', status: s },
});

/** An upstream that yields `frames`, then rejects its next read with `err`. */
function upstreamThatThrows(frames: JobStreamEvent[], err: unknown) {
  streamJobMock.mockImplementation(() =>
    (async function* () {
      for (const frame of frames) yield frame;
      throw err;
    })(),
  );
}

/** What a browser reading the response sees: the text it got, and whether the read
 *  REJECTED (a lost connection) rather than ended. */
async function readAll(res: Response): Promise<{ text: string; lost: boolean }> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text, lost: false };
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return { text, lost: true };
  }
}

let fx: WorkItemFixture;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  await truncateAuthTables();
  streamJobMock.mockReset();
  getJobMock.mockReset();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  fx = await makeWorkItemFixture();
  session.current = { user: { id: fx.ownerId, email: 'owner@example.com', name: 'Owner' } };
  activeCtx.current = {
    userId: fx.ownerId,
    workspaceId: fx.workspaceId,
    projectId: fx.projectId,
    project: fx.project,
  };
});

afterEach(() => warn.mockRestore());

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const routes: Array<[string, () => Promise<Response>]> = [
  [
    'the project relay',
    () => augmentStream(new Request(BASE), { params: Promise.resolve({ jobId: 'job-1' }) }),
  ],
  [
    'the anchored relay',
    async () => {
      const story = await createTestWorkItem(fx, { kind: 'story', title: 'Billing' });
      return anchoredStream(new Request(BASE), {
        params: Promise.resolve({ id: story.id, jobId: 'job-1' }),
      });
    },
  ],
];

describe.each(routes)('%s, when its read from motir-ai throws', (_name, open) => {
  it('mid-run: loses the browser connection, writes no error frame, and logs the cause', async () => {
    const cause = new TypeError('terminated');
    upstreamThatThrows([status('running')], cause);

    const res = await open();
    expect(res.status).toBe(200);
    const { text, lost } = await readAll(res);

    expect(text).not.toContain('event: error');
    expect(lost).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('job-1'), cause);
  });

  it('a typed boundary error mid-run is a lost connection too', async () => {
    const cause = new MotirAiUnavailableError('down');
    upstreamThatThrows([status('running')], cause);

    const { text, lost } = await readAll(await open());

    expect(text).not.toContain('event: error');
    expect(lost).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('job-1'), cause);
  });

  it('after `succeeded`: the run is over, so the stream ends and the frame survives', async () => {
    upstreamThatThrows([status('running'), status('succeeded')], new TypeError('terminated'));

    const { text, lost } = await readAll(await open());

    expect(text).toContain('"status":"succeeded"');
    expect(text).not.toContain('event: error');
    expect(lost).toBe(false);
  });

  it('after `failed`: the failure and its reason reach the browser once', async () => {
    getJobMock.mockResolvedValue({
      jobId: 'job-1',
      status: 'failed',
      error: { code: 'MOTIR_AI_OUT_OF_CREDITS', message: 'out of credits' },
    });
    upstreamThatThrows([status('running'), status('failed')], new TypeError('terminated'));

    const { text, lost } = await readAll(await open());

    expect(text).toContain('"status":"failed"');
    expect(text.match(/event: error/g)).toHaveLength(1);
    expect(text).toContain('MOTIR_AI_OUT_OF_CREDITS');
    expect(lost).toBe(false);
  });

  it('a session that cannot be settled still lets the failure through', async () => {
    const settle = vi
      .spyOn(planSessionEndService, 'settleFailedJob')
      .mockRejectedValue(new Error('db away'));
    getJobMock.mockRejectedValue(new MotirAiUnavailableError('down'));
    streamJobMock.mockImplementation(() =>
      (async function* () {
        yield status('failed');
      })(),
    );

    const { text, lost } = await readAll(await open());

    expect(text).toContain('"status":"failed"');
    expect(lost).toBe(false);
    expect(settle).toHaveBeenCalledWith('job-1', expect.anything(), {
      status: 'failed',
      lastPosition: null,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('settling'), expect.any(Error));
    settle.mockRestore();
  });

  it('before the first frame: a real HTTP status, with the cause logged', async () => {
    const cause = new MotirAiUnavailableError('down');
    upstreamThatThrows([], cause);
    expect((await open()).status).toBe(502);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('job-1'), cause);

    upstreamThatThrows([], new MotirAiJobNotFoundError('job-1'));
    expect((await open()).status).toBe(404);

    const unexpected = new TypeError('terminated');
    upstreamThatThrows([], unexpected);
    await expect(open()).rejects.toBe(unexpected);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('job-1'), unexpected);
  });

  it('a browser that leaves is not an upstream loss: nothing is logged', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    streamJobMock.mockImplementation(() =>
      (async function* () {
        yield status('running');
        await held;
        yield { event: 'pass', data: { seq: 1 } };
      })(),
    );

    const reader = (await open()).body!.getReader();
    await reader.read();
    const cancelled = reader.cancel();
    release();
    await cancelled;
    await new Promise((r) => setTimeout(r, 0));

    expect(warn).not.toHaveBeenCalled();
  });
});
