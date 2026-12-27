// MOTIR-13451 — the read the app's own surface stands on, against real Postgres. The two
// things outside this process are stubbed: the builder's standing (the limits table's
// answer) and the gateway's record of the key's debit. The fixture holds a sibling project
// with its own build in the same workspace, so a read that forgot the project would answer
// the wrong app rather than none.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({ limitsFor: vi.fn(), readGatewayAppKeySpend: vi.fn() }));
vi.mock('@/lib/hosting/buildDirectlyLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hosting/buildDirectlyLimits')>()),
  limitsFor: stubs.limitsFor,
}));
vi.mock('@/lib/gateway/appKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/appKeyClient')>()),
  readGatewayAppKeySpend: stubs.readGatewayAppKeySpend,
}));

import { creditsFromAppQuota } from '@/lib/appSurface/appCredits';
import { ProjectAppSurfaceReadError } from '@/lib/appSurface/errors';
import { db } from '@/lib/db';
import { GatewayAppKeyUnavailableError } from '@/lib/gateway/errors';
import { BUILD_DIRECTLY_LIMITS } from '@/lib/hosting/buildDirectlyLimits';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import { buildProgressService } from '@/lib/services/buildProgressService';
import {
  PROJECT_APP_NEAR_BUDGET_FRACTION,
  projectAppSurfaceService,
} from '@/lib/services/projectAppSurfaceService';
import {
  countRows,
  seedBuild,
  seedJob,
  seedRepository,
  type BuildOwner,
} from '../buildDirectly/buildProgressFixtures';
import { connectAndLinkRepo } from '../fixtures/codeContextFixtures';
import { createTestProject } from '../fixtures/projectFixtures';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

const TABLE_BUDGET = BUILD_DIRECTLY_LIMITS.free.perAppCreditBudget;
const EXPIRES = new Date('2027-01-25T10:00:00.000Z');

let mine: WorkItemFixture;
let sibling: BuildOwner;
let foreign: WorkItemFixture;

const actorOf = (o: BuildOwner) => ({ userId: o.ownerId, workspaceId: o.workspaceId });
const readAny = (id: string, o: BuildOwner = mine) =>
  projectAppSurfaceService.readSurface(id, o.projectId, actorOf(o));
/** The read of an app that has not expired; an expired answer here is a broken fixture. */
async function read(id: string, o: BuildOwner = mine) {
  const dto = await readAny(id, o);
  if (dto?.expired) throw new Error('the fixture app reads as expired');
  return dto;
}
const readName = (id: string, o: BuildOwner = mine) =>
  projectAppSurfaceService.readSurfaceName(id, o.projectId, actorOf(o));

/** A build with the columns the shared fixture does not place. */
async function build(
  o: BuildOwner,
  input: Parameters<typeof seedBuild>[1] & {
    gatewayKeyRef?: number;
    expiresAt?: Date;
    expiredAt?: Date;
    claimedAt?: Date;
  } = {},
): Promise<string> {
  const { gatewayKeyRef, expiresAt, expiredAt, claimedAt, ...seed } = input;
  const id = await seedBuild(o, seed);
  await adminDb.buildRecord.update({
    where: { id },
    data: { gatewayKeyRef, expiresAt, expiredAt, claimedAt },
  });
  return id;
}

/** What the gateway has recorded for the key, in quota units. */
function debit(usedQuota: number, remainingQuota: number, unlimitedQuota = false): void {
  stubs.readGatewayAppKeySpend.mockImplementation(async (keyId: number) => ({
    keyId,
    usedQuota,
    remainingQuota,
    unlimitedQuota,
  }));
}

