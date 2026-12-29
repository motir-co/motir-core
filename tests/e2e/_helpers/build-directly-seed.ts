import { adminDb } from './db-reset';
import { buildRecordService } from '@/lib/services/buildRecordService';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { writeLaunch } from '../../buildDirectly/buildProgressFixtures';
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
//
// `addViewer` and `seedDirectlyBuiltApp` (Story MOTIR-13099 · MOTIR-13426) add to that
// workspace what only the conversion's specs need, so a spec that counts apps or people
// still starts from the shape above.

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

/**
 * A person who may browse a project and not administer it: the built-in `viewer` role,
 * added to `projectId`, which is also the project they land in. Returns their email.
 */
export async function addViewer(
  seed: Pick<BuildDirectlySeed, 'workspaceId'>,
  projectId: string,
  slug: string,
): Promise<string> {
  const email = `bd-viewer-${slug}@example.com`;
  const viewer = await usersService.createUser({
    email,
    password: BUILD_DIRECTLY_PASSWORD,
    name: 'Vera Viewer',
  });
  const { workspaceId } = seed;
  await workspacesService.addMember({ userId: viewer.id, workspaceId });
  await adminDb.projectMembership.create({
    data: { userId: viewer.id, projectId, workspaceId },
  });
  await setWorkspaceRoleFor(viewer.id, workspaceId, 'viewer');
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId: viewer.id, workspaceId } },
    data: { activeProjectId: projectId },
  });
  return email;
}

/** The base the lanes' tenant addresses hang on; no name under it resolves. */
const TENANT_BASE = 'motir.e2e';

/**
 * Claim a workspace subdomain when the workspace has none, create the repository's hosted
 * application and answer the address its record holds. The subdomain is written as the row
 * a claim writes, because the tenant domain is the SERVER's environment and this runs in
 * the test process.
 */
export async function giveAppAddress(repositoryId: string): Promise<string> {
  const { workspaceId } = await adminDb.projectRepo.findUniqueOrThrow({
    where: { id: repositoryId },
  });
  const claimed = await adminDb.publicAddress.count({
    where: { workspaceId, kind: 'workspace_subdomain', status: 'active' },
  });
  if (claimed === 0) {
    await adminDb.publicAddress.create({
      data: {
        workspaceId,
        hostname: `w${workspaceId.slice(-8).toLowerCase()}.${TENANT_BASE}`,
        kind: 'workspace_subdomain',
        status: 'active',
      },
    });
  }
  const { productionAddress } = await hostedApplicationService.ensureApplication(repositoryId);
  if (!productionAddress) throw new Error(`repository ${repositoryId} got no production address`);
  return productionAddress;
}

/**
 * One directly built app in the project that has no repository yet: its build record, due to
 * expire at `expiresAt`, its Motir repository and its hosted application with an address.
 * No generation job is written, so a spec can read that a conversion started none.
 */
export async function seedDirectlyBuiltApp(
  seed: BuildDirectlySeed,
  expiresAt: Date,
): Promise<{ projectId: string; address: string }> {
  const { workspaceId, withoutRepoId: projectId } = seed;
  const { id: ownerId } = await adminDb.user.findUniqueOrThrow({
    where: { email: seed.adminEmail },
  });
  const launch = await writeLaunch(
    { workspaceId, projectId, ownerId, ctx: { userId: ownerId, workspaceId } },
    { job: null },
  );
  await buildRecordService.recordExpiry(launch.buildId, expiresAt, { workspaceId });
  await adminDb.projectRepo.update({
    where: { id: launch.repositoryId },
    data: { state: 'created', hostingTarget: 'serverless' },
  });
  return { projectId, address: await giveAppAddress(launch.repositoryId) };
}
