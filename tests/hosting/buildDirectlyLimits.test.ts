import { readFileSync } from 'node:fs';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { db } from '@/lib/db';
import {
  BUILD_DIRECTLY_LIMITS,
  KEY_ROTATION_HORIZON_MS,
  ORDINARY_APP_CREDIT_BUDGET,
  limitsFor,
} from '@/lib/hosting/buildDirectlyLimits';
import { projectMembershipRepository } from '@/lib/repositories/projectMembershipRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import * as orgPlanReader from '@/lib/services/orgPlanReader';
import type { OrgPlanRead } from '@/lib/services/orgPlanReader';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// The limits table and the one standing read (MOTIR-13389), and the budget the organisation's
// plan decides (MOTIR-13551). The workspace and membership reads run against the real
// database; only the remote plan read is stubbed, at the `readOrgPlan` seam.

const DAY_MS = 24 * 60 * 60 * 1000;

let f: Awaited<ReturnType<typeof makeWorkItemFixture>>;
let readPlan: MockInstance<typeof orgPlanReader.readOrgPlan>;

const subscription = (status: string | null) =>
  ({ kind: 'subscription', subscription: { status } }) as unknown as OrgPlanRead;
const plan = (read: OrgPlanRead) => readPlan.mockResolvedValue(read);
const builder = () => ({ userId: f.ownerId, workspaceId: f.workspaceId });
const organizationId = async () =>
  (await adminDb.workspace.findUniqueOrThrow({ where: { id: f.workspaceId } })).organizationId;

const PLAN_HELD: Array<[string, OrgPlanRead]> = [
  ['a live subscription', subscription('active')],
  ['a past-due subscription', subscription('past_due')],
  ['an exempt organisation', { kind: 'exempt' }],
];
const NO_PLAN = ['trialing', 'canceled', null];

