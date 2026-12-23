// Shared rows for the direct-build read tests (Story MOTIR-8364): a build record, its
// generation job and stage events, written straight through the owner connection so a
// test can place every date itself.
import type {
  BuildRecordOutcome,
  GenerationJobStatus,
  GenerationStage,
} from '@/generated/prisma/client';
import { GENERATION_STAGE_TEXT } from '@/lib/hosting/generationStageEvents';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { adminDb } from '../helpers/adminDb';

export interface BuildOwner {
  workspaceId: string;
  projectId: string;
  ownerId: string;
  ctx: ServiceContext;
}

let sequence = 0;

export async function seedRepository(o: BuildOwner): Promise<string> {
  const row = await projectRepoSetService.addRow(
    o.projectId,
    { role: 'web', name: `app-${++sequence}` },
    o.ctx,
  );
  return row.id;
}

export async function seedJob(
  o: BuildOwner,
  input: {
    status?: GenerationJobStatus;
    reason?: string | null;
    createdAt?: Date;
    startedAt?: Date | null;
    endedAt?: Date | null;
    repositoryId?: string;
  } = {},
): Promise<string> {
  const { repositoryId, ...data } = input;
  const job = await adminDb.generationJob.create({
    data: {
      ...data,
      workspaceId: o.workspaceId,
      projectId: o.projectId,
      projectRepositoryId: repositoryId ?? (await seedRepository(o)),
      hostingUseCase: 'mvp',
      reportTokenHash: 'hash',
    },
  });
  return job.id;
}

export async function seedEvents(
  o: BuildOwner,
  jobId: string,
  events: { stage: GenerationStage; createdAt?: Date }[],
): Promise<void> {
  await adminDb.generationStageEvent.createMany({
    data: events.map(({ stage, createdAt }, i) => ({
      workspaceId: o.workspaceId,
      generationJobId: jobId,
      sequenceNumber: i + 1,
      stage,
      text: GENERATION_STAGE_TEXT[stage],
      ...(createdAt ? { createdAt } : {}),
    })),
  });
}

export async function seedBuild(
  o: BuildOwner,
  input: {
    generationJobId?: string | null;
    repositoryId?: string | null;
    outcome?: BuildRecordOutcome;
    failureCode?: string;
    failureMessage?: string;
    createdAt?: Date;
    id?: string;
    choiceId?: string;
  } = {},
): Promise<string> {
  const row = await adminDb.buildRecord.create({
    data: {
      choiceId: `choice-${++sequence}`,
      outcome: 'launched',
      ...input,
      workspaceId: o.workspaceId,
      projectId: o.projectId,
      userId: o.ownerId,
      hostingUseCase: 'mvp',
      claimedAt: input.createdAt ?? new Date(),
    },
  });
  return row.id;
}

/** Row counts of every table a direct-build read touches. */
export async function countRows(): Promise<Record<string, number>> {
  const [builds, jobs, events, projects, repositories] = await Promise.all([
    adminDb.buildRecord.count(),
    adminDb.generationJob.count(),
    adminDb.generationStageEvent.count(),
    adminDb.project.count(),
    adminDb.projectRepo.count(),
  ]);
  return { builds, jobs, events, projects, repositories };
}
