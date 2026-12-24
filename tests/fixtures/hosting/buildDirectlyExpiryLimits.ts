// Seeding helpers for the expiry and limits of directly built apps (Story MOTIR-8365 ·
// MOTIR-13399): the rows a launch does not write itself, through the owner client.
//
// ⚠️ A PLAIN MODULE, NOT A TEST FILE, and it imports nothing from Vitest: the story's browser
// suite (MOTIR-13400) runs under Playwright and imports the same scenarios.

import type { BuildRecord, HostedApplication, ProjectRepo } from '@/generated/prisma/client';
import { BUILD_DIRECTLY_LIMITS } from '@/lib/hosting/buildDirectlyLimits';
import { SEED_SOURCE_ORGANIZATION } from '@/lib/projectRepos/vocabulary';
import { adminDb } from '../../helpers/adminDb';
import { seedMotirRepository } from '../../helpers/motirRepository';

/** The row a builder on a free account gets, read from the module and never copied. */
export const FREE_ROW = BUILD_DIRECTLY_LIMITS.free;

/** Whose app it is. */
export interface Builder {
  readonly userId: string;
  readonly workspaceId: string;
}

let sequence = 0;

/** The workspace's own `<label>.<base>` address, which an app's address hangs under. */
export async function seedWorkspaceAddress(workspaceId: string, hostname: string): Promise<void> {
  await adminDb.publicAddress.create({
    data: { workspaceId, hostname, kind: 'workspace_subdomain', status: 'active' },
  });
}

/**
 * Put a launched app online: its hosted application at `address`, serving one live release.
 * An application the launch already created is reused.
 */
export async function seedLiveApplication(input: {
  repository: Pick<ProjectRepo, 'id' | 'workspaceId' | 'projectId'>;
  slug: string;
  address: string;
  /** The app on the hosting target that the sweep must destroy. */
  productionAppName: string;
  access?: 'public' | 'members_only';
}): Promise<HostedApplication> {
  const { repository, slug, address, productionAppName, access = 'public' } = input;
  const data = {
    slug,
    productionAppName,
    productionAddress: address,
    access,
    state: 'live' as const,
  };
  const application = await adminDb.hostedApplication.upsert({
    where: { projectRepositoryId: repository.id },
    create: {
      ...data,
      workspaceId: repository.workspaceId,
      projectId: repository.projectId,
      projectRepositoryId: repository.id,
      target: 'fly',
    },
    update: data,
  });
  const release = await adminDb.hostedRelease.create({
    data: {
      workspaceId: repository.workspaceId,
      applicationId: application.id,
      commitSha: 'a'.repeat(40),
      cause: 'merge',
      state: 'live',
    },
  });
  return adminDb.hostedApplication.update({
    where: { id: application.id },
    data: { currentReleaseId: release.id },
  });
}

/** A repository the organisation brought, beside the build's own in the same project. */
export async function seedOrganizationRepository(
  workspaceId: string,
  projectId: string,
): Promise<ProjectRepo> {
  sequence += 1;
  return seedMotirRepository({
    workspaceId,
    projectId,
    name: `brought-${sequence}`,
    seedSource: SEED_SOURCE_ORGANIZATION,
    state: 'connected',
  });
}

/** A build record alone, for counting: no repository, key or application behind it. */
async function seedRecord(
  builder: Builder,
  expiry: { expiresAt: Date | null; expiredAt: Date | null },
): Promise<BuildRecord> {
  sequence += 1;
  return adminDb.buildRecord.create({
    data: {
      userId: builder.userId,
      workspaceId: builder.workspaceId,
      ...expiry,
      choiceId: `seeded-choice-${sequence}-${Date.now()}`,
      outcome: 'launched',
      claimedAt: new Date(Date.now() - 1000),
    },
  });
}

/** `count` live apps that hold a slot against the builder's cap. */
export async function seedLiveInScopeRecords(
  builder: Builder,
  count: number,
): Promise<BuildRecord[]> {
  const records: BuildRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const expiresAt = new Date(Date.now() + FREE_ROW.lifetimeMs);
    records.push(await seedRecord(builder, { expiresAt, expiredAt: null }));
  }
  return records;
}

/** An app taken down at its expiry, which holds no slot. */
export async function seedReleasedRecord(builder: Builder): Promise<BuildRecord> {
  const expiresAt = new Date(Date.now() - 60_000);
  return seedRecord(builder, { expiresAt, expiredAt: new Date() });
}

/** Move an app's whole life back, so its expiry passed `agoMs` ago and its length is kept. */
export async function backdateExpiry(recordId: string, agoMs = 60_000): Promise<BuildRecord> {
  const { claimedAt, expiresAt } = await adminDb.buildRecord.findUniqueOrThrow({
    where: { id: recordId },
  });
  if (!expiresAt) throw new Error('the record carries no expiry to move');
  const passedAt = Date.now() - agoMs;
  return adminDb.buildRecord.update({
    where: { id: recordId },
    data: {
      expiresAt: new Date(passedAt),
      claimedAt: new Date(passedAt - (expiresAt.getTime() - claimedAt.getTime())),
    },
  });
}
