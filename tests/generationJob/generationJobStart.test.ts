// MOTIR-13155 — the start entry against real Postgres: its four refusals, the
// derived use case, the composed request (no rule text, secrets only at
// admission), what is stored and what is enqueued, and the failure paths.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: async (name: string, data: Record<string, unknown>) => {
    const { mode, seen } = await import('./jobFixtures');
    if (mode.sendFails) throw new Error('the queue is down');
    seen.events.push({ name, data });
  },
}));
vi.mock('@/lib/github/runGitCredential', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/runGitCredential')>()),
  mintRepositoryCredential: async () => {
    const { WRITE_TOKEN } = await import('./jobFixtures');
    return {
      repository: 'acme/app',
      token: WRITE_TOKEN,
      expiresAt: new Date(Date.now() + 3600_000),
      author: { name: 'motir-studio[bot]', email: '1+motir-studio[bot]@users.noreply.github.com' },
    };
  },
  readDefaultBranchHeadSha: async () => {
    const { mode } = await import('./jobFixtures');
    if (mode.head instanceof Error) throw mode.head;
    return mode.head;
  },
  revokeRepositoryCredential: async (token: string) => {
    const { seen } = await import('./jobFixtures');
    seen.revoked.push(token);
    return true;
  },
}));
vi.mock('@/lib/orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestrator')>()),
  hostedAgentFleetConfig: () => ({ image: 'img@sha256:abc', region: 'iad' }),
}));
vi.mock('@/lib/gateway/runKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/runKeyClient')>()),
  gatewayRunUrl: () => 'https://gateway.test',
}));

import { db } from '@/lib/db';
import { decryptToken } from '@/lib/github/tokenCrypto';
import { GenerationJobRefusedError } from '@/lib/generationJob/errors';
import { generationJobService } from '@/lib/services/generationJobService';
import { generationManifestService } from '@/lib/services/generationManifestService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  BASE_SHA,
  GATEWAY_TOKEN,
  WRITE_TOKEN,
  entities,
  installServiceSpies,
  makeRepository,
  mode,
  resetSeams,
  screens,
  seen,
  startJob,
  type TestRepository,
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

const start = (r: TestRepository) =>
  generationJobService.startFirstBuildGeneration({
    workspaceId: r.workspaceId,
    projectId: r.projectId,
    projectRepositoryId: r.repositoryId,
    idea: 'a loan tracker',
    gatewayToken: GATEWAY_TOKEN,
  });

async function expectNothingHappened(): Promise<void> {
  expect(await adminDb.generationJob.count()).toBe(0);
  expect(seen.boots).toEqual([]);
  expect(seen.events).toEqual([]);
}

describe('the refusals — each writes no row, boots nothing and enqueues nothing', () => {
  it('refuses a repository with no use case: no_use_case', async () => {
    const r = await makeRepository('AAA', null);
    const attempt = start(r);
    await expect(attempt).rejects.toBeInstanceOf(GenerationJobRefusedError);
    await expect(attempt).rejects.toMatchObject({
      code: 'no_use_case',
      reason: expect.stringContaining('no hosting use case'),
    });
    await expectNothingHappened();
  });

  it('refuses planned_product, and a value outside the vocabulary: use_case_not_served', async () => {
    const planned = await makeRepository('AAA', 'planned_product');
    await expect(start(planned)).rejects.toMatchObject({ code: 'use_case_not_served' });
    const odd = await makeRepository('BBB');
    await adminDb.$executeRawUnsafe(
      `UPDATE project_repository SET hosting_use_case = NULL WHERE id = '${odd.repositoryId}'`,
    );
    vi.spyOn(
      (await import('@/lib/repositories/projectRepoRepository')).projectRepoRepository,
      'findById',
    ).mockResolvedValue({ hostingUseCase: 'enterprise' } as never);
    await expect(start(odd)).rejects.toMatchObject({ code: 'use_case_not_served' });
    await expectNothingHappened();
  });

  it('refuses a repository that already carries a manifest: already_manifested', async () => {
    const r = await makeRepository();
    await generationManifestService.recordManifest({
      workspaceId: r.workspaceId,
      projectId: r.projectId,
      projectRepositoryId: r.repositoryId,
      hostingUseCase: 'mvp',
      entities,
      screens,
    });
    await expect(start(r)).rejects.toMatchObject({
      code: 'already_manifested',
      reason: expect.stringContaining('change request'),
    });
    await expectNothingHappened();
  });

  it('refuses when the latest job moved the default branch: already_generated; an unchanged job does not block', async () => {
    const r = await makeRepository();
    const base = {
      workspaceId: r.workspaceId,
      projectId: r.projectId,
      projectRepositoryId: r.repositoryId,
      hostingUseCase: 'mvp' as const,
      status: 'failed' as const,
      reportTokenHash: 'x',
    };
    await adminDb.generationJob.create({ data: { ...base, repositoryState: 'unchanged' } });
    await expect(start(r)).resolves.toMatchObject({ generationJobId: expect.any(String) });
    resetSeams();
    await adminDb.generationJob.create({ data: { ...base, repositoryState: 'moved' } });
    await expect(start(r)).rejects.toMatchObject({ code: 'already_generated' });
    expect(seen.boots).toEqual([]);
    expect(await adminDb.generationJob.count()).toBe(3);
  });

  it('reads the use case from the repository row only: the input has no use-case field', () => {
    expect(generationJobService.startFirstBuildGeneration.length).toBe(1);
  });
});

