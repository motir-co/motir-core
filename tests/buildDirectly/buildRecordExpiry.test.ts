import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { InvalidBuildRecordError } from '@/lib/buildDirectly/errors';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { buildRecordService } from '@/lib/services/buildRecordService';
import { createTestUser } from '../fixtures/userFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// The build record's expiry, expired time and standing flag (MOTIR-13393), against the real
// Postgres: who may write each, what a repeat does, and which rows a read answers.

const NOW = new Date('2026-12-24T12:00:00.000Z');
const PAST = new Date('2026-12-24T11:00:00.000Z');
const FUTURE = new Date('2026-12-24T13:00:00.000Z');

type Fixture = Awaited<ReturnType<typeof makeWorkItemFixture>>;
let a: Fixture;
let scope: { workspaceId: string };
let next = 0;

beforeEach(async () => {
  await truncateAuthTables();
  a = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  scope = { workspaceId: a.workspaceId };
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function seed(
  over: {
    expiresAt?: Date | null;
    expiredAt?: Date | null;
    userId?: string;
    workspaceId?: string;
    outcome?: 'launching' | 'launched' | 'failed';
  } = {},
) {
  next += 1;
  return adminDb.buildRecord.create({
    data: {
      workspaceId: a.workspaceId,
      userId: a.ownerId,
      choiceId: `choice-${next}`,
      outcome: 'launched',
      claimedAt: PAST,
      ...over,
    },
  });
}

const stored = (id: string) => adminDb.buildRecord.findUniqueOrThrow({ where: { id } });

/** Run as the runtime role, bound to one workspace — the test connection is a superuser. */
function asWorkspace<T>(
  workspaceId: string,
  fn: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.workspace_id', ${workspaceId}, true)`;
    await tx.$executeRawUnsafe('SET LOCAL ROLE motir_app');
    return fn(tx);
  });
}

describe('recordExpiry', () => {
  it('stores the instant, then lifts it out of the due set', async () => {
    const { id } = await seed();
    const set = await buildRecordService.recordExpiry(id, PAST, scope);
    expect(set).toMatchObject({ moved: true, record: { id, expiresAt: PAST, expiredAt: null } });
    expect(await buildRecordService.listDueForExpiry(NOW, scope)).toHaveLength(1);

    const lifted = await buildRecordService.recordExpiry(id, null, scope);
    expect(lifted).toMatchObject({ moved: true, record: { expiresAt: null } });
    expect(await buildRecordService.listDueForExpiry(NOW, scope)).toEqual([]);
  });

  it('writes nothing on a record already marked expired', async () => {
    const { id } = await seed({ expiresAt: PAST, expiredAt: NOW });
    for (const value of [null, FUTURE]) {
      const answer = await buildRecordService.recordExpiry(id, value, scope);
      expect(answer).toMatchObject({ moved: false, record: { expiresAt: PAST, expiredAt: NOW } });
    }
  });

  it('lifts an expiry once, and one of two concurrent lifts moves it', async () => {
    const none = await seed();
    expect((await buildRecordService.recordExpiry(none.id, null, scope)).moved).toBe(false);

    const { id } = await seed({ expiresAt: FUTURE });
    const answers = await Promise.all([
      buildRecordService.recordExpiry(id, null, scope),
      buildRecordService.recordExpiry(id, null, scope),
    ]);
    expect(answers.map((x) => x.moved).sort()).toEqual([false, true]);
    expect((await stored(id)).expiresAt).toBeNull();
  });
});

