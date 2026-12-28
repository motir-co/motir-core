// Shared setup for the confirm and retry route suites (MOTIR-13582): a directly built
// app whose first build succeeded, its stored manifest and gateway key, its thread, and
// the counts a refusal must leave unchanged. The mocks themselves sit in each suite,
// because a module mock is hoisted in the file that declares it.
import type { DirectChangeTurnKind, DirectChangeTurnRole } from '@/generated/prisma/client';
import { GENERATION_ENV } from '@/lib/generationJob/vocabulary';
import { directChangeService } from '@/lib/services/directChangeService';
import { environmentConfigService } from '@/lib/services/environmentConfigService';
import { generationManifestService } from '@/lib/services/generationManifestService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { seedJob, writeLaunch, type BuildOwner } from './buildProgressFixtures';

export const APP_KEY = 'sk-app-stored-key';

export interface BuiltApp extends BuildOwner {
  repositoryId: string;
  firstBuildJobId: string | null;
}

/** A first build of the app as the launch leaves it, with its manifest and its key. */
export async function buildApp(
  owner: BuildOwner,
  options: {
    status?: 'succeeded' | 'running' | 'failed';
    job?: boolean;
    key?: boolean;
  } = {},
): Promise<BuiltApp> {
  const launch = await writeLaunch(owner, {
    job: options.job === false ? null : { status: options.status ?? 'succeeded' },
  });
  await generationManifestService.recordManifest({
    workspaceId: owner.workspaceId,
    projectId: owner.projectId,
    projectRepositoryId: launch.repositoryId,
    hostingUseCase: 'internal_tool',
    entities: [{ id: 'ent_invoice', name: 'Invoice', filePath: 'prisma/schema/domain.prisma' }],
    screens: [{ id: 'scr_list', name: 'Invoices', filePath: 'app/(authed)/(domain)/page.tsx' }],
  });
  if (options.key !== false) {
    await withWorkspaceServiceContext(owner.workspaceId, (tx) =>
      environmentConfigService.setSystemSecretInTx(tx, {
        workspaceId: owner.workspaceId,
        projectRepositoryId: launch.repositoryId,
        environment: 'production',
        name: GENERATION_ENV.gatewayToken,
        value: APP_KEY,
      }),
    );
  }
  return { ...owner, repositoryId: launch.repositoryId, firstBuildJobId: launch.jobId };
}

/** The two moments from which an app is gone: its release began, and it was taken down. */
export const TAKEN_DOWN = [
  ['is being taken down', { releaseStartedAt: new Date() }],
  ['has expired', { releaseStartedAt: new Date(), expiredAt: new Date() }],
] as const;

/** Append turns to the app's one thread, opening it when it has none. Answers the turn ids. */
export async function writeTurns(
  app: BuiltApp,
  turns: { role: DirectChangeTurnRole; kind: DirectChangeTurnKind; text: string }[],
): Promise<string[]> {
  const thread = await adminDb.directChangeThread.upsert({
    where: { projectRepositoryId: app.repositoryId },
    create: { workspaceId: app.workspaceId, projectRepositoryId: app.repositoryId },
    update: {},
  });
  const start = await adminDb.directChangeTurn.count({ where: { threadId: thread.id } });
  const ids: string[] = [];
  for (const [index, turn] of turns.entries()) {
    const row = await adminDb.directChangeTurn.create({
      data: { workspaceId: app.workspaceId, threadId: thread.id, seq: start + index + 1, ...turn },
    });
    ids.push(row.id);
  }
  return ids;
}

/** A thread that ends on a Change summary. Answers the summary turn's id. */
export async function writeSummary(app: BuiltApp, text = 'Add a due date to every invoice.') {
  const [, summaryTurnId] = await writeTurns(app, [
    { role: 'user', kind: 'message', text: 'Add a due date.' },
    { role: 'assistant', kind: 'change_summary', text },
  ]);
  return summaryTurnId!;
}

/** A change of the app whose job has the given stored status, written directly. */
export async function seedChange(
  app: BuiltApp,
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'stopped_for_no_credit',
  changeText = 'Add a due date to every invoice.',
) {
  const { changeRecordId } = await directChangeService.recordConfirmedChange({
    workspaceId: app.workspaceId,
    projectId: app.projectId,
    projectRepositoryId: app.repositoryId,
    requestedByUserId: app.ownerId,
    changeText,
  });
  const jobId = await seedJob(app, {
    status,
    repositoryId: app.repositoryId,
    startedAt: new Date(),
    ...(status === 'queued' || status === 'running' ? {} : { endedAt: new Date() }),
  });
  await adminDb.generationJob.update({ where: { id: jobId }, data: { mode: 'change' } });
  await directChangeService.attachChangeJob(changeRecordId, jobId, {
    workspaceId: app.workspaceId,
  });
  if (status === 'failed' || status === 'stopped_for_no_credit') {
    await directChangeService.recordChangeOutcome(
      jobId,
      { outcome: status, commitSha: null },
      { workspaceId: app.workspaceId },
    );
  }
  return { changeRecordId, jobId };
}

/** A workspace member who may browse the project and does not hold `app:deploy`. */
export async function addMember(app: BuildOwner): Promise<string> {
  const user = await createTestUser();
  await adminDb.workspaceMembership.create({
    data: { userId: user.id, workspaceId: app.workspaceId, workspaceRole: 'member' },
  });
  return user.id;
}

/** Everything a confirm or a retry may write, and what it must never write. */
export async function countWrites() {
  const [changes, changeJobs, turns, plans, workItems, deploys] = await Promise.all([
    adminDb.directChange.count(),
    adminDb.generationJob.count({ where: { mode: 'change' } }),
    adminDb.directChangeTurn.count(),
    adminDb.plan.count(),
    adminDb.workItem.count(),
    adminDb.directDeploy.count(),
  ]);
  return { changes, changeJobs, turns, plans, workItems, deploys };
}