describe('a started job', () => {
  it('records the derived use case and the head read before the boot, boots once and goes running', async () => {
    const r = await makeRepository('AAA', 'mvp');
    const { generationJobId } = await startJob(r);
    const row = await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } });
    expect(row).toMatchObject({
      hostingUseCase: 'mvp',
      status: 'running',
      baseCommitSha: BASE_SHA,
      workspaceId: r.workspaceId,
      projectRepositoryId: r.repositoryId,
    });
    expect(row.startedAt).not.toBeNull();
    expect(seen.boots).toHaveLength(1);
  });

  it('composes a request with the non-secret env only, and adds the three secrets at admission', async () => {
    const r = await makeRepository();
    const { generationJobId, boot } = await startJob(r, 'a loan tracker');
    const env = boot!.request.env as Record<string, string>;
    expect(env).toEqual({
      MOTIR_GENERATION_JOB_ID: generationJobId,
      MOTIR_GENERATION_IDEA: 'a loan tracker',
      MOTIR_GENERATION_HOSTING_USE_CASE: 'internal_tool',
      MOTIR_GENERATION_REPOSITORY: 'acme/app',
      MOTIR_GENERATION_REPORT_URL: expect.stringMatching(
        new RegExp(`/api/generation-jobs/${generationJobId}/report$`),
      ),
      LLM_GATEWAY_BASE_URL: 'https://gateway.test',
    });
    const joined = JSON.stringify(boot!.request);
    expect(joined).not.toContain(GATEWAY_TOKEN);
    expect(joined).not.toContain(WRITE_TOKEN);
    expect(joined).not.toMatch(/extension-points|Allowed|Off limits|\.prisma|pack:/i);
    expect(boot!.request).toMatchObject({
      dispatchRunId: null,
      repoFullName: 'acme/app',
      runId: generationJobId,
      image: 'img@sha256:abc',
    });
    expect(boot!.admissionEnv).toMatchObject({
      LLM_GATEWAY_TOKEN: GATEWAY_TOKEN,
      MOTIR_GENERATION_GIT_TOKEN: WRITE_TOKEN,
      MOTIR_GENERATION_REPORT_TOKEN: expect.stringMatching(new RegExp(`^${r.workspaceId}\\.`)),
      MOTIR_GENERATION_GIT_AUTHOR_NAME: 'motir-studio[bot]',
    });
  });

  it('stores the report token only as its hash and the write credential only encrypted, and enqueues ids and the session alone', async () => {
    const r = await makeRepository();
    const { generationJobId, reportToken } = await startJob(r);
    const row = await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } });
    expect(row.reportTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(reportToken);
    expect(JSON.stringify(row)).not.toContain(GATEWAY_TOKEN);
    expect(row.writeCredentialCiphertext).not.toBeNull();
    expect(row.writeCredentialCiphertext).not.toContain(WRITE_TOKEN);
    expect(decryptToken(row.writeCredentialCiphertext!)).toBe(WRITE_TOKEN);
    expect(seen.events).toHaveLength(1);
    const event = seen.events[0]!;
    expect(event.name).toBe('generation/first-build');
    expect(Object.keys(event.data).sort()).toEqual([
      'generationJobId',
      'idempotencyKey',
      'session',
      'workspaceId',
    ]);
    const payload = JSON.stringify(event.data);
    for (const secret of [GATEWAY_TOKEN, WRITE_TOKEN, reportToken])
      expect(payload).not.toContain(secret);
    expect(event.data.idempotencyKey).toBe(`generation-job:${generationJobId}`);
  });
});

