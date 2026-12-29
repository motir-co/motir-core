// Shared rows for the direct-build read tests (Story MOTIR-8364): a build record, its
// generation job and stage events, written straight through the owner connection so a
// test can place every date itself.
import type {
  BuildRecordOutcome,
  GenerationJobMode,
  GenerationJobStatus,
} from '@/generated/prisma/client';
import { stageEventText, type StageEventStage } from '@/lib/hosting/changeStageEvents';
import type { GenerationStage } from '@/lib/hosting/generationStageEvents';
import { buildRecordService } from '@/lib/services/buildRecordService';
import { createGenerationStageEventRecorder } from '@/lib/services/generationStageEventService';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { projectsService } from '@/lib/services/projectsService';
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
    /** A change-mode job when `change`; a first-build job when left out. */
    mode?: GenerationJobMode;
    commitSha?: string | null;
    stopRequestedByUserId?: string | null;
    stopRequestedAt?: Date | null;
    pausedAt?: Date | null;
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
  events: { stage: StageEventStage; createdAt?: Date }[],
): Promise<void> {
  await adminDb.generationStageEvent.createMany({
    data: events.map(({ stage, createdAt }, i) => ({
      workspaceId: o.workspaceId,
      generationJobId: jobId,
      sequenceNumber: i + 1,
      stage,
      text: stageEventText(stage),
      ...(createdAt ? { createdAt } : {}),
    })),
  });
}

/** The run's own credit record at a figure, live, as the job's boot opens it. */
export async function seedRunCredit(
  o: Pick<BuildOwner, 'workspaceId' | 'projectId' | 'ownerId'>,
  jobId: string,
  creditsSpent: number,
): Promise<void> {
  const build = await adminDb.buildRecord.findFirst({ where: { projectId: o.projectId } });
  await adminDb.directRunCredit.upsert({
    where: { generationJobId: jobId },
    create: {
      workspaceId: o.workspaceId,
      buildRecordId: build?.id ?? (await seedBuild(o)),
      runKind: 'change',
      generationJobId: jobId,
      hostingUseCase: 'mvp',
      segment: 'free',
      gatewayKeyRef: 1,
      creditsSpent,
    },
    update: { creditsSpent },
  });
}

export async function seedBuild(
  o: Pick<BuildOwner, 'workspaceId' | 'projectId' | 'ownerId'>,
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

/** A second project of the same person, made for a directly built app. */
export async function seedBuildProject(o: BuildOwner, identifier: string): Promise<BuildOwner> {
  const project = await projectsService.createProject({
    workspaceId: o.workspaceId,
    actorUserId: o.ownerId,
    name: `Build ${identifier}`,
    identifier,
    kind: 'build_directly',
  });
  return { ...o, projectId: project.id };
}

/**
 * A launch as the shipped writers leave it: the choice, the record claimed, filled in and
 * settled, and the job's stage events appended by the job's own recorder. Only the job row
 * is written directly, because starting one boots a container.
 */
export async function writeLaunch(
  o: BuildOwner,
  input: {
    idea?: string;
    stages?: readonly GenerationStage[];
    job?: Parameters<typeof seedJob>[1] | null;
    failure?: { failureCode: string; failureMessage: string };
  } = {},
): Promise<{ buildId: string; choiceId: string; repositoryId: string; jobId: string | null }> {
  const scope = { workspaceId: o.workspaceId };
  const choice = await onboardingChoiceService.createChoice({
    workspaceId: o.workspaceId,
    userId: o.ownerId,
    ideaText: input.idea ?? 'Track team expenses',
    choice: 'build_directly',
  });
  const { record } = await buildRecordService.claim(
    { choiceId: choice.id, userId: o.ownerId, hostingUseCase: 'internal_tool' },
    scope,
  );
  const repositoryId = await seedRepository(o);
  const jobId =
    input.job === null
      ? null
      : await seedJob(o, { status: 'running', startedAt: new Date(), ...input.job, repositoryId });
  if (jobId) {
    const recorder = createGenerationStageEventRecorder(o.workspaceId, jobId);
    for (const stage of input.stages ?? []) await recorder.append(stage);
  }
  await buildRecordService.recordProgress(
    record,
    { projectId: o.projectId, repositoryId, generationJobId: jobId },
    scope,
  );
  await buildRecordService.settleOutcome(
    record,
    input.failure ? { outcome: 'failed', ...input.failure } : { outcome: 'launched' },
    scope,
  );
  return { buildId: record.id, choiceId: choice.id, repositoryId, jobId };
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
