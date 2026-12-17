import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { SEED_SOURCE_ORGANIZATION } from '@/lib/projectRepos/vocabulary';
import {
  hostingChoicesOf,
  projectRepoHostingApproveService,
} from '@/lib/services/projectRepoHostingApproveService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// MOTIR-12927 — approving a plan saves the hosting target the planner chose on a
// Motir repository that already exists with none. Real Postgres.

const choice = {
  repository: 'acme-web',
  target: 'aws',
  useCase: 'planned_product',
  size: 'small',
  shape: 'function',
};
const add = (hostingChoice: unknown) => ({
  op: 'add',
  proposedFields: { title: 'Build the app', hostingChoice },
});

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function setup(seedSource?: string) {
  const fx = await makeWorkItemFixture();
  const row = await projectRepoSetService.addRow(
    fx.projectId,
    { role: 'web', name: 'acme-web', ...(seedSource ? { seedSource } : {}) },
    fx.ctx,
  );
  return { fx, row };
}

const stored = (id: string) =>
  adminDb.projectRepo.findUniqueOrThrow({
    where: { id },
    select: { hostingTarget: true, hostingUseCase: true, hostingSize: true, hostingShape: true },
  });

describe('hostingChoicesOf', () => {
  it('takes the first valid choice per repository, from adds only', () => {
    const other = { ...choice, target: 'fly', shape: null };
    expect(
      hostingChoicesOf([
        { op: 'modify', proposedFields: { hostingChoice: other } },
        add({ ...choice, target: 'nowhere' }),
        add(choice),
        add(other),
        { op: 'add', proposedFields: null },
        add(null),
      ]),
    ).toEqual([choice]);
  });
});

describe('projectRepoHostingApproveService.saveAfterApprove', () => {
  it('saves the chosen target, use case, size and shape on a Motir repo with none', async () => {
    const { fx, row } = await setup();
    const result = await projectRepoHostingApproveService.saveAfterApprove({
      projectId: fx.projectId,
      ctx: fx.ctx,
      approvedProposals: [add(choice)],
    });
    expect(result).toEqual({ saved: ['acme-web'], skipped: [] });
    expect(await stored(row.id)).toEqual({
      hostingTarget: 'aws',
      hostingUseCase: 'planned_product',
      hostingSize: 'small',
      hostingShape: 'function',
    });
  });

  it('saves nothing when no approve ran, and nothing for a plan without a choice', async () => {
    const { fx, row } = await setup();
    await projectRepoHostingApproveService.saveAfterApprove({
      projectId: fx.projectId,
      ctx: fx.ctx,
      approvedProposals: [add(null)],
    });
    expect((await stored(row.id)).hostingTarget).toBeNull();
  });

  it('builds within a saved target: a different choice changes nothing', async () => {
    const { fx, row } = await setup();
    await projectRepoSetService.setHosting(
      row.id,
      { target: 'fly', useCase: 'internal_tool', size: 'small' },
      fx.ctx,
    );
    const result = await projectRepoHostingApproveService.saveAfterApprove({
      projectId: fx.projectId,
      ctx: fx.ctx,
      approvedProposals: [add(choice)],
    });
    expect(result).toEqual({ saved: [], skipped: [] });
    expect((await stored(row.id)).hostingTarget).toBe('fly');
  });

  it('skips a repository the project does not hold (an init card creates it later)', async () => {
    const { fx } = await setup();
    const result = await projectRepoHostingApproveService.saveAfterApprove({
      projectId: fx.projectId,
      ctx: fx.ctx,
      approvedProposals: [add({ ...choice, repository: 'not-yet' })],
    });
    expect(result).toEqual({ saved: [], skipped: [] });
  });

  it('leaves a customer repository alone, reporting it skipped', async () => {
    const { fx, row } = await setup(SEED_SOURCE_ORGANIZATION);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await projectRepoHostingApproveService.saveAfterApprove({
      projectId: fx.projectId,
      ctx: fx.ctx,
      approvedProposals: [add(choice)],
    });
    warn.mockRestore();
    expect(result).toEqual({ saved: [], skipped: ['acme-web'] });
    expect((await stored(row.id)).hostingTarget).toBeNull();
  });
});