beforeEach(async () => {
  await truncateAuthTables();
  f = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  await adminDb.projectMembership.deleteMany({ where: { userId: f.ownerId } });
  readPlan = vi.spyOn(orgPlanReader, 'readOrgPlan');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const OUT_OF_SCOPE = {
  inScope: false,
  lifetimeMs: null,
  liveAppCap: null,
  perAppCreditBudget: ORDINARY_APP_CREDIT_BUDGET,
  keyExpiryHorizonMs: KEY_ROTATION_HORIZON_MS,
  standingUnreadable: false,
};
const freeRow = () => ({ ...BUILD_DIRECTLY_LIMITS.free });
const FAILED_CLOSED = () => ({
  standing: 'unknown',
  inScope: true,
  ...freeRow(),
  keyExpiryHorizonMs: KEY_ROTATION_HORIZON_MS,
  standingUnreadable: true,
});

describe('the table', () => {
  it('holds the starting values, frozen', () => {
    expect(BUILD_DIRECTLY_LIMITS).toEqual({
      free: { lifetimeMs: 30 * DAY_MS, liveAppCap: 3, perAppCreditBudget: 1_500_000 },
    });
    expect(Object.isFrozen(BUILD_DIRECTLY_LIMITS)).toBe(true);
    expect(Object.isFrozen(BUILD_DIRECTLY_LIMITS.free)).toBe(true);
    expect(ORDINARY_APP_CREDIT_BUDGET).toBe(2_500_000);
    expect(KEY_ROTATION_HORIZON_MS).toBe(30 * DAY_MS);
  });

  it('reads no session, use case or project kind', () => {
    const source = readFileSync('lib/hosting/buildDirectlyLimits.ts', 'utf8');
    const imports = source.split('\n').filter((line) => line.includes(' from '));
    expect(imports.join('\n')).not.toMatch(/auth|session|UseCase|vocabulary|projectKind/i);
  });
});

describe('limitsFor', () => {
  it.each(NO_PLAN)('gives a free account (%s) the free row', async (status) => {
    plan(subscription(status));
    expect(await limitsFor(builder())).toEqual({
      standing: 'free',
      inScope: true,
      ...freeRow(),
      keyExpiryHorizonMs: KEY_ROTATION_HORIZON_MS,
      standingUnreadable: false,
    });
    expect(readPlan).toHaveBeenCalledTimes(1);
    expect(readPlan).toHaveBeenCalledWith(await organizationId());
  });

  it.each(PLAN_HELD)('puts %s out of scope, with no budget of its own', async (_name, read) => {
    plan(read);
    const limits = await limitsFor(builder());
    expect(limits).toEqual({ standing: 'paying', ...OUT_OF_SCOPE, perAppCreditBudget: null });
    expect(limits.perAppCreditBudget).not.toBe(ORDINARY_APP_CREDIT_BUDGET);
    expect(readPlan).toHaveBeenCalledTimes(1);
  });

  it.each(PLAN_HELD)(
    'reads the plan for a project member too, and %s removes the budget',
    async (_name, read) => {
      plan(read);
      await addToProject();
      const limits = await limitsFor(builder());
      expect(limits).toEqual({ standing: 'member', ...OUT_OF_SCOPE, perAppCreditBudget: null });
      expect(limits.perAppCreditBudget).not.toBe(ORDINARY_APP_CREDIT_BUDGET);
      expect(readPlan).toHaveBeenCalledTimes(1);
      expect(readPlan).toHaveBeenCalledWith(await organizationId());
    },
  );

  it.each(NO_PLAN)(
    'keeps the ordinary budget for a member whose organisation has no plan (%s)',
    async (status) => {
      plan(subscription(status));
      await addToProject();
      expect(await limitsFor(builder())).toEqual({ standing: 'member', ...OUT_OF_SCOPE });
      expect(readPlan).toHaveBeenCalledTimes(1);
    },
  );

  it('does not count a membership of an archived project', async () => {
    plan(subscription(null));
    await addToProject();
    await adminDb.project.update({
      where: { id: f.projectId },
      data: { archivedAt: new Date() },
    });
    expect((await limitsFor(builder())).standing).toBe('free');
  });

  it('does not count a membership in another workspace', async () => {
    plan(subscription(null));
    const other = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    await adminDb.projectMembership.create({
      data: {
        userId: f.ownerId,
        workspaceId: other.workspaceId,
        projectId: other.projectId,
      },
    });
    expect((await limitsFor(builder())).standing).toBe('free');
  });
});

async function addToProject() {
  await adminDb.projectMembership.create({
    data: {
      userId: f.ownerId,
      workspaceId: f.workspaceId,
      projectId: f.projectId,
    },
  });
}

describe('a standing that cannot be read', () => {
  it('fails closed on an unknown plan', async () => {
    plan({ kind: 'unknown' });
    expect(await limitsFor(builder())).toEqual(FAILED_CLOSED());
    expect(readPlan).toHaveBeenCalledTimes(1);
  });

  it('keeps the ordinary budget for a member whose plan cannot be read', async () => {
    plan({ kind: 'unknown' });
    await addToProject();
    expect(await limitsFor(builder())).toEqual({ standing: 'member', ...OUT_OF_SCOPE });
    expect(readPlan).toHaveBeenCalledTimes(1);
  });

  it('fails closed to the free row when the plan read throws for a member', async () => {
    readPlan.mockRejectedValue(new Error('down'));
    await addToProject();
    expect(await limitsFor(builder())).toEqual(FAILED_CLOSED());
  });

  it('keeps the ordinary budget for a member of a workspace that names no organisation', async () => {
    plan({ kind: 'exempt' });
    await addToProject();
    vi.spyOn(workspaceRepository, 'findOrganizationId').mockResolvedValue(null);
    expect(await limitsFor(builder())).toEqual({ standing: 'member', ...OUT_OF_SCOPE });
    expect(readPlan).not.toHaveBeenCalled();
  });

  it('fails closed when the workspace names no organisation', async () => {
    plan({ kind: 'exempt' });
    expect(await limitsFor({ userId: f.ownerId, workspaceId: 'no-such-workspace' })).toEqual(
      FAILED_CLOSED(),
    );
    expect(readPlan).not.toHaveBeenCalled();
  });

  it.each([
    ['membership', projectMembershipRepository, 'findProjectsByUserInWorkspace'],
    ['organisation', workspaceRepository, 'findOrganizationId'],
  ] as const)('fails closed when the %s read throws', async (_name, repository, method) => {
    plan({ kind: 'exempt' });
    const reads = repository as unknown as Record<string, () => Promise<unknown>>;
    vi.spyOn(reads, method).mockRejectedValue(new Error('down'));
    expect(await limitsFor(builder())).toEqual(FAILED_CLOSED());
  });

  it('fails closed on a thrown value that is not an error', async () => {
    readPlan.mockRejectedValue('down');
    expect(await limitsFor(builder())).toEqual(FAILED_CLOSED());
  });
});
