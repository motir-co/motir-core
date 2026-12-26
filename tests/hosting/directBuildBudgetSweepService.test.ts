import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import * as appKeyClient from '@/lib/gateway/appKeyClient';
import { GatewayAppKeyUnavailableError } from '@/lib/gateway/errors';
import {
  DIRECT_BUILD_BUDGET_SWEEP_CRON,
  directBuildBudgetSweep,
} from '@/lib/jobs/definitions/directBuildBudgetSweep';
import { jobDefinitions } from '@/lib/jobs/registry';
import { SUB_HOURLY_CADENCE } from '@/lib/jobs/schedules';
import { jobServices } from '@/lib/jobs/services';
import { buildDirectlyExpiryService } from '@/lib/services/buildDirectlyExpiryService';
import { directBuildBudgetSweepService } from '@/lib/services/directBuildBudgetSweepService';
import * as orgPlanReader from '@/lib/services/orgPlanReader';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// THE BUDGET SWEEP (MOTIR-13556) over the real Postgres. The plan read and the gateway's
// ceiling lift are the outward seams, both spies; every other gateway call is spied too, so
// the suite can say none was made.

vi.mock('@/lib/jobs/sendEvent', () => ({ sendEvent: vi.fn(async () => undefined) }));

const NOW = new Date('2026-12-24T12:00:00.000Z');
const PAST = new Date('2026-12-24T11:00:00.000Z');
const FUTURE = new Date('2026-12-24T13:00:00.000Z');

type Plan = 'active' | 'trialing' | null | 'unreadable';

let f: Awaited<ReturnType<typeof makeWorkItemFixture>>;
/** The plan each organisation reads as; one not named reads as having none. */
let plans: Map<string, Plan>;
let lifts: number[];
let seq = 0;

const { listDue, tryLiftOne, sweep } = directBuildBudgetSweepService;

