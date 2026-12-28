import type { ProjectAccessMode } from '@/generated/prisma/client';
import { hostingFakeControls } from '@/lib/orchestrator/hosting';
import { createTestWorkspace } from '../fixtures';
import { adminDb } from './adminDb';
import { projectAccessData } from './projectAccess';
import { seedMotirRepository } from './motirRepository';

// One application served at motir.site, written as the owner role: a workspace holding the
// live label, a project, its repository row and the application. It has no release:
// `releaseMotirSiteApp` gives it one on the in-process fake deploy port.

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

/** What the host contract gives the edge to forward to. */
export interface MotirSiteUpstream {
  readonly origin: string;
  readonly appRef: string;
  readonly credential: string;
}

/** A live production release of the application: the row, and the release the fake port
 *  serves. Needs `MOTIR_FLEET_ORCHESTRATOR=fake` stubbed by the caller. */
export async function releaseMotirSiteApp(app: MotirSiteApp): Promise<MotirSiteUpstream> {
  const commitSha = 'a'.repeat(40);
  const port = hostingFakeControls('fly');
  const environment = { kind: 'production' } as const;
  const { appRef } = await port.ensureApp({ repositoryId: app.repositoryId, environment });
  const handle = await port.deploy({
    appRef,
    environment,
    artifact: { kind: 'image', ref: `registry.fly.io/${appRef}:${commitSha}` },
    runtime: {
      port: 3000,
      healthCheck: { path: '/api/health' },
      startCommand: 'node server.js',
      database: { kind: 'none' },
    },
    env: [],
    idle: { mode: 'suspend', idleSeconds: 300 },
  });
  port.setHealth(appRef, 'healthy');
  const { upstreamAddress, originCredential } = await port.describe(handle);
  const { workspaceId, applicationId } = app;
  const release = await adminDb.hostedRelease.create({
    data: { workspaceId, applicationId, commitSha, cause: 'merge', state: 'live' },
  });
  await adminDb.hostedApplication.update({
    where: { id: applicationId },
    data: { productionAppName: appRef, currentReleaseId: release.id },
  });
  return { origin: new URL(upstreamAddress!).origin, appRef, credential: originCredential };
}

/** A customer domain the workspace has verified and bound to the application. */
export async function bindCustomerDomain(app: MotirSiteApp, hostname: string): Promise<void> {
  const { workspaceId, applicationId } = app;
  await adminDb.publicAddress.create({
    data: { workspaceId, hostname, kind: 'custom_domain', status: 'issued', applicationId },
  });
}
