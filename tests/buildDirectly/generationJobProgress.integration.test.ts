// MOTIR-13280 — the progress endpoint over a launch the shipped writers left in real
// Postgres: what the caller's own job answers, that another project's is not found, and
// that a quiet job is stalled by the read alone. Only the session is mocked, with the
// request headers no test has; the active project resolves from the reader's own row.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ userId: '' }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: async () => ({ user: { id: session.userId, email: 'r@example.com', name: 'R' } }),
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

import { GET } from '@/app/api/generation-jobs/[id]/progress/route';
import { db } from '@/lib/db';
import type { GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import { GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import { BUILD_STALLED_AFTER_MS, buildProgressService } from '@/lib/services/buildProgressService';
import { projectsService } from '@/lib/services/projectsService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { countRows, seedBuildProject, writeLaunch, type BuildOwner } from './buildProgressFixtures';

let mine: BuildOwner;
let other: BuildOwner;

beforeEach(async () => {
  await truncateAuthTables();
  const base = await makeWorkItemFixture({ name: 'Acme', identifier: 'REG' });
  mine = await seedBuildProject(base, 'BLD');
  other = await seedBuildProject(base, 'OTH');
  session.userId = base.ownerId;
  await projectsService.setActiveProject({
    userId: mine.ownerId,
    workspaceId: mine.workspaceId,
    projectId: mine.projectId,
  });
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const get = (id: string) =>
  GET(new Request(`https://motir.test/api/generation-jobs/${id}/progress`), {
    params: Promise.resolve({ id }),
  });

it('answers the caller’s own job from its stored rows', async () => {
  const stages = GENERATION_STAGES.slice(0, 3);
  const { buildId, jobId } = await writeLaunch(mine, { stages });
  const job = await adminDb.generationJob.findUniqueOrThrow({ where: { id: jobId! } });
  const res = await get(jobId!);
  expect(res.status).toBe(200);
  const reading = (await res.json()) as GenerationJobProgressDto;
  expect(reading).toMatchObject({
    jobId,
    status: 'running',
    state: 'running',
    reason: null,
    startedAt: job.startedAt!.toISOString(),
    endedAt: null,
    currentStage: 'writing_schema',
    buildRecordId: buildId,
  });
  expect(reading.events.map((event) => event.stage)).toEqual([...stages]);
  expect(reading.events.map((event) => event.sequenceNumber)).toEqual([1, 2, 3]);
});

it('does not find a job another project owns, in the same workspace', async () => {
  const { jobId } = await writeLaunch(other, { stages: ['reading_idea'] });
  const res = await get(jobId!);
  expect(res.status).toBe(404);
  expect(JSON.stringify(await res.json())).not.toContain('reading_idea');
});

it('declares a job stalled once its last sign of life is older than the wait', async () => {
  const { jobId } = await writeLaunch(mine, { stages: ['reading_idea', 'designing_domain'] });
  const states = async () => {
    const read = await buildProgressService.readJobProgress(jobId!, mine.projectId, {
      workspaceId: mine.workspaceId,
    });
    const answered = (await (await get(jobId!)).json()) as GenerationJobProgressDto;
    return [read!.state, answered.state];
  };
  expect(await states()).toEqual(['running', 'running']);

  // Both signs of life move back; no event is written.
  const quietSince = new Date(Date.now() - BUILD_STALLED_AFTER_MS - 60_000);
  await adminDb.generationJob.update({ where: { id: jobId! }, data: { startedAt: quietSince } });
  expect(await states()).toEqual(['running', 'running']);
  await adminDb.generationStageEvent.updateMany({
    where: { generationJobId: jobId! },
    data: { createdAt: quietSince },
  });
  const before = await countRows();
  expect(await states()).toEqual(['stalled', 'stalled']);
  expect(await countRows()).toEqual(before);
});

describe('the stored end of a job', () => {
  it.each([
    ['failed', 'The code writer gave up.'],
    ['stopped_for_no_credit', 'No credit was left.'],
  ] as const)('answers a %s job with its reason and its end', async (status, reason) => {
    const endedAt = new Date();
    const { jobId } = await writeLaunch(mine, {
      stages: ['reading_idea'],
      job: { status, reason, endedAt },
    });
    expect(await (await get(jobId!)).json()).toMatchObject({
      state: status,
      reason,
      endedAt: endedAt.toISOString(),
      currentStage: 'reading_idea',
    });
  });
});