beforeEach(async () => {
  await truncateAuthTables();
  f = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  await adminDb.projectMembership.deleteMany({ where: { userId: f.ownerId } });
  plans = new Map();
  vi.spyOn(orgPlanReader, 'readOrgPlan').mockImplementation(async (organizationId) => {
    const plan = plans.get(organizationId) ?? null;
    if (plan === 'unreadable') return { kind: 'unknown' };
    return { kind: 'subscription', subscription: { status: plan } } as never;
  });
  lifts = [];
  vi.spyOn(appKeyClient, 'liftGatewayAppKeyQuota').mockImplementation(async (keyId) => {
    lifts.push(keyId);
    return { keyId, updated: lifts.filter((k) => k === keyId).length === 1 ? 1 : 0 };
  });
  vi.spyOn(appKeyClient, 'mintGatewayAppKey').mockRejectedValue(new Error('no mint here'));
  vi.spyOn(appKeyClient, 'revokeGatewayAppKey').mockRejectedValue(new Error('no revoke here'));
  vi.spyOn(appKeyClient, 'revokeGatewayAppKeysForProject').mockRejectedValue(
    new Error('no revoke here'),
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

type Fixture = Awaited<ReturnType<typeof makeWorkItemFixture>>;

async function seed(
  o: {
    in?: Fixture;
    keyRef?: number | null;
    expiresAt?: Date | null;
    expiredAt?: Date;
    releaseStartedAt?: Date;
  } = {},
) {
  seq += 1;
  const owner = o.in ?? f;
  const record = await adminDb.buildRecord.create({
    data: {
      workspaceId: owner.workspaceId,
      userId: owner.ownerId,
      choiceId: `choice-${seq}`,
      outcome: 'launched',
      claimedAt: PAST,
      gatewayKeyRef: o.keyRef === undefined ? 100 + seq : o.keyRef,
      expiresAt: o.expiresAt === undefined ? FUTURE : o.expiresAt,
      expiredAt: o.expiredAt,
      releaseStartedAt: o.releaseStartedAt,
    },
  });
  return {
    due: { recordId: record.id, workspaceId: owner.workspaceId },
    keyRef: record.gatewayKeyRef!,
  };
}

const holdsPlan = (fixture: Fixture, plan: Plan = 'active') =>
  plans.set(fixture.workspace.organizationId, plan);
const rows = async () =>
  JSON.stringify(await adminDb.buildRecord.findMany({ orderBy: { id: 'asc' } }));

describe('what the pass walks', () => {
  it('is every live record holding a key, in every workspace, with or without an expiry', async () => {
    const b = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const dated = await seed();
    const undated = await seed({ expiresAt: null });
    const overdue = await seed({ expiresAt: PAST });
    const theirs = await seed({ in: b });
    await seed({ keyRef: null });
    await seed({ expiresAt: PAST, expiredAt: NOW });
    await seed({ expiresAt: PAST, releaseStartedAt: NOW });

    const due = await listDue();
    expect(due).toHaveLength(4);
    expect(due).toEqual(expect.arrayContaining([dated.due, undated.due, overdue.due, theirs.due]));
  });
});

describe('one record', () => {
  it('has its key lifted when its builder’s organisation holds a plan', async () => {
    const app = await seed();
    holdsPlan(f);
    expect(await tryLiftOne(app.due)).toEqual({ outcome: 'lifted' });
    expect(lifts).toEqual([app.keyRef]);
  });

  it.each([
    ['no plan', null],
    ['a trial', 'trialing'],
    ['a plan that cannot be read', 'unreadable'],
  ] as const)(
    'keeps its budget with %s: unchanged, never lifted, never failed',
    async (_n, plan) => {
      const app = await seed();
      holdsPlan(f, plan);
      expect(await tryLiftOne(app.due)).toEqual({ outcome: 'unchanged' });
      expect(lifts).toEqual([]);
    },
  );

  it('answers failed, and logs the record and the error’s name only, when the lift fails', async () => {
    const app = await seed();
    holdsPlan(f);
    vi.mocked(appKeyClient.liftGatewayAppKeyQuota).mockRejectedValueOnce(
      new GatewayAppKeyUnavailableError('a message that is not logged'),
    );
    expect(await tryLiftOne(app.due)).toEqual({ outcome: 'failed' });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('not logged');
    // The next pass walks it again.
    expect(await tryLiftOne(app.due)).toEqual({ outcome: 'lifted' });
  });

  it.each([
    ['an error', new RangeError('boom'), 'RangeError'],
    ['something that is not an error', 'boom', 'unknown'],
  ])('answers failed when the re-application throws %s', async (_n, thrown, detail) => {
    const app = await seed();
    vi.spyOn(buildDirectlyExpiryService, 'reapplyBudgetForStanding').mockRejectedValueOnce(thrown);
    expect(await tryLiftOne(app.due)).toEqual({ outcome: 'failed' });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('directBuildBudgetSweep'), {
      recordId: app.due.recordId,
      detail,
    });
  });
});

describe('a whole pass', () => {
  it('lifts for the organisation with a plan and for no other, and writes no record', async () => {
    const b = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const c = await makeWorkItemFixture({ name: 'Gamma', identifier: 'GAM' });
    const mine = await seed();
    const undated = await seed({ expiresAt: null });
    await seed({ in: b });
    await seed({ in: c });
    holdsPlan(f);
    holdsPlan(c, 'unreadable');
    const before = await rows();

    expect(await sweep()).toEqual({ selected: 4, lifted: 2, unchanged: 2, failed: 0 });
    expect([...lifts].sort()).toEqual([mine.keyRef, undated.keyRef].sort());
    expect(await rows()).toBe(before);
    expect(appKeyClient.mintGatewayAppKey).not.toHaveBeenCalled();
    expect(appKeyClient.revokeGatewayAppKey).not.toHaveBeenCalled();
    expect(appKeyClient.revokeGatewayAppKeysForProject).not.toHaveBeenCalled();
  });

  it('repeats in full: a key already lifted is asked again and nothing fails', async () => {
    const app = await seed();
    holdsPlan(f);
    const once = { selected: 1, lifted: 1, unchanged: 0, failed: 0 };
    expect(await sweep()).toEqual(once);
    expect(await sweep()).toEqual(once);
    expect(lifts).toEqual([app.keyRef, app.keyRef]);
    // Nothing was marked: the record is in the next pass's list again.
    expect(await listDue()).toEqual([app.due]);
  });

  it('goes past a record whose lift fails, and the next pass finishes it', async () => {
    const apps = [await seed(), await seed(), await seed()];
    holdsPlan(f);
    const bad = apps[1]!.keyRef;
    vi.mocked(appKeyClient.liftGatewayAppKeyQuota).mockImplementation(async (keyId) => {
      lifts.push(keyId);
      if (keyId === bad && lifts.filter((k) => k === bad).length === 1) {
        throw new GatewayAppKeyUnavailableError('down');
      }
      return { keyId, updated: 1 };
    });
    expect(await sweep()).toEqual({ selected: 3, lifted: 2, unchanged: 0, failed: 1 });
    expect(await sweep()).toEqual({ selected: 3, lifted: 3, unchanged: 0, failed: 0 });
  });
});

describe('the job', () => {
  it('runs one step a record, past one that fails, and answers the pass’s counts', async () => {
    const bad = await seed();
    const good = await seed();
    const b = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const other = await seed({ in: b });
    holdsPlan(f);
    const real = buildDirectlyExpiryService.reapplyBudgetForStanding;
    vi.spyOn(buildDirectlyExpiryService, 'reapplyBudgetForStanding').mockImplementation(
      async (id, scope) => {
        if (id === bad.due.recordId) throw new Error('down');
        return real(id, scope);
      },
    );
    const run = vi.fn(async (_id: string, fn: () => unknown) => fn());
    const ctx = { step: { run } } as unknown as Parameters<
      typeof directBuildBudgetSweep.handler
    >[0];
    expect(await directBuildBudgetSweep.handler(ctx, jobServices)).toEqual({
      selected: 3,
      lifted: 1,
      unchanged: 1,
      failed: 1,
    });
    const [first, ...rest] = run.mock.calls.map(([id]) => id);
    expect(first).toBe('list-direct-builds-for-budget');
    expect(rest.sort()).toEqual(
      [bad, good, other].map((a) => `direct-build-budget:${a.due.recordId}`).sort(),
    );
    expect(lifts).toEqual([good.keyRef]);
  });

  it('is registered on the five-minute cadence, replayable, with its service in the bag', () => {
    expect(jobDefinitions).toContain(directBuildBudgetSweep);
    expect(directBuildBudgetSweep).toMatchObject({
      id: 'system.direct-build-budget-sweep',
      cron: DIRECT_BUILD_BUDGET_SWEEP_CRON,
      catchUp: 'latest',
      retryPolicy: 'idempotent',
    });
    expect(DIRECT_BUILD_BUDGET_SWEEP_CRON).toBe(SUB_HOURLY_CADENCE);
    expect(jobServices.directBuildBudgetSweep).toBe(directBuildBudgetSweepService);
  });
});
