import type { ProjectAccessMode } from '@/generated/prisma/client';
import { createTestWorkspace } from '../fixtures';
import { adminDb } from './adminDb';
import { projectAccessData } from './projectAccess';
import { seedMotirRepository } from './motirRepository';

// One application served at motir.site, written as the owner role: a workspace holding the
// live label, a project, its repository row and the application. No release and no hosting
// target, so a suite that needs an upstream adds its own.

export const MOTIR_SITE = 'motir.site';

export interface MotirSiteApp {
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly applicationId: string;
  /** `<slug>--<label>.motir.site`, the stored production address. */
  readonly appHost: string;
  /** `<label>.motir.site`, which serves the workspace's default application. */
  readonly bareHost: string;
}

export async function seedMotirSiteApp(
  options: {
    label?: string;
    slug?: string;
    projectMode?: ProjectAccessMode;
    defaultApplication?: boolean;
  } = {},
): Promise<MotirSiteApp> {
  const { label = 'acme', slug = 'shop', projectMode = 'members' } = options;
  const { workspace, owner } = await createTestWorkspace({ name: label });
  const workspaceId = workspace.id;
  const project = await adminDb.project.create({
    data: {
      workspaceId,
      name: 'Shop',
      slug: 'shop',
      identifier: 'SHOP',
      ...projectAccessData(projectMode),
    },
  });
  const repository = await seedMotirRepository({ workspaceId, projectId: project.id });
  const bareHost = `${label}.${MOTIR_SITE}`;
  await adminDb.publicAddress.create({
    data: { workspaceId, hostname: bareHost, kind: 'workspace_subdomain', status: 'active' },
  });
  const appHost = `${slug}--${bareHost}`;
  const application = await adminDb.hostedApplication.create({
    data: {
      workspaceId,
      projectId: project.id,
      projectRepositoryId: repository.id,
      target: 'fly',
      slug,
      productionAppName: `motir-${slug}-${label}`,
      productionAddress: appHost,
    },
  });
  if (options.defaultApplication ?? true) {
    await adminDb.workspace.update({
      where: { id: workspaceId },
      data: { defaultApplicationId: application.id },
    });
  }
  return {
    workspaceId,
    ownerId: owner.id,
    projectId: project.id,
    repositoryId: repository.id,
    applicationId: application.id,
    appHost,
    bareHost,
  };
}
