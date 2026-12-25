import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { makeWorkItemFixture } from '../fixtures';
import { adminDb } from './adminDb';
import { truncateAuthTables } from './db';
import { connectRepairRepo, throwawayRepoName } from './repairFixtures';

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('throwawayRepoName', () => {
  // 10,000 draws of the four-character token this replaced repeat at least once
  // with a probability above 0.9999999, so a return to it fails here.
  it('never repeats a name', () => {
    const names = Array.from({ length: 10_000 }, () => throwawayRepoName('web'));
    expect(new Set(names).size).toBe(names.length);
  });

  it('names several repositories of one project', async () => {
    const fx = await makeWorkItemFixture();
    const connected = [];
    for (let i = 0; i < 3; i += 1) {
      connected.push(await connectRepairRepo(fx, throwawayRepoName('web')));
    }
    const linked = await adminDb.projectRepo.findMany({
      where: { projectId: fx.projectId },
      select: { name: true },
    });
    expect(linked.map((row) => row.name).sort()).toEqual(connected.map((repo) => repo.name).sort());
  });
});