describe('the failure paths', () => {
  it('ends the job failed with a stated reason, enqueues nothing and revokes the credential when admission is deferred', async () => {
    const r = await makeRepository();
    mode.boot = 'admission_deferred';
    const { generationJobId } = await startJob(r);
    const row = await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } });
    expect(row).toMatchObject({
      status: 'failed',
      repositoryState: 'unchanged',
      writeCredentialCiphertext: null,
    });
    expect(row.reason).toContain('the fleet is full');
    expect(seen.events).toEqual([]);
    expect(seen.revoked).toEqual([WRITE_TOKEN]);
  });

  it('ends the job failed when another pass already holds the build', async () => {
    const r = await makeRepository();
    mode.boot = 'already_booting';
    const { generationJobId } = await startJob(r);
    expect(
      (await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } })).status,
    ).toBe('failed');
  });

  it('fails the job, revokes the credential and rethrows when the boot throws', async () => {
    const r = await makeRepository();
    mode.boot = 'throws';
    await expect(start(r)).rejects.toThrow('the fleet exploded');
    const row = await adminDb.generationJob.findFirstOrThrow();
    expect(row.status).toBe('failed');
    expect(row.reason).toContain('the fleet exploded');
    expect(seen.revoked).toEqual([WRITE_TOKEN]);
  });

  it('tears the container down, fails the job and rethrows when the event cannot be enqueued', async () => {
    const r = await makeRepository();
    mode.sendFails = true;
    await expect(start(r)).rejects.toThrow('the queue is down');
    expect(seen.settled).toHaveLength(1);
    expect(seen.revoked).toEqual([WRITE_TOKEN]);
    expect((await adminDb.generationJob.findFirstOrThrow()).status).toBe('failed');
  });

  it('refuses a repository that is not in the workspace, and a head that cannot be read', async () => {
    const r = await makeRepository();
    const other = await makeRepository('BBB');
    await expect(
      generationJobService.startFirstBuildGeneration({
        workspaceId: other.workspaceId,
        projectId: other.projectId,
        projectRepositoryId: r.repositoryId,
        idea: 'x',
        gatewayToken: 'g',
      }),
    ).rejects.toMatchObject({ reason: 'no_repository' });
    mode.head = new Error('GitHub is down');
    await expect(start(r)).rejects.toThrow('GitHub is down');
    expect(await adminDb.generationJob.count()).toBe(0);
  });
});

describe('errors that are not refusals', () => {
  it('rethrows an error from the manifest check that is not the already-manifested refusal', async () => {
    const r = await makeRepository();
    vi.spyOn(generationManifestService, 'assertRepositoryHasNoManifest').mockRejectedValue(
      new Error('the manifest store is down'),
    );
    await expect(start(r)).rejects.toThrow('the manifest store is down');
    await expectNothingHappened();
  });

  it('refuses a workspace it cannot read, writing nothing', async () => {
    const r = await makeRepository();
    const { workspaceRepository } = await import('@/lib/repositories/workspaceRepository');
    vi.spyOn(workspaceRepository, 'findByIdInTx').mockResolvedValue(null);
    await expect(start(r)).rejects.toMatchObject({ reason: 'no_repository' });
    await expectNothingHappened();
  });

  it('states a boot failure that is not an Error object', async () => {
    const r = await makeRepository();
    const { hostedAgentContainerService } =
      await import('@/lib/services/hostedAgentContainerService');
    vi.spyOn(hostedAgentContainerService, 'boot').mockRejectedValue('plain string failure');
    await expect(start(r)).rejects.toBe('plain string failure');
    expect((await adminDb.generationJob.findFirstOrThrow()).reason).toContain(
      'plain string failure',
    );
  });

  it('names no repository when the row has none realized yet', async () => {
    const r = await makeRepository();
    const { projectRepoRepository } = await import('@/lib/repositories/projectRepoRepository');
    vi.spyOn(projectRepoRepository, 'findById').mockResolvedValue({
      hostingUseCase: 'mvp',
      githubRepo: null,
    } as never);
    const { generationJobId } = await startJob(r);
    expect(seen.boots[0]!.request.repoFullName).toBe('/');
    expect(generationJobId).toBeDefined();
  });
});