/** The limits table's answer: a number for the free allowance, null for a plan. */
function budget(perAppCreditBudget: number | null): void {
  stubs.limitsFor.mockResolvedValue({ perAppCreditBudget });
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await truncateAuthTables();
  mine = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  const other = await createTestProject({
    workspaceId: mine.workspaceId,
    actorUserId: mine.ownerId,
    identifier: 'SIB',
  });
  sibling = { ...mine, projectId: other.id };
  foreign = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
  budget(TABLE_BUDGET);
  debit(0, TABLE_BUDGET);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('whose app it is', () => {
  it('answers null for a sibling project’s record, another workspace’s and an id naming none', async () => {
    const ids = [await build(sibling), await build(foreign), 'no-such-build'];
    for (const id of ids) {
      expect(await read(id)).toBeNull();
      expect(await readName(id)).toBeNull();
    }
    expect(stubs.readGatewayAppKeySpend).not.toHaveBeenCalled();
  });

  it('answers null, not a failed read, when the project itself cannot be loaded', async () => {
    const id = await build(mine, { gatewayKeyRef: 7 });
    const { projectRepository } = await import('@/lib/repositories/projectRepository');
    // Each read loads the project twice: the gate first, then the service's own read.
    const stored = projectRepository.findById.bind(projectRepository);
    let reads = 0;
    const gone = vi
      .spyOn(projectRepository, 'findById')
      .mockImplementation(async (projectId, tx) =>
        ++reads % 2 === 1 ? stored(projectId, tx) : null,
      );
    stubs.readGatewayAppKeySpend.mockRejectedValue(new GatewayAppKeyUnavailableError('down'));
    try {
      expect(await read(id)).toBeNull();
      expect(await readName(id)).toBeNull();
    } finally {
      gone.mockRestore();
    }
  });

  it('refuses a person who cannot browse the project before reading any record', async () => {
    const id = await build(mine, { gatewayKeyRef: 7 });
    const owned = vi.spyOn(buildProgressService, 'readOwnedBuild');
    const stranger = { userId: foreign.ownerId, workspaceId: mine.workspaceId };
    await expect(
      projectAppSurfaceService.readSurface(id, mine.projectId, stranger),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
    await expect(
      projectAppSurfaceService.readSurfaceName(id, mine.projectId, stranger),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
    expect(owned).not.toHaveBeenCalled();
    expect(stubs.readGatewayAppKeySpend).not.toHaveBeenCalled();
    owned.mockRestore();
  });

  it('writes nothing', async () => {
    const id = await build(mine, { gatewayKeyRef: 7, generationJobId: await seedJob(mine) });
    const before = await countRows();
    const stored = await adminDb.buildRecord.findUniqueOrThrow({ where: { id } });
    await read(id);
    await readName(id);
    expect(await countRows()).toEqual(before);
    expect(await adminDb.buildRecord.findUniqueOrThrow({ where: { id } })).toEqual(stored);
  });
});

describe('the name', () => {
  it('is the realized repository’s name, as stored, over the row’s authored name', async () => {
    const { githubRepoId } = await connectAndLinkRepo(mine, { name: 'Expense-Approvals' });
    const row = await adminDb.projectRepo.findFirstOrThrow({ where: { githubRepoId } });
    await adminDb.projectRepo.update({ where: { id: row.id }, data: { name: 'authored-name' } });
    const id = await build(mine, { repositoryId: row.id });
    expect((await read(id))?.name).toBe('Expense-Approvals');
    expect(await readName(id)).toBe('Expense-Approvals');
  });

  it('is the row’s authored name while no repository is realized', async () => {
    const repositoryId = await seedRepository(mine);
    const row = await adminDb.projectRepo.findUniqueOrThrow({ where: { id: repositoryId } });
    const id = await build(mine, { repositoryId });
    expect((await read(id))?.name).toBe(row.name);
  });

  it('falls back to the project’s name with no row, and with a row it cannot read', async () => {
    const project = await adminDb.project.findUniqueOrThrow({ where: { id: mine.projectId } });
    const elsewhere = await seedRepository(foreign);
    for (const repositoryId of [null, elsewhere]) {
      const id = await build(mine, { repositoryId });
      expect((await read(id))?.name).toBe(project.name);
      expect(await readName(id)).toBe(project.name);
    }
    expect(project.name).not.toBe('');
  });

  it('answers without a gateway request, also when the gateway read fails', async () => {
    const id = await build(mine, { gatewayKeyRef: 7 });
    stubs.readGatewayAppKeySpend.mockRejectedValue(new GatewayAppKeyUnavailableError('down'));
    expect(await readName(id)).toEqual(expect.any(String));
    expect(stubs.readGatewayAppKeySpend).not.toHaveBeenCalled();
    expect(stubs.limitsFor).not.toHaveBeenCalled();
  });
});

describe('the expiry and the starting state', () => {
  it('copies the record’s own expiry, and null for an app that carries none', async () => {
    expect((await read(await build(mine, { expiresAt: EXPIRES })))?.expiresAt).toEqual(EXPIRES);
    expect((await read(await build(mine)))?.expiresAt).toBeNull();
  });

  it.each([
    ['a launch still running', 'launching', null, true],
    ['a launched record whose job is queued', 'launched', 'queued', true],
    ['a launched record whose job is running', 'launched', 'running', true],
    ['a job that succeeded', 'launched', 'succeeded', false],
    ['a job that failed', 'launched', 'failed', false],
    ['a job stopped for no credit', 'launched', 'stopped_for_no_credit', false],
    ['a failed record with no job', 'failed', null, false],
  ] as const)('%s reads starting: %s', async (_name, outcome, status, starting) => {
    const generationJobId = status ? await seedJob(mine, { status }) : null;
    const id = await build(mine, { outcome, generationJobId });
    expect((await read(id))?.starting).toBe(starting);
  });

  it('does not read a job another project owns as this app’s build', async () => {
    const id = await build(mine, {
      generationJobId: await seedJob(sibling, { status: 'running' }),
    });
    expect((await read(id))?.starting).toBe(false);
  });
});

describe('an app that was taken down at its expiry', () => {
  const CLAIMED = new Date('2026-11-24T09:15:00.000Z');
  const DUE = new Date('2026-12-24T09:15:00.000Z');
  const TAKEN_DOWN = new Date('2026-12-24T09:19:30.000Z');
  const expired = (over: Partial<Parameters<typeof build>[1]> = {}) =>
    build(mine, { claimedAt: CLAIMED, expiresAt: DUE, expiredAt: TAKEN_DOWN, ...over });

  it('answers the name, the moment and the hours it was kept for, and nothing else', async () => {
    const dto = await readAny(await expired({ gatewayKeyRef: 4242 }));
    expect(dto).toEqual({
      name: expect.any(String),
      expired: { at: TAKEN_DOWN, keptForHours: 30 * 24 },
    });
    expect(JSON.stringify(dto)).not.toContain('4242');
  });

  it('reads no credit figure, no standing and no job, so a gateway that is down cannot hide it', async () => {
    stubs.readGatewayAppKeySpend.mockRejectedValue(new GatewayAppKeyUnavailableError('down'));
    stubs.limitsFor.mockRejectedValue(new Error('down'));
    const readJob = vi.spyOn(buildProgressService, 'readJobProgress');
    const id = await expired({
      gatewayKeyRef: 7,
      generationJobId: await seedJob(mine, { status: 'running' }),
    });
    expect((await readAny(id))?.expired).toEqual({ at: TAKEN_DOWN, keptForHours: 30 * 24 });
    expect(stubs.readGatewayAppKeySpend).not.toHaveBeenCalled();
    expect(stubs.limitsFor).not.toHaveBeenCalled();
    expect(readJob).not.toHaveBeenCalled();
    readJob.mockRestore();
  });

  it('counts whole hours to the moment it was due, never to the later sweep, and never under one', async () => {
    const hours = async (dueMs: number) =>
      (await readAny(await expired({ expiresAt: new Date(CLAIMED.getTime() + dueMs) })))?.expired
        ?.keptForHours;
    expect(await hours(36 * 3_600_000 + 59 * 60_000)).toBe(36);
    expect(await hours(24 * 3_600_000)).toBe(24);
    expect(await hours(10 * 60_000)).toBe(1);
  });

  it('counts to the moment it was taken down for a record that carries no due moment', async () => {
    const id = await build(mine, {
      claimedAt: CLAIMED,
      expiredAt: new Date(CLAIMED.getTime() + 5 * 3_600_000),
    });
    expect((await readAny(id))?.expired?.keptForHours).toBe(5);
  });

  it('still answers null for a sibling project’s expired record', async () => {
    const id = await build(sibling, { claimedAt: CLAIMED, expiresAt: DUE, expiredAt: TAKEN_DOWN });
    expect(await readAny(id)).toBeNull();
  });

  it('answers null when the project itself cannot be loaded', async () => {
    const id = await expired();
    const { projectRepository } = await import('@/lib/repositories/projectRepository');
    // The gate loads the project first; the service's own read is the second.
    const stored = projectRepository.findById.bind(projectRepository);
    let reads = 0;
    const gone = vi
      .spyOn(projectRepository, 'findById')
      .mockImplementation(async (projectId, tx) =>
        ++reads % 2 === 1 ? stored(projectId, tx) : null,
      );
    try {
      expect(await readAny(id)).toBeNull();
    } finally {
      gone.mockRestore();
    }
  });

  it('answers a record that has not been taken down as not expired', async () => {
    expect((await read(await build(mine, { expiresAt: EXPIRES })))?.expired).toBeNull();
  });
});

describe('the credit figures', () => {
  it('turns quota into whole credits', () => {
    expect(creditsFromAppQuota(1_500_000)).toBe(1080);
    expect(creditsFromAppQuota(0)).toBe(0);
    expect(creditsFromAppQuota(294_444)).toBe(212);
  });

  it('reads the key’s debit once, by the record’s key reference, for the record’s builder', async () => {
    debit(300_000, 1_200_000);
    const id = await build(mine, { gatewayKeyRef: 4242 });
    expect((await read(id))?.credit).toEqual({
      spent: 216,
      cap: 1080,
      percent: 20,
      band: 'normal',
      source: 'free_allowance',
      nearLimitPercent: 80,
    });
    expect(stubs.readGatewayAppKeySpend.mock.calls).toEqual([[4242]]);
    expect(stubs.limitsFor.mock.calls).toEqual([
      [{ userId: mine.ownerId, workspaceId: mine.workspaceId }],
    ]);
  });

  it('carries no key value and no key reference', async () => {
    const dto = await read(await build(mine, { gatewayKeyRef: 4242 }));
    expect(Object.keys(dto ?? {}).sort()).toEqual([
      'credit',
      'expired',
      'expiresAt',
      'name',
      'starting',
    ]);
    expect(JSON.stringify(dto)).not.toContain('4242');
  });

  it('takes the cap from the key’s own budget when the table now answers another number', async () => {
    budget(TABLE_BUDGET);
    debit(500_000, 2_000_000);
    const credit = (await read(await build(mine, { gatewayKeyRef: 7 })))?.credit;
    expect(credit).toMatchObject({ cap: creditsFromAppQuota(2_500_000), percent: 20 });
    expect(credit?.cap).not.toBe(creditsFromAppQuota(TABLE_BUDGET));
  });

  it('reads a record with no key as nothing spent against the table’s number, with no request', async () => {
    const credit = (await read(await build(mine)))?.credit;
    expect(credit).toEqual({
      spent: 0,
      cap: creditsFromAppQuota(TABLE_BUDGET),
      percent: 0,
      band: 'normal',
      source: 'free_allowance',
      nearLimitPercent: Math.round(PROJECT_APP_NEAR_BUDGET_FRACTION * 100),
    });
    expect(stubs.readGatewayAppKeySpend).not.toHaveBeenCalled();
  });

  it('gives an app whose organisation has a plan no cap, with or without a key', async () => {
    budget(null);
    debit(900_000, 0);
    const none = { cap: null, percent: null, band: 'normal', source: 'plan', nearLimitPercent: 80 };
    expect((await read(await build(mine, { gatewayKeyRef: 7 })))?.credit).toEqual({
      spent: creditsFromAppQuota(900_000),
      ...none,
    });
    expect((await read(await build(mine)))?.credit).toEqual({ spent: 0, ...none });
  });

  // The table answers a number for a key with no ceiling when the organisation's plan has
  // lapsed or cannot be read. The key still spends the organisation's credits, and its
  // remainder is not a budget, so no cap, percentage or band may be drawn from it.
  it.each([
    ['minted with no ceiling, something spent', 288_000, 0],
    ['minted with no ceiling, nothing spent', 0, 0],
    ['lifted with a frozen remainder', 600_000, 400_000],
  ] as const)(
    'gives a key with no ceiling no cap under a numeric table budget: %s',
    async (_n, used, left) => {
      budget(TABLE_BUDGET);
      debit(used, left, true);
      expect((await read(await build(mine, { gatewayKeyRef: 7 })))?.credit).toEqual({
        spent: creditsFromAppQuota(used),
        cap: null,
        percent: null,
        band: 'normal',
        source: 'plan',
        nearLimitPercent: 80,
      });
    },
  );

  it.each([
    ['just under the fraction', 79, 21, 79, 'normal'],
    ['at the fraction', 80, 20, 80, 'near_limit'],
    ['under the cap', 99, 1, 99, 'near_limit'],
    ['at the cap', 100, 0, 100, 'reached'],
    ['over the cap', 130, -30, 130, 'reached'],
    ['against a cap of nothing', 0, 0, 0, 'reached'],
    ['against a cap below nothing', 0, -5, 0, 'reached'],
  ] as const)('%s reads %i used, %i left as %i%% and %s', async (_n, used, left, percent, band) => {
    debit(used * 1000, left * 1000);
    const credit = (await read(await build(mine, { gatewayKeyRef: 7 })))?.credit;
    expect(credit).toMatchObject({ percent, band, source: 'free_allowance' });
    expect(PROJECT_APP_NEAR_BUDGET_FRACTION).toBe(0.8);
  });

  it('computes the percentage from the raw quota, not from the rounded credits', async () => {
    // 1 of 3 quota units is 33%, where both figures round to 0 credits.
    debit(1, 2);
    expect((await read(await build(mine, { gatewayKeyRef: 7 })))?.credit).toMatchObject({
      spent: 0,
      cap: 0,
      percent: 33,
      band: 'normal',
    });
  });
});

describe('a failed read', () => {
  it.each([
    [
      'a gateway failure',
      new GatewayAppKeyUnavailableError('502 upstream said <html>secret</html>'),
    ],
    ['something that is not an error', 'boom'],
  ])('throws the typed error for %s, keeping the cause and none of its text', async (_n, cause) => {
    stubs.readGatewayAppKeySpend.mockRejectedValue(cause);
    const id = await build(mine, { gatewayKeyRef: 7 });
    const error = await read(id).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ProjectAppSurfaceReadError);
    const failed = error as ProjectAppSurfaceReadError;
    expect(failed.code).toBe('credit_unavailable');
    expect(failed.cause).toBe(cause);
    expect(failed.message).not.toMatch(/secret|html|502|boom/);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(/secret|html/);
  });
});