describe('markExpired', () => {
  it('marks a due record at the instant given and leaves its outcome and expiry', async () => {
    for (const outcome of ['launched', 'failed'] as const) {
      const { id } = await seed({ expiresAt: PAST, outcome });
      const marked = await buildRecordService.markExpired(id, NOW, scope);
      expect(marked).toMatchObject({
        moved: true,
        record: { expiredAt: NOW, expiresAt: PAST, outcome },
      });
      const again = await buildRecordService.markExpired(id, FUTURE, scope);
      expect(again).toMatchObject({ moved: false, record: { expiredAt: NOW } });
    }
  });

  it('marks a record due at exactly the instant given', async () => {
    const { id } = await seed({ expiresAt: NOW });
    expect((await buildRecordService.markExpired(id, NOW, scope)).moved).toBe(true);
  });

  it('never marks a record not yet due or one with no expiry', async () => {
    for (const expiresAt of [FUTURE, null]) {
      const { id } = await seed({ expiresAt });
      const answer = await buildRecordService.markExpired(id, NOW, scope);
      expect(answer).toMatchObject({ moved: false, record: { expiredAt: null, expiresAt } });
    }
  });

  it('settles two racing marks to one winner', async () => {
    const { id } = await seed({ expiresAt: PAST });
    const later = new Date(NOW.getTime() + 1000);
    const answers = await Promise.all(
      [NOW, later].map(async (at) => ({
        at,
        ...(await buildRecordService.markExpired(id, at, scope)),
      })),
    );
    const winners = answers.filter((x) => x.moved);
    expect(winners).toHaveLength(1);
    expect((await stored(id)).expiredAt).toEqual(winners[0]!.at);
  });

  it('never leaves a record both expired and without an expiry', async () => {
    for (let round = 0; round < 6; round += 1) {
      const { id } = await seed({ expiresAt: PAST });
      const calls = [
        () => buildRecordService.markExpired(id, NOW, scope),
        () => buildRecordService.recordExpiry(id, null, scope),
      ];
      if (round % 2) calls.reverse();
      const answers = await Promise.all(calls.map((call) => call()));
      expect(answers.filter((x) => x.moved)).toHaveLength(1);
      const row = await stored(id);
      expect([row.expiresAt, row.expiredAt]).toEqual(
        row.expiredAt === null ? [null, null] : [PAST, NOW],
      );
    }
  }, 30_000);
});

describe('recordStandingUnreadable', () => {
  it('sets the flag, and keeps it on a repeat', async () => {
    const { id } = await seed();
    const other = await seed();
    for (let i = 0; i < 2; i += 1) {
      expect(await buildRecordService.recordStandingUnreadable(id, scope)).toMatchObject({
        id,
        standingUnreadable: true,
      });
    }
    expect((await stored(other.id)).standingUnreadable).toBe(false);
  });
});

describe('the reads', () => {
  it('lists the due records of one workspace, oldest due first, up to the limit', async () => {
    const b = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const second = await seed({ expiresAt: NOW });
    const first = await seed({ expiresAt: PAST });
    const tied = await seed({ expiresAt: PAST });
    await seed({ expiresAt: FUTURE });
    await seed({ expiresAt: null });
    await seed({ expiresAt: PAST, expiredAt: NOW });
    const foreign = await seed({
      expiresAt: PAST,
      workspaceId: b.workspaceId,
      userId: b.ownerId,
    });

    const ordered = [...[first.id, tied.id].sort(), second.id];
    const due = await buildRecordService.listDueForExpiry(NOW, scope);
    expect(due.map((r) => r.id)).toEqual(ordered);
    expect(due[0]).not.toHaveProperty('workspaceId');
    const limited = await buildRecordService.listDueForExpiry(NOW, scope, 1);
    expect(limited.map((r) => r.id)).toEqual(ordered.slice(0, 1));
    // Under the runtime role the policy hides the foreign row even from a query naming it.
    const seen = (bound: string, asked: string) =>
      asWorkspace(bound, (tx) => buildRecordRepository.listDueForExpiry(asked, NOW, 100, tx));
    expect((await seen(b.workspaceId, b.workspaceId)).map((r) => r.id)).toEqual([foreign.id]);
    expect(await seen(a.workspaceId, b.workspaceId)).toEqual([]);
  });

  it('counts one account’s live in-scope records in one workspace', async () => {
    const b = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const other = await createTestUser({ email: 'other-builder@example.com' });
    await seed({ expiresAt: FUTURE });
    await seed({ expiresAt: PAST, outcome: 'failed' });
    await seed({ expiresAt: null });
    await seed({ expiresAt: PAST, expiredAt: NOW });
    await seed({ expiresAt: FUTURE, userId: other.id });
    await seed({ expiresAt: FUTURE, workspaceId: b.workspaceId });

    expect(await buildRecordService.countLiveInScope(a.ownerId, scope)).toBe(2);
    expect(await buildRecordService.countLiveInScope(other.id, scope)).toBe(1);
    expect(
      await asWorkspace(a.workspaceId, (tx) =>
        buildRecordRepository.countLiveInScope(a.ownerId, b.workspaceId, tx),
      ),
    ).toBe(0);
  });
});

it('answers a record nobody can see as not found', async () => {
  const calls = [
    () => buildRecordService.recordExpiry('nope', FUTURE, scope),
    () => buildRecordService.recordStandingUnreadable('nope', scope),
    () => buildRecordService.markExpired('nope', NOW, scope),
  ];
  for (const call of calls) {
    const err = await call().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidBuildRecordError);
    expect(err).toMatchObject({ code: 'build_record_not_found' });
  }
});
