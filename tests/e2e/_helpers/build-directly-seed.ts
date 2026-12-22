import { adminDb } from './db-reset';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { setWorkspaceRoleFor } from '../../helpers/workspaceRoleFixtures';

// Seed for Story MOTIR-13098's E2E + acceptance recording (Subtask MOTIR-13173).
//
// One workspace holding three projects built through the real services: a REGULAR
// project with a Motir-hosted repository (the baseline), and two BUILD-DIRECTLY
// projects (`kind: 'build_directly'`), one with a repository row and one without —
// the person must see the same screens either way, because the repository is never
// shown.
//
// ⚠️ The signed-in person is a workspace ADMIN, never the owner: the owner rides the
// always-pass rail, so only an admin proves the kind axis (not the permission axis)
// is what removes a door. An admin holds `project:administer`, the key the Project
// type room asks for.

export const BUILD_DIRECTLY_PASSWORD = 'build-directly-e2e-pass-13098';

export interface BuildDirectlySeed {
  workspaceId: string;
  adminEmail: string;
  password: string;
  regularName: string;
  regularId: string;
  /** Build-directly, with a repository row behind it. */
  withRepoName: string;
  withRepoId: string;
  withRepoRepositoryName: string;
  /** Build-directly, with no repository row. */
  withoutRepoName: string;
  withoutRepoId: string;
}

export async function seedBuildDirectly(slug: string): Promise<BuildDirectlySeed> {
  const owner = await usersService.createUser({
    email: `bd-owner-${slug}@example.com`,
    password: BUILD_DIRECTLY_PASSWORD,
    name: 'Olivia Owner',
  });
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Build Directly Workspace',
    ownerUserId: owner.id,
  });
  const ownerCtx = { userId: owner.id, workspaceId: workspace.id };

  const regular = await projectsService.createProject({
    workspaceId: workspace.id,
    actorUserId: owner.id,
    name: 'Acme Shop',
    identifier: 'ACME',
  });
  await projectRepoSetService.addRow(regular.id, { role: 'web', name: 'acme-shop-web' }, ownerCtx);

  const withRepo = await projectsService.createProject({
    workspaceId: workspace.id,
    actorUserId: owner.id,
    name: 'Weekend App',
    identifier: 'WKND',
    kind: 'build_directly',
  });
  const repository = await projectRepoSetService.addRow(
    withRepo.id,
    { role: 'web', name: 'weekend-app-web' },
    ownerCtx,
  );

  const withoutRepo = await projectsService.createProject({
    workspaceId: workspace.id,
    actorUserId: owner.id,
    name: 'Side Tool',
    identifier: 'SIDE',
    kind: 'build_directly',
  });

  const email = `bd-admin-${slug}@example.com`;
  const admin = await usersService.createUser({
    email,
    password: BUILD_DIRECTLY_PASSWORD,
    name: 'Ada Admin',
  });
  await workspacesService.addMember({ userId: admin.id, workspaceId: workspace.id });
  for (const p of [regular, withRepo, withoutRepo]) {
    await adminDb.projectMembership.create({
      data: { userId: admin.id, projectId: p.id, workspaceId: workspace.id },
    });
  }
  await setWorkspaceRoleFor(admin.id, workspace.id, 'admin');
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId: admin.id, workspaceId: workspace.id } },
    data: { activeProjectId: regular.id },
  });

  return {
    workspaceId: workspace.id,
    adminEmail: email,
    password: BUILD_DIRECTLY_PASSWORD,
    regularName: regular.name,
    regularId: regular.id,
    withRepoName: withRepo.name,
    withRepoId: withRepo.id,
    withRepoRepositoryName: repository.name,
    withoutRepoName: withoutRepo.name,
    withoutRepoId: withoutRepo.id,
  };
}
