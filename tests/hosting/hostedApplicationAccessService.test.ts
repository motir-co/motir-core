// MOTIR-12966 — the access service's defensive branches the route tests cannot
// reach: an unknown repository, a permission read that fails for another reason,
// and an application that vanishes between the read and the locked write.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { ApplicationNotFoundError } from '@/lib/hosting/errors';
import { hostedApplicationRepository } from '@/lib/repositories/hostedApplicationRepository';
import { hostedApplicationAccessService as service } from '@/lib/services/hostedApplicationAccessService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { withSystemContext } from '@/lib/workspaces/context';
import { truncateAuthTables } from '../helpers/db';

beforeEach(async () => {
  await truncateAuthTables();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function application() {
  const fx = await makeWorkItemFixture({ name: 'Acme', identifier: 'ACME' });
  const row = await projectRepoSetService.addRow(
    fx.projectId,
    { role: 'web', name: 'web' },
    fx.ctx,
  );
  await adminDb.projectRepo.update({
    where: { id: row.id },
    data: { seedSource: 'initialised', state: 'created', hostingTarget: 'fly' },
  });
  const app = await adminDb.hostedApplication.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      projectRepositoryId: row.id,
      target: 'fly',
      slug: 'web',
    },
  });
  return { fx, repositoryId: row.id, app };
}

describe('hostedApplicationAccessService', () => {
  it('reads no access for an application that does not exist', async () => {
    await expect(
      withSystemContext((tx) => hostedApplicationRepository.findAccessById('gone', tx)),
    ).resolves.toBeNull();
  });

  it('refuses an unknown repository', async () => {
    await expect(
      service.readApplicationAccess({ projectRepositoryId: 'nope', isAdministrator: true }),
    ).rejects.toBeInstanceOf(ApplicationNotFoundError);
  });

  it('lets a permission read that fails for another reason surface', async () => {
    const { fx, repositoryId } = await application();
    vi.spyOn(projectAccessService, 'assertPermission').mockRejectedValue(new Error('boom'));
    await expect(
      service.setApplicationAccess({
        projectRepositoryId: repositoryId,
        access: 'public',
        actor: fx.ctx,
      }),
    ).rejects.toThrow('boom');
  });

  it('refuses a write when the application is gone at the locked write, storing nothing', async () => {
    const { fx, repositoryId, app } = await application();
    vi.spyOn(hostedApplicationRepository, 'lockForUpdate').mockResolvedValue(false);
    await expect(
      service.setApplicationAccess({
        projectRepositoryId: repositoryId,
        access: 'public',
        actor: fx.ctx,
      }),
    ).rejects.toBeInstanceOf(ApplicationNotFoundError);
    expect(
      await adminDb.hostedApplication.findUniqueOrThrow({ where: { id: app.id } }),
    ).toMatchObject({
      access: 'members_only',
    });
  });
});
