// MOTIR-13658 — one build's runs read together, over real Postgres as the runtime role.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { listRunCreditsForBuild } from '@/lib/services/directRunCreditReadService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { seedBuild, type BuildOwner } from './buildProgressFixtures';

let o: BuildOwner;
let buildId: string;

const read = (id: string, workspaceId = o.workspaceId) =>
  withWorkspaceServiceContext(workspaceId, (tx) => listRunCreditsForBuild(id, tx));

const seedRun = (
  job: string,
  minute: number,
  over: Partial<Prisma.DirectRunCreditUncheckedCreateInput> = {},
) =>
  adminDb.directRunCredit.create({
    data: {
      id: `run-${job}`,
      workspaceId: o.workspaceId,
      buildRecordId: buildId,
      runKind: 'change',
      generationJobId: job,
      hostingUseCase: 'internal_tool',
      segment: 'free',
      gatewayKeyRef: 987654,
      createdAt: new Date(Date.UTC(2026, 11, 1, 10, minute)),
      ...over,
    },
  });

beforeEach(async () => {
  await truncateAuthTables();
  o = await makeWorkItemFixture({ name: 'Acme', identifier: 'ACME' });
  buildId = await seedBuild(o);
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('listRunCreditsForBuild', () => {
  it('answers the first build and each change, oldest first, with their sum and no other build’s', async () => {
    // Written out of order, two of them at the same moment.
    await seedRun('c', 2, { creditsSpent: 30, segment: 'unknown' });
    await seedRun('b', 2, {
      creditsSpent: 20,
      outcome: 'stopped_for_no_credit',
      isFinal: true,
      segment: 'member',
    });
    await seedRun('a', 1, {
      runKind: 'first_build',
      creditsSpent: 100,
      outcome: 'succeeded',
      isFinal: true,
    });
    await seedRun('other', 0, { buildRecordId: await seedBuild(o), creditsSpent: 999 });

    const answer = await read(buildId);
    // The use case is the build record's, not the row's copy.
    const shared = { hostingUseCase: 'mvp' };
    expect(answer).toEqual({
      buildRecordId: buildId,
      runs: [
        {
          ...shared,
          id: 'run-a',
          runKind: 'first_build',
          generationJobId: 'a',
          segment: 'free',
          outcome: 'succeeded',
          figureFinal: true,
          credits: 100,
          createdAt: '2026-12-01T10:01:00.000Z',
        },
        {
          ...shared,
          id: 'run-b',
          runKind: 'change',
          generationJobId: 'b',
          segment: 'member',
          outcome: 'stopped_for_no_credit',
          figureFinal: true,
          credits: 20,
          createdAt: '2026-12-01T10:02:00.000Z',
        },
        {
          ...shared,
          id: 'run-c',
          runKind: 'change',
          generationJobId: 'c',
          segment: 'unknown',
          outcome: null,
          figureFinal: false,
          credits: 30,
          createdAt: '2026-12-01T10:02:00.000Z',
        },
      ],
      totalCredits: 150,
    });
    expect(JSON.stringify(answer)).not.toContain('987654');
  });

  it('a build with no runs is an empty list and zero', async () => {
    expect(await read(buildId)).toEqual({ buildRecordId: buildId, runs: [], totalCredits: 0 });
  });

  it('a build that is not there, or is another workspace’s, is null', async () => {
    await seedRun('a', 1);
    const other = await makeWorkItemFixture({ name: 'Other', identifier: 'OTHR' });
    expect(await read('no-such-build')).toBeNull();
    expect(await read(buildId, other.workspaceId)).toBeNull();
  });

  it('a build record with no use case says so', async () => {
    await adminDb.buildRecord.update({ where: { id: buildId }, data: { hostingUseCase: null } });
    await seedRun('a', 1);
    expect((await read(buildId))!.runs[0]).toMatchObject({ hostingUseCase: null });
  });

  it('writes nothing and calls nothing', async () => {
    await seedRun('a', 1, { creditsSpent: 5 });
    const before = [await adminDb.directRunCredit.findMany(), await adminDb.buildRecord.findMany()];
    const fetched = vi.spyOn(globalThis, 'fetch');
    await read(buildId);
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
    expect([
      await adminDb.directRunCredit.findMany(),
      await adminDb.buildRecord.findMany(),
    ]).toEqual(before);
  });
});
