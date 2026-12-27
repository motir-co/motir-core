import type { HostingTarget, WorkspaceRole } from '@/generated/prisma/client';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import type { DeployRepositoryRow } from '@/lib/dto/directDeploy';
import { createTestUser } from '../fixtures/userFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';

/** A directly built app: its workspace, project, repository row and launched build record. */
export interface BuiltApp {
  workspaceId: string;
  projectId: string;
  ownerId: string;
  repository: DeployRepositoryRow;
  buildRecordId: string;
}

export async function makeBuiltApp(identifier: string): Promise<BuiltApp> {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  await adminDb.project.update({ where: { id: fx.projectId }, data: { kind: 'build_directly' } });
  const row = await projectRepoSetService.addRow(
    fx.projectId,
    { role: 'web', name: `${identifier.toLowerCase()}-app` },
    fx.ctx,
  );
  const record = await adminDb.buildRecord.create({
    data: {
      workspaceId: fx.workspaceId,
      userId: fx.ownerId,
      choiceId: `choice-${identifier}`,
      projectId: fx.projectId,
      repositoryId: row.id,
      outcome: 'launched',
      claimedAt: new Date(),
    },
  });
  return {
    workspaceId: fx.workspaceId,
    projectId: fx.projectId,
    ownerId: fx.ownerId,
    repository: { id: row.id, workspaceId: fx.workspaceId, projectId: fx.projectId },
    buildRecordId: record.id,
  };
}

/** Someone else in the app's workspace, by role. */
export async function addPerson(app: BuiltApp, workspaceRole: WorkspaceRole): Promise<string> {
  const user = await createTestUser();
  await adminDb.workspaceMembership.create({
    data: { userId: user.id, workspaceId: app.workspaceId, workspaceRole },
  });
  return user.id;
}

/** Someone the workspace's organisation makes its owner or admin, with no membership in the
 *  workspace. An organisation has one owner, so a new one takes the place of the old. */
export async function addToOrganisation(
  workspaceId: string,
  role: 'owner' | 'admin',
): Promise<string> {
  const user = await createTestUser();
  const { organizationId } = await adminDb.workspace.findUniqueOrThrow({
    where: { id: workspaceId },
  });
  if (role === 'owner') {
    await adminDb.organizationMembership.updateMany({
      where: { organizationId, role },
      data: { role: 'admin' },
    });
  }
  await adminDb.organizationMembership.create({
    data: { organizationId, userId: user.id, role },
  });
  return user.id;
}

/** Give a built app the connected repository its image is built from. */
export async function connectBuiltApp(
  target: BuiltApp,
  hostingTarget: HostingTarget = 'serverless',
) {
  const organizationId = (
    await adminDb.workspace.findUniqueOrThrow({ where: { id: target.workspaceId } })
  ).organizationId;
  const installation = await adminDb.githubInstallation.create({
    data: {
      installationId: '556677',
      workspaceId: target.workspaceId,
      organizationId,
      accountLogin: 'motir-projects',
      accountType: 'Organization',
    },
  });
  const githubRepo = await adminDb.githubRepo.create({
    data: {
      installationId: installation.id,
      workspaceId: target.workspaceId,
      organizationId,
      repoId: '770001',
      owner: 'motir-projects',
      name: 'notes-app',
      defaultBranch: 'main',
    },
  });
  await adminDb.projectRepo.update({
    where: { id: target.repository.id },
    data: { githubRepoId: githubRepo.id, hostingTarget },
  });
}
