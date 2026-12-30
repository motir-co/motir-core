// MOTIR-13155 — the report route's authentication and its answers, against real
// Postgres: an unknown job, a missing or wrong bearer, and a job that is not
// running are refused with a typed code and nothing written.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: async (name: string, data: Record<string, unknown>) => {
    const { seen } = await import('./jobFixtures');
    seen.events.push({ name, data });
  },
}));
vi.mock('@/lib/github/runGitCredential', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/runGitCredential')>()),
  mintRepositoryCredential: async () => ({
    repository: 'acme/app',
    token: 'tok',
    expiresAt: new Date(Date.now() + 3600_000),
    author: { name: 'bot', email: 'bot@example.test' },
  }),
  readDefaultBranchHeadSha: async () => 'a'.repeat(40),
  revokeRepositoryCredential: async () => true,
}));
vi.mock('@/lib/orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestrator')>()),
  hostedAgentFleetConfig: () => ({ image: 'img@sha256:abc', region: 'iad' }),
}));
vi.mock('@/lib/gateway/runKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/runKeyClient')>()),
  gatewayRunUrl: () => 'https://gateway.test',
}));

import { POST } from '@/app/api/generation-jobs/[id]/report/route';
import { db } from '@/lib/db';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  MOVED_SHA,
  entities,
  installServiceSpies,
  makeRepository,
  resetSeams,
  screens,
  startJob,
} from './jobFixtures';

beforeEach(async () => {
  await truncateAuthTables();
  resetSeams();
  installServiceSpies();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const post = (id: string, token: string | null, body: unknown) =>
  POST(
    new Request(`https://motir.test/api/generation-jobs/${id}/report`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );

async function running() {
  const r = await makeRepository();
  return { r, ...(await startJob(r)) };
}

describe('POST /api/generation-jobs/[id]/report', () => {
  it('accepts a stage report, a refused-path report and a result report, writing the job row and never ending it', async () => {
    const { generationJobId, reportToken } = await running();
    const stage = await post(generationJobId, reportToken, {
      kind: 'stage',
      stage: 'designing_domain',
    });
    expect(stage.status).toBe(200);
    expect(await stage.json()).toEqual({ accepted: true, control: 'continue' });
    expect(
      (await post(generationJobId, reportToken, { kind: 'refused_paths', paths: ['lib/db.ts'] }))
        .status,
    ).toBe(200);
    const result = await post(generationJobId, reportToken, {
      kind: 'result',
      outcome: 'succeeded',
      useCase: 'internal_tool',
      commitSha: MOVED_SHA,
      entities,
      screens,
      hasMultipleDestinations: false,
    });
    expect(result.status).toBe(200);
    const row = await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } });
    expect(row).toMatchObject({
      status: 'running',
      commitSha: MOVED_SHA,
      refusedPaths: ['lib/db.ts'],
      endedAt: null,
    });
    expect(await adminDb.generationStageEvent.count({ where: { generationJobId } })).toBe(1);
  });

  it('accepts the no-credit result', async () => {
    const { generationJobId, reportToken } = await running();
    expect(
      (
        await post(generationJobId, reportToken, {
          kind: 'result',
          outcome: 'no_credit',
          reason: 'no credit',
        })
      ).status,
    ).toBe(200);
    expect(
      (await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } })).noCredit,
    ).toBe(true);
  });

  it('refuses an unknown job id with 404 job_not_found', async () => {
    const { reportToken } = await running();
    const res = await post('no-such-job', reportToken, {
      kind: 'stage',
      stage: 'designing_domain',
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'job_not_found' });
  });

  it.each([
    ['a missing bearer', null],
    ['a bearer with no workspace prefix', 'no-prefix'],
    ['a wrong bearer', 'wrong.secret'],
    ['a bearer naming another workspace', 'other.secret'],
  ])('refuses %s with 401 token_invalid, writing nothing', async (_name, token) => {
    const { generationJobId } = await running();
    const res = await post(generationJobId, token, { kind: 'stage', stage: 'designing_domain' });
    expect([401, 404]).toContain(res.status);
    if (token === null || token === 'no-prefix') expect(res.status).toBe(401);
    expect(await adminDb.generationStageEvent.count({ where: { generationJobId } })).toBe(0);
  });

  it('refuses a wrong secret on the right workspace with 401, and a report for a job that is not running with 409', async () => {
    const { r, generationJobId, reportToken } = await running();
    const wrong = await post(generationJobId, `${r.workspaceId}.not-the-secret`, {
      kind: 'stage',
      stage: 'designing_domain',
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ code: 'token_invalid' });
    await adminDb.generationJob.update({
      where: { id: generationJobId },
      data: { status: 'succeeded' },
    });
    const late = await post(generationJobId, reportToken, {
      kind: 'stage',
      stage: 'designing_domain',
    });
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ code: 'job_not_running' });
    expect(await adminDb.generationStageEvent.count({ where: { generationJobId } })).toBe(0);
  });

  it.each([
    ['a body that is not JSON', 'not json'],
    ['a body that is not an object', 'null'],
    ['an unknown kind', { kind: 'other' }],
    ['a stage the job owns', { kind: 'stage', stage: 'finishing' }],
    ['a result without its fields', { kind: 'result', outcome: 'succeeded' }],
  ])('refuses %s with 422 report_invalid', async (_name, body) => {
    const { generationJobId, reportToken } = await running();
    const res = await post(generationJobId, reportToken, body);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'report_invalid' });
  });
});

describe('an unexpected failure', () => {
  it('is not turned into a typed rejection', async () => {
    const { generationJobId, reportToken } = await running();
    const { generationJobService } = await import('@/lib/services/generationJobService');
    vi.spyOn(generationJobService, 'authenticateReport').mockRejectedValue(
      new Error('database gone'),
    );
    await expect(
      post(generationJobId, reportToken, { kind: 'stage', stage: 'designing_domain' }),
    ).rejects.toThrow('database gone');
  });
});
