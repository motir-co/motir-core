import { execFileSync } from 'node:child_process';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import * as motirAi from '@/lib/ai/motirAiClient';
import { db } from '@/lib/db';
import * as appKeyClient from '@/lib/gateway/appKeyClient';
import { GatewayAppKeyRefusedError, GatewayAppKeyUnavailableError } from '@/lib/gateway/errors';
import { BUILD_DIRECTLY_LIMITS } from '@/lib/hosting/buildDirectlyLimits';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { billingPropagationService } from '@/lib/services/billingPropagationService';
import { buildDirectlyExpiryService } from '@/lib/services/buildDirectlyExpiryService';
import { buildRecordService } from '@/lib/services/buildRecordService';
import { _resetOrgPlanCache, forgetOrgPlan, readOrgPlan } from '@/lib/services/orgPlanReader';
import { projectsService } from '@/lib/services/projectsService';
import { createTestWorkspace } from '../fixtures/workspaceFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// Lifting an app's expiry and re-applying the rule (MOTIR-13394) against the real Postgres.
// The one stub is motir-ai's subscription read, the outward call behind the plan.

vi.mock('@/lib/jobs/sendEvent', () => ({ sendEvent: vi.fn(async () => undefined) }));

const HOUR = 60 * 60 * 1000;
const LIFETIME = BUILD_DIRECTLY_LIMITS.free.lifetimeMs;
const NOW = new Date('2026-12-24T12:00:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

let f: Awaited<ReturnType<typeof makeWorkItemFixture>>;
let organizationId: string;
let scope: { workspaceId: string };
let errors: MockInstance<typeof console.error>;
let status: string | null | Error;
let next = 0;
let lift: MockInstance<typeof appKeyClient.liftGatewayAppKeyQuota>;

const {
  releaseExpiry,
  reapplyExpiryForStanding,
  reapplyExpiryForOrganization,
  reapplyBudgetForStanding,
  reapplyBudgetForOrganization,
} = buildDirectlyExpiryService;

beforeEach(async () => {
  await truncateAuthTables();
  _resetOrgPlanCache();
  vi.stubEnv('MOTIR_CLOUD', 'true');
  f = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  await adminDb.projectMembership.deleteMany({ where: { userId: f.ownerId } });
  scope = { workspaceId: f.workspaceId };
  ({ organizationId } = await adminDb.workspace.findUniqueOrThrow({
    where: { id: f.workspaceId },
  }));
  status = null;
  vi.spyOn(motirAi, 'getOrgSubscription').mockImplementation(async () => {
    if (status instanceof Error) throw status;
    return { status } as never;
  });
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  lift = vi
    .spyOn(appKeyClient, 'liftGatewayAppKeyQuota')
    .mockImplementation(async (keyId) => ({ keyId, updated: 1 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

function seed(
  over: {
    expiresAt?: Date | null;
    expiredAt?: Date;
    releaseStartedAt?: Date;
    workspaceId?: string;
    projectId?: string;
    gatewayKeyRef?: number;
  } = {},
) {
  next += 1;
  return adminDb.buildRecord.create({
    data: {
      workspaceId: f.workspaceId,
      userId: f.ownerId,
      choiceId: `choice-${next}`,
      outcome: 'launched',
      claimedAt: NOW,
      expiresAt: at(HOUR),
      ...over,
    },
  });
}

const stored = (id: string) => adminDb.buildRecord.findUniqueOrThrow({ where: { id } });
const push = (included: boolean) =>
  billingPropagationService.setAiIncludedSeat({ organizationId, included });

describe('releaseExpiry', () => {
  it('lifts the expiry once', async () => {
    const { id } = await seed();
    expect(await releaseExpiry(id, scope)).toMatchObject({
      released: true,
      record: { id, expiresAt: null },
    });
    expect(await releaseExpiry(id, scope)).toMatchObject({ released: false });
  });

  it('leaves an expired record as it stands', async () => {
    const { id } = await seed({ expiresAt: at(-HOUR), expiredAt: NOW });
    expect(await releaseExpiry(id, scope)).toMatchObject({
      released: false,
      record: { expiresAt: at(-HOUR), expiredAt: NOW },
    });
  });

  it('refuses once the app’s release has begun', async () => {
    const { id } = await seed({ expiresAt: at(-HOUR), releaseStartedAt: NOW });
    expect(await releaseExpiry(id, scope)).toMatchObject({
      released: false,
      record: { expiresAt: at(-HOUR), releaseStartedAt: NOW },
    });
  });

  it('lets one of two concurrent calls write', async () => {
    const { id } = await seed();
    const answers = await Promise.all([releaseExpiry(id, scope), releaseExpiry(id, scope)]);
    expect(answers.map((x) => x.released).sort()).toEqual([false, true]);
  });
});

describe('reapplyExpiryForStanding', () => {
  it('lifts the expiry of a paying builder and of a project member, even one already due', async () => {
    status = 'active';
    const paid = await seed({ expiresAt: at(-HOUR) });
    expect(await reapplyExpiryForStanding(paid.id, scope, NOW)).toMatchObject({
      action: 'released',
      record: { expiresAt: null },
    });

    status = null;
    _resetOrgPlanCache();
    await adminDb.projectMembership.create({
      data: { projectId: f.projectId, userId: f.ownerId, workspaceId: f.workspaceId },
    });
    const member = await seed();
    expect(await reapplyExpiryForStanding(member.id, scope, NOW)).toMatchObject({
      action: 'released',
    });
  });

  it('gives a free builder a full lifetime from now, and never less than they had', async () => {
    const short = await seed({ expiresAt: at(HOUR) });
    expect(await reapplyExpiryForStanding(short.id, scope, NOW)).toMatchObject({
      action: 'extended',
      record: { expiresAt: at(LIFETIME) },
    });
    // Already at the full lifetime, and one already granted longer: neither is rewritten.
    expect(await reapplyExpiryForStanding(short.id, scope, NOW)).toMatchObject({
      action: 'unchanged',
    });
    const long = await seed({ expiresAt: at(LIFETIME + HOUR) });
    expect(await reapplyExpiryForStanding(long.id, scope, NOW)).toMatchObject({
      action: 'unchanged',
      record: { expiresAt: at(LIFETIME + HOUR) },
    });
  });

  it('leaves an app whose release has begun to the sweep, though its builder pays now', async () => {
    status = 'active';
    const { id } = await seed({ expiresAt: at(-HOUR), releaseStartedAt: at(-1) });
    expect(await reapplyExpiryForStanding(id, scope, NOW)).toMatchObject({
      action: 'unchanged',
      record: { expiresAt: at(-HOUR) },
    });
    expect(await buildRecordService.listDueForExpiry(NOW, scope)).toHaveLength(1);
  });

  it('leaves a free builder’s due record due', async () => {
    for (const expiresAt of [NOW, at(-HOUR)]) {
      const { id } = await seed({ expiresAt });
      expect(await reapplyExpiryForStanding(id, scope, NOW)).toMatchObject({
        action: 'unchanged',
        record: { expiresAt },
      });
    }
    expect(await buildRecordService.listDueForExpiry(NOW, scope)).toHaveLength(2);
  });

  it('writes nothing without an expiry, on an expired record or when the plan cannot be read', async () => {
    const none = await seed({ expiresAt: null });
    const gone = await seed({ expiresAt: at(-HOUR), expiredAt: NOW });
    for (const plan of [null, 'active']) {
      status = plan;
      _resetOrgPlanCache();
      for (const { id, expiresAt } of [none, gone]) {
        expect(await reapplyExpiryForStanding(id, scope, NOW)).toMatchObject({
          action: 'unchanged',
          record: { expiresAt },
        });
      }
    }

    status = new Error('motir-ai is down');
    _resetOrgPlanCache();
    const { id } = await seed();
    expect(await reapplyExpiryForStanding(id, scope, NOW)).toMatchObject({
      action: 'unchanged',
      standingUnreadable: true,
      record: { expiresAt: at(HOUR) },
    });
  });

  it('answers unchanged when the sweep marked the record in between', async () => {
    const { id } = await seed({ expiresAt: at(HOUR) });
    for (const plan of [null, 'active']) {
      status = plan;
      _resetOrgPlanCache();
      vi.spyOn(buildRecordService, 'recordExpiry').mockImplementationOnce(async () => ({
        record: { id } as never,
        moved: false,
      }));
      expect((await reapplyExpiryForStanding(id, scope, NOW)).action).toBe('unchanged');
    }
  });
});

it('answers a record the workspace cannot see as not found', async () => {
  for (const call of [releaseExpiry, reapplyExpiryForStanding]) {
    await expect(call('nope', scope)).rejects.toMatchObject({
      name: 'InvalidBuildRecordError',
      code: 'build_record_not_found',
    });
  }
});

describe('the organisation pass', () => {
  it('re-applies every live app of the organisation’s workspaces and no other’s', async () => {
    const second = await createTestWorkspace({ name: 'Second' });
    await adminDb.workspace.update({
      where: { id: second.workspace.id },
      data: { organizationId },
    });
    const other = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const mine = await seed();
    const elsewhere = await seed({ workspaceId: second.workspace.id });
    const foreign = await seed({ workspaceId: other.workspaceId });
    await seed({ expiresAt: null });

    expect(await reapplyExpiryForOrganization(organizationId, NOW)).toEqual({
      checked: 2,
      released: 0,
      extended: 2,
    });
    status = 'active';
    forgetOrgPlan(organizationId);
    expect(await reapplyExpiryForOrganization(organizationId, NOW)).toEqual({
      checked: 2,
      released: 2,
      extended: 0,
    });
    expect((await stored(mine.id)).expiresAt).toBeNull();
    expect((await stored(elsewhere.id)).expiresAt).toBeNull();
    expect((await stored(foreign.id)).expiresAt).toEqual(at(HOUR));
  });
});

describe('the plan-state push', () => {
  it('lifts the expiry once the plan reads paid, whether or not the flag moved', async () => {
    const first = await seed();
    await readOrgPlan(organizationId); // the read cached before the plan changed
    status = 'active';
    await push(true);
    expect((await stored(first.id)).expiresAt).toBeNull();

    const later = await seed();
    await push(true);
    expect((await stored(later.id)).expiresAt).toBeNull();
  });

  it('changes nothing while the plan is trialing or ends', async () => {
    const { id } = await seed();
    status = 'trialing';
    await push(true);
    status = 'canceled';
    await push(false);
    expect((await stored(id)).expiresAt).toEqual(at(HOUR));
    // The flag flipped, so the next read sees the new plan and not the cached one.
    expect(await readOrgPlan(organizationId)).toMatchObject({
      subscription: { status: 'canceled' },
    });
  });

  it('succeeds and logs when the re-application fails', async () => {
    status = 'active';
    await seed();
    vi.spyOn(buildRecordService, 'recordExpiry').mockRejectedValue(new Error('down'));
    expect(await push(true)).toMatchObject({ aiIncludedSeat: true });
    expect(errors).toHaveBeenCalledWith(
      '[billing] app expiry re-application failed after a billing push',
      expect.objectContaining({ organizationId }),
    );
  });
});

// The app's own budget (MOTIR-13555): the ceiling on its existing key is lifted in place.
const liftedKeys = () => lift.mock.calls.map(([keyId]) => keyId).sort((a, b) => a - b);
const columns = async (id: string) => JSON.stringify(await stored(id));
const becomeMember = () =>
  adminDb.projectMembership.create({
    data: { projectId: f.projectId, userId: f.ownerId, workspaceId: f.workspaceId },
  });

describe('reapplyBudgetForStanding', () => {
  it('lifts the key of an app whose organisation holds a plan, and writes no column', async () => {
    status = 'active';
    const { id } = await seed({ gatewayKeyRef: 41 });
    const before = await columns(id);
    expect(await reapplyBudgetForStanding(id, scope)).toMatchObject({
      action: 'lifted',
      record: { id, gatewayKeyRef: 41 },
    });
    // A repeat asks again: the gateway changes nothing on a key already lifted.
    lift.mockImplementationOnce(async (keyId) => ({ keyId, updated: 0 }));
    expect((await reapplyBudgetForStanding(id, scope)).action).toBe('lifted');
    expect(liftedKeys()).toEqual([41, 41]);
    expect(await columns(id)).toBe(before);
  });

  it('lifts for a project member and for an app with no expiry', async () => {
    status = 'active';
    await becomeMember();
    const { id } = await seed({ gatewayKeyRef: 42, expiresAt: null });
    expect((await reapplyBudgetForStanding(id, scope)).action).toBe('lifted');
    expect(liftedKeys()).toEqual([42]);
  });

  it('keeps the budget with no plan, a trial, or a plan that cannot be read', async () => {
    const { id } = await seed({ gatewayKeyRef: 43 });
    for (const plan of [null, 'trialing', 'canceled', new Error('motir-ai is down')]) {
      status = plan;
      _resetOrgPlanCache();
      expect((await reapplyBudgetForStanding(id, scope)).action).toBe('unchanged');
    }
    // A member's standing does not read the plan, and an unreadable plan still keeps the budget.
    await becomeMember();
    expect((await reapplyBudgetForStanding(id, scope)).action).toBe('unchanged');
    expect(lift).not.toHaveBeenCalled();
  });

  it('asks nothing for a record with no key, an expired one or one being released', async () => {
    status = 'active';
    const records = [
      await seed(),
      await seed({ gatewayKeyRef: 44, expiresAt: at(-HOUR), expiredAt: NOW }),
      await seed({ gatewayKeyRef: 45, expiresAt: at(-HOUR), releaseStartedAt: NOW }),
    ];
    for (const { id } of records) {
      expect((await reapplyBudgetForStanding(id, scope)).action).toBe('unchanged');
    }
    expect(lift).not.toHaveBeenCalled();
    expect(motirAi.getOrgSubscription).not.toHaveBeenCalled();
  });

  it.each([
    ['refuses', new GatewayAppKeyRefusedError(400, 'app_keys_not_lifted', 'no')],
    ['cannot be reached', new GatewayAppKeyUnavailableError('down')],
    ['fails some other way', new TypeError('surprise')],
  ])('answers failed and logs, never throws, when the gateway %s', async (_name, failure) => {
    status = 'active';
    const { id } = await seed({ gatewayKeyRef: 46 });
    lift.mockRejectedValueOnce(failure);
    expect((await reapplyBudgetForStanding(id, scope)).action).toBe('failed');
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('lifting an app key'), {
      recordId: id,
      error: failure.name,
    });
    // The next pass asks again.
    expect((await reapplyBudgetForStanding(id, scope)).action).toBe('lifted');
  });

  it('answers a record the workspace cannot see as not found', async () => {
    await expect(reapplyBudgetForStanding('nope', scope)).rejects.toMatchObject({
      code: 'build_record_not_found',
    });
  });
});

describe('the organisation budget pass', () => {
  it('lifts every live keyed app of the organisation’s workspaces and no other’s', async () => {
    const second = await createTestWorkspace({ name: 'Second' });
    await adminDb.workspace.update({
      where: { id: second.workspace.id },
      data: { organizationId },
    });
    const other = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const mine = await seed({ gatewayKeyRef: 51 });
    await seed({ gatewayKeyRef: 52, expiresAt: null });
    await seed({ gatewayKeyRef: 53, workspaceId: second.workspace.id });
    await seed({ gatewayKeyRef: 54, workspaceId: other.workspaceId });
    await seed(); // no key
    await seed({ gatewayKeyRef: 55, expiresAt: at(-HOUR), expiredAt: NOW });
    await seed({ gatewayKeyRef: 56, expiresAt: at(-HOUR), releaseStartedAt: NOW });
    const before = await columns(mine.id);

    // No plan: every record is checked and none lifted.
    expect(await reapplyBudgetForOrganization(organizationId)).toEqual({
      checked: 3,
      lifted: 0,
      failed: 0,
    });
    expect(lift).not.toHaveBeenCalled();

    status = 'active';
    forgetOrgPlan(organizationId);
    expect(await reapplyBudgetForOrganization(organizationId)).toEqual({
      checked: 3,
      lifted: 3,
      failed: 0,
    });
    expect(liftedKeys()).toEqual([51, 52, 53]);
    expect(await columns(mine.id)).toBe(before);
  });

  it('counts one key’s failure and carries on with the rest', async () => {
    status = 'active';
    await seed({ gatewayKeyRef: 61 });
    await seed({ gatewayKeyRef: 62 });
    await seed({ gatewayKeyRef: 63 });
    lift.mockImplementation(async (keyId) => {
      if (keyId === 62) throw new GatewayAppKeyUnavailableError('down');
      return { keyId, updated: 1 };
    });
    expect(await reapplyBudgetForOrganization(organizationId)).toEqual({
      checked: 3,
      lifted: 2,
      failed: 1,
    });
    expect(liftedKeys()).toEqual([61, 62, 63]);
  });

  it('counts a record that cannot be read as failed and carries on', async () => {
    status = 'active';
    const gone = await seed({ gatewayKeyRef: 64 });
    await seed({ gatewayKeyRef: 65 });
    // The record goes away between the pass's list and its own read.
    const find = buildRecordRepository.findById.bind(buildRecordRepository);
    vi.spyOn(buildRecordRepository, 'findById').mockImplementation(async (id, tx) =>
      id === gone.id ? null : find(id, tx),
    );
    expect(await reapplyBudgetForOrganization(organizationId)).toEqual({
      checked: 2,
      lifted: 1,
      failed: 1,
    });
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('re-applying an app'), {
      recordId: gone.id,
      error: 'InvalidBuildRecordError',
    });
  });
});

describe('the expiry re-application lifts the budget too', () => {
  it('lifts the key where the organisation holds a plan and the expiry is lifted', async () => {
    status = 'active';
    const { id } = await seed({ gatewayKeyRef: 71, expiresAt: at(-HOUR) });
    expect(await reapplyExpiryForStanding(id, scope, NOW)).toMatchObject({
      action: 'released',
      record: { expiresAt: null },
    });
    expect(liftedKeys()).toEqual([71]);
  });

  it('keeps the expiry answer when the lift fails', async () => {
    status = 'active';
    const { id } = await seed({ gatewayKeyRef: 72 });
    lift.mockRejectedValueOnce(new GatewayAppKeyUnavailableError('down'));
    expect(await reapplyExpiryForStanding(id, scope, NOW)).toMatchObject({
      action: 'released',
      record: { expiresAt: null },
    });
  });

  it('lifts nothing for a free builder, an unreadable plan, or a record left due', async () => {
    const live = await seed({ gatewayKeyRef: 73 });
    const due = await seed({ gatewayKeyRef: 74, expiresAt: at(-HOUR) });
    for (const plan of [null, new Error('motir-ai is down')]) {
      status = plan;
      _resetOrgPlanCache();
      await reapplyExpiryForStanding(live.id, scope, NOW);
      await reapplyExpiryForStanding(due.id, scope, NOW);
    }
    status = 'active';
    _resetOrgPlanCache();
    const expired = await seed({ gatewayKeyRef: 75, expiresAt: at(-HOUR), expiredAt: NOW });
    const releasing = await seed({
      gatewayKeyRef: 76,
      expiresAt: at(-HOUR),
      releaseStartedAt: NOW,
    });
    const keyless = await seed();
    for (const { id } of [expired, releasing, keyless]) {
      await reapplyExpiryForStanding(id, scope, NOW);
    }
    expect(lift).not.toHaveBeenCalled();
  });

  it('lifts nothing when the sweep marked the record between the read and the write', async () => {
    status = 'active';
    const { id } = await seed({ gatewayKeyRef: 77 });
    vi.spyOn(buildRecordService, 'recordExpiry').mockImplementationOnce(async () => ({
      record: { id, gatewayKeyRef: 77, expiredAt: null, releaseStartedAt: NOW } as never,
      moved: false,
    }));
    expect((await reapplyExpiryForStanding(id, scope, NOW)).action).toBe('unchanged');
    expect(lift).not.toHaveBeenCalled();
  });
});

describe('the plan-state push lifts budgets', () => {
  it('lifts every keyed app once the plan reads paid, one with no expiry included', async () => {
    const dated = await seed({ gatewayKeyRef: 81 });
    await seed({ gatewayKeyRef: 82, expiresAt: null });
    status = 'active';
    await push(true);
    // The dated app is lifted by the expiry pass and asked again by the budget pass.
    expect([...new Set(liftedKeys())]).toEqual([81, 82]);
    expect((await stored(dated.id)).expiresAt).toBeNull();
  });

  it('lifts nothing while the plan is trialing or when the seat is taken away', async () => {
    await seed({ gatewayKeyRef: 83 });
    status = 'trialing';
    await push(true);
    status = 'active';
    await push(false);
    expect(lift).not.toHaveBeenCalled();
  });

  it('succeeds and logs when the budget pass fails', async () => {
    status = 'active';
    await seed({ gatewayKeyRef: 84 });
    vi.spyOn(buildDirectlyExpiryService, 'reapplyBudgetForOrganization').mockRejectedValue(
      new Error('down'),
    );
    expect(await push(true)).toMatchObject({ aiIncludedSeat: true });
    expect(errors).toHaveBeenCalledWith(
      '[billing] app budget re-application failed after a billing push',
      expect.objectContaining({ organizationId }),
    );
  });

  it('succeeds when a key’s lift fails', async () => {
    status = 'active';
    await seed({ gatewayKeyRef: 85, expiresAt: null });
    lift.mockRejectedValue(new GatewayAppKeyRefusedError(401, 'app_key_unauthorized', 'no'));
    expect(await push(true)).toMatchObject({ aiIncludedSeat: true });
    expect(lift).toHaveBeenCalledWith(85);
  });
});

describe('the project kind', () => {
  it('leaves the expiry alone when a project becomes a regular one', async () => {
    const project = await projectsService.createProject({
      workspaceId: f.workspaceId,
      actorUserId: f.ownerId,
      name: 'Built',
      kind: 'build_directly',
    });
    const { id } = await seed({ projectId: project.id });
    await adminDb.project.update({ where: { id: project.id }, data: { kind: 'regular' } });
    expect((await stored(id)).expiresAt).toEqual(at(HOUR));
  });

  it('is on no path that lifts an expiry', () => {
    const files = execFileSync(
      'git',
      ['grep', '-l', 'buildDirectlyExpiryService', '--', 'lib', 'app'],
      {
        encoding: 'utf8',
      },
    );
    expect(files).not.toMatch(/project/i);
    const callers = execFileSync('git', ['grep', '-l', 'releaseExpiry(', '--', 'lib', 'app'], {
      encoding: 'utf8',
    });
    expect(callers.trim()).toBe('lib/services/buildDirectlyExpiryService.ts');
  });
});
