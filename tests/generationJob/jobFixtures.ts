// Shared setup for the generation-job tests (MOTIR-13155): a repository row, the
// GitHub and container seams as recorded stubs, and a started job.
import { vi } from 'vitest';
import type { HostedAgentSession } from '@/lib/services/hostedAgentContainerService';
import { hostedAgentContainerService } from '@/lib/services/hostedAgentContainerService';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { generationJobService } from '@/lib/services/generationJobService';
import { MOTIR_SYSTEM_USER_EMAIL } from '@/lib/ai/systemPrincipal';
import { createTestUser } from '../fixtures/userFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';

export const GATEWAY_TOKEN = 'gateway-token-secret';
export const WRITE_TOKEN = 'ghs_write_token_secret';
export const BASE_SHA = 'a'.repeat(40);
export const MOVED_SHA = 'b'.repeat(40);

export const SESSION = {
  dispatchId: 'generation-job:x',
  runId: 'x',
  dispatchRunId: null,
  bootedAt: new Date().toISOString(),
  timeoutSeconds: 1800,
  size: 'shared-cpu-2x',
  handle: { provider: 'fake', id: 'c1', region: 'iad', createdAt: new Date().toISOString() },
  attribution: { orgId: 'o', workspaceId: 'w', projectId: 'p', repoFullName: 'acme/app' },
} as unknown as HostedAgentSession;

/** What the seams saw. Reset by `resetSeams`. */
export const seen = {
  boots: [] as { request: Record<string, unknown>; admissionEnv: Record<string, string> | null }[],
  events: [] as { name: string; data: Record<string, unknown> }[],
  revoked: [] as string[],
  settled: [] as unknown[],
};

export type BootMode = 'supervising' | 'admission_deferred' | 'throws' | 'already_booting';
export const mode = {
  boot: 'supervising' as BootMode,
  sendFails: false,
  head: BASE_SHA as string | Error,
};

export function resetSeams(): void {
  seen.boots = [];
  seen.events = [];
  seen.revoked = [];
  seen.settled = [];
  mode.boot = 'supervising';
  mode.sendFails = false;
  mode.head = BASE_SHA;
}

/** Install the container-service and repository spies. Call in `beforeEach`. */
export function installServiceSpies(): void {
  vi.spyOn(hostedAgentContainerService, 'boot').mockImplementation(async (request, options) => {
    const admissionEnv = options?.envAtAdmission ? await options.envAtAdmission() : null;
    seen.boots.push({ request: request as never, admissionEnv });
    if (mode.boot === 'throws') throw new Error('the fleet exploded');
    if (mode.boot === 'admission_deferred') {
      return {
        phase: 'terminal',
        outcome: {
          outcome: 'admission_deferred',
          reason: 'fleet_ceiling',
          detail: 'the fleet is full',
        },
      };
    }
    if (mode.boot === 'already_booting') return { phase: 'already_booting' };
    return {
      phase: 'supervising',
      session: {
        ...SESSION,
        runId: String(request.runId),
        dispatchId: request.dispatchId,
      } as HostedAgentSession,
    };
  });
  vi.spyOn(hostedAgentContainerService, 'settle').mockImplementation(async (_s, verdict) => {
    seen.settled.push(verdict);
    return { outcome: 'teardown_failed', detail: 'stub' } as never;
  });
  const original = projectRepoRepository.findById.bind(projectRepoRepository);
  vi.spyOn(projectRepoRepository, 'findById').mockImplementation(async (...args) => {
    const row = await original(...args);
    return row
      ? ({ ...row, githubRepo: { owner: 'acme', name: 'app', repoId: '4242' } } as never)
      : null;
  });
}

/** The Motir system account, which signs the post-success app shell write. The truncation
 *  between tests removes it, so each repository fixture seeds it again. */
export async function seedMotirSystemAccount(): Promise<void> {
  const existing = await adminDb.user.findUnique({ where: { email: MOTIR_SYSTEM_USER_EMAIL } });
  if (!existing) await createTestUser({ email: MOTIR_SYSTEM_USER_EMAIL, name: 'Motir' });
}

/** The repository's production `APP_SHELL_ENABLED` entry, or null when none is set. */
export async function readAppShellEntry(projectRepositoryId: string) {
  return adminDb.environmentConfigEntry.findFirst({
    where: { projectRepositoryId, environment: 'production', name: 'APP_SHELL_ENABLED' },
  });
}

export async function makeRepository(
  identifier = 'AAA',
  hostingUseCase: 'internal_tool' | 'mvp' | 'planned_product' | null = 'internal_tool',
) {
  await seedMotirSystemAccount();
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  const row = await projectRepoSetService.addRow(
    fx.projectId,
    { role: 'web', name: 'app' },
    fx.ctx,
  );
  await adminDb.projectRepo.update({ where: { id: row.id }, data: { hostingUseCase } });
  return { fx, repositoryId: row.id, workspaceId: fx.workspaceId, projectId: fx.projectId };
}

export type TestRepository = Awaited<ReturnType<typeof makeRepository>>;

export async function startJob(r: TestRepository, idea = 'a loan tracker') {
  const { generationJobId } = await generationJobService.startFirstBuildGeneration({
    workspaceId: r.workspaceId,
    projectId: r.projectId,
    projectRepositoryId: r.repositoryId,
    idea,
    gatewayToken: GATEWAY_TOKEN,
  });
  const boot = seen.boots[seen.boots.length - 1];
  const reportToken = boot?.admissionEnv?.MOTIR_GENERATION_REPORT_TOKEN ?? '';
  return { generationJobId, reportToken, boot };
}

export const entities = [
  { id: 'entity-loan', name: 'Loan', filePath: 'prisma/schema/domain.prisma' },
];
export const screens = [
  { id: 'screen-loans', name: 'Loans', filePath: 'app/(authed)/(domain)/loans/page.tsx' },
];

/** An in-memory memoizing step seam, as the queue's `ctx.step`. */
export function memoSteps() {
  const memo = new Map<string, unknown>();
  return {
    memo,
    run: async <T>(id: string, fn: () => T | Promise<T>): Promise<T> => {
      if (memo.has(id)) return memo.get(id) as T;
      const value = await fn();
      memo.set(id, value);
      return value;
    },
  };
}

/** A directly built app a change can be asked of (MOTIR-13580): its repository, the
 *  launched build record and the manifest its first build stored. */
export async function makeChangeApp(
  identifier = 'CHG',
  options: { manifest?: boolean; useCase?: 'internal_tool' | 'mvp' | 'planned_product' } = {},
) {
  const r = await makeRepository(identifier, 'internal_tool');
  await adminDb.project.update({ where: { id: r.projectId }, data: { kind: 'build_directly' } });
  await adminDb.buildRecord.create({
    data: {
      workspaceId: r.workspaceId,
      userId: r.fx.ownerId,
      choiceId: `choice-${identifier}`,
      projectId: r.projectId,
      repositoryId: r.repositoryId,
      hostingUseCase: 'internal_tool',
      outcome: 'launched',
      claimedAt: new Date(),
    },
  });
  if (options.manifest !== false) {
    await adminDb.generationManifest.create({
      data: {
        workspaceId: r.workspaceId,
        projectId: r.projectId,
        projectRepositoryId: r.repositoryId,
        hostingUseCase: options.useCase ?? 'internal_tool',
        entities,
        screens,
      },
    });
  }
  return r;
}

/** A confirmed change record of the app, as the confirm action leaves it. */
export async function confirmChange(r: TestRepository, changeText = 'Add a due date to loans.') {
  const { directChangeService } = await import('@/lib/services/directChangeService');
  const { changeRecordId } = await directChangeService.recordConfirmedChange({
    workspaceId: r.workspaceId,
    projectId: r.projectId,
    projectRepositoryId: r.repositoryId,
    requestedByUserId: r.fx.ownerId,
    changeText,
  });
  return changeRecordId;
}

/** Start a change job for a confirmed change of the app. */
export async function startChange(r: TestRepository, changeRecordId?: string) {
  const recordId = changeRecordId ?? (await confirmChange(r));
  const { generationJobId } = await generationJobService.startChangeGeneration({
    workspaceId: r.workspaceId,
    projectId: r.projectId,
    projectRepositoryId: r.repositoryId,
    changeRecordId: recordId,
    gatewayToken: GATEWAY_TOKEN,
  });
  const boot = seen.boots[seen.boots.length - 1];
  const reportToken = boot?.admissionEnv?.MOTIR_GENERATION_REPORT_TOKEN ?? '';
  return { generationJobId, changeRecordId: recordId, reportToken, boot };
}
