import { generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AwsSessionCredentials, type Ec2Api } from '@motir/orchestrator';
import { db } from '@/lib/db';
import { MOTIR_SYSTEM_USER_EMAIL } from '@/lib/ai/systemPrincipal';
import { LiveQuotaReadFailedError } from '@/lib/ciFleet/errors';
import {
  crossesGrowthThreshold,
  GROWTH_CLAIM_STALE_MS,
  nextQuotaStepVcpu,
} from '@/lib/ciFleet/poolGrowthPolicy';
import { SPOT_FLEET_QUOTA_CODE } from '@/lib/ciFleet/quotaCodes';
import { alertQuotaRequests } from '@/lib/services/fleetPoolGrowthPassService';
import { AWS_MEMBER_EMAIL_TEMPLATE_ENV } from '@/lib/fleetShards/awsMemberAccountPlan';
import { createAwsShardProvisioningProvider } from '@/lib/fleetShards/awsProvisioningProvider';
import { registerShardProvisioningProvider } from '@/lib/fleetShards/provisioningProviders';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { _resetProvisioningInstallationCache } from '@/lib/github/repoProvisioning';
import { fleetShardRepository } from '@/lib/repositories/fleetShardRepository';
import { fleetGrowthEventService } from '@/lib/services/fleetGrowthEventService';
import {
  fleetPoolGrowthService,
  spareReady,
  type FleetPoolGrowthDeps,
  type GrowthReading,
} from '@/lib/services/fleetPoolGrowthService';
import { fleetQuotaRaiseService } from '@/lib/services/fleetQuotaRaiseService';
import { fleetQuotaRequestService } from '@/lib/services/fleetQuotaRequestService';
import { fleetPoolStatusService } from '@/lib/services/fleetPoolStatusService';
import { fleetShardService } from '@/lib/services/fleetShardService';
import { withSystemContext } from '@/lib/workspaces/context';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  ADD_SHARD_ENTERPRISE_SLUG as SLUG,
  FakeOrganization,
  buildStacksInto,
  stubPoolDefinitionEnv,
  installAddShardGithub,
  newGithubWorld,
  type GithubWorld,
} from '../helpers/addShardFakes';
import { stubAwsManagementCredential } from '../helpers/awsRunnerRoleFake';

// ONE POOL GROWTH (Story MOTIR-9362 · MOTIR-9461), against a real database for
// the rows, the claim, the event and the audit entry, and the REAL unattended
// add-shard underneath — GitHub stubbed at `fetch`, the AWS management calls
// behind an in-memory organization, the network over the in-memory EC2.

const ec2FakePath = '../../packages/orchestrator/test/contract/awsEc2Fake';
let AwsEc2Fake: new () => Ec2Api;

const ORG = 'motir-fleet-use1-1';
const TEMPLATE = 'aws+{name}@motir.co';
const SECRETS = {
  installation: 'ghs_INSTALL_SECRET_never_printed',
  sessionKeyId: 'ASIA_SESSION_never_printed',
  sessionSecret: 'SESSION_SECRET_never_printed',
  sessionToken: 'SESSION_TOKEN_never_printed',
};
const SESSION: AwsSessionCredentials = {
  accessKeyId: SECRETS.sessionKeyId,
  secretAccessKey: SECRETS.sessionSecret,
  sessionToken: SECRETS.sessionToken,
  expiration: null,
};
const NOW = new Date('2026-10-24T12:00:00Z');

let github: GithubWorld;
let organization: FakeOrganization;
let ec2: Ec2Api;
let unregister: () => void;
let primaryId: string;
let onPool: boolean;

const deps = (now: Date = NOW): FleetPoolGrowthDeps => ({
  onPool: async () => onPool,
  now: () => now,
  raise: { management: () => organization, now: () => now },
  addSpare: {
    raise: { management: () => organization, now: () => now },
    env: { ...process.env, [AWS_MEMBER_EMAIL_TEMPLATE_ENV]: TEMPLATE },
  },
});

/** This pass's figures: the primary at `inUse` of a live `granted`. */
const reading = (inUse: number, granted = 100): GrowthReading => ({
  liveQuotas: [
    { shardId: primaryId, fleetKind: 'ci_runner', granted, changed: false, spotGranted: null },
  ],
  usage: [{ shardId: primaryId, usedVcpu: inUse }],
});

const creates = () => organization.calls.filter((c) => c === 'createOrganizationAccount');
const raises = () => organization.calls.filter((c) => c.startsWith('requestVcpuQuotaIncrease'));
const events = () => adminDb.fleetGrowthEvent.findMany({ orderBy: { createdAt: 'asc' } });
const audits = () =>
  adminDb.platformAuditLog.findMany({
    where: { action: 'fleet.pool.grow' },
    orderBy: { seq: 'asc' },
  });
const shard = (id: string) => adminDb.fleetShard.findUniqueOrThrow({ where: { id } });

/** A spare holding `vcpu` (300, the first request, by default), with a raise to 300
 *  in `status` (none for `null`). */
async function spareWithRaise(
  status: string | null,
  state: 'active' | 'provisioning' = 'active',
  vcpu = 300,
) {
  const spare = await fleetShardService.createShard({
    name: 'ci-runner-motir-spare',
    fleetKind: 'ci_runner',
    provider: 'aws',
    role: 'spare',
    state,
    githubOrg: ORG,
    githubInstallationId: '9001',
    awsAccountId: '444455556666',
    awsRegion: 'us-east-1',
    credentialRef: 'FLEET_SHARD_CI_RUNNER_SPARE',
    limits: { vcpuQuota: vcpu },
  });
  if (status) {
    const request = await fleetQuotaRequestService.createRequest({
      shardId: spare.id,
      desiredValue: 300,
      awsRequestId: 'manual-req-1',
    });
    if (status !== 'pending') {
      await fleetQuotaRequestService.recordRead(request.id, {
        status,
        grantedValue: status === 'approved' ? 300 : null,
      });
    }
  }
  return spare;
}

/** Approve every filed raise, as AWS would, and read it back. */
async function approveFiledRaises() {
  for (const id of [...organization.quotaRequests.keys()]) {
    organization.settleQuotaRequest(id, 'APPROVED');
  }
  await fleetQuotaRaiseService.refreshOpenRequests('ci_runner', {
    management: () => organization,
    now: () => NOW,
  });
}

beforeAll(async () => {
  ({ AwsEc2Fake } = (await import(/* @vite-ignore */ ec2FakePath)) as {
    AwsEc2Fake: new () => Ec2Api;
  });
});

beforeEach(async () => {
  await truncateAuthTables();
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  vi.stubEnv('GITHUB_STUDIO_APP_ID', '4445390');
  vi.stubEnv('GITHUB_STUDIO_APP_PRIVATE_KEY', privateKey);
  vi.stubEnv('GITHUB_ENTERPRISE_SLUG', SLUG);
  stubAwsManagementCredential();
  stubPoolDefinitionEnv();
  _resetInstallationTokenCache();
  _resetProvisioningInstallationCache();
  github = newGithubWorld();
  github.orgs.add(ORG);
  organization = new FakeOrganization(SESSION);
  buildStacksInto(organization, () => ec2);
  organization.quota = 5; // a new account's AWS default
  ec2 = new AwsEc2Fake();
  installAddShardGithub(github, SECRETS.installation);
  unregister = registerShardProvisioningProvider(
    createAwsShardProvisioningProvider({
      management: () => organization,
      ec2: () => ec2,
      env: () => process.env,
    }),
  );
  await createTestUser({ email: MOTIR_SYSTEM_USER_EMAIL });
  onPool = true;
  primaryId = (
    await fleetShardService.createShard({
      name: 'ci-runner-use1-1',
      fleetKind: 'ci_runner',
      provider: 'aws',
      state: 'active',
      githubOrg: ORG,
      githubInstallationId: '9001',
      awsAccountId: '111122223333',
      awsRegion: 'us-east-1',
      credentialRef: 'FLEET_SHARD_CI_RUNNER_USE1_1',
      // The STORED value — the decision must never read it.
      limits: { vcpuQuota: 640 },
    })
  ).id;
});

afterEach(() => {
  unregister();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await truncateAuthTables();
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('crossesGrowthThreshold', () => {
  it('is exactly 70% on integers', () => {
    expect(crossesGrowthThreshold(70, 100)).toBe(true);
    expect(crossesGrowthThreshold(69, 100)).toBe(false);
    expect(crossesGrowthThreshold(7, 10)).toBe(true);
    expect(crossesGrowthThreshold(140, 200)).toBe(true);
    expect(crossesGrowthThreshold(139, 200)).toBe(false);
    // A fractional reading rounds up — never under the line.
    expect(crossesGrowthThreshold(69.5, 100)).toBe(true);
  });
});

describe('growKind — the trigger', () => {
  it('at 69% answers below_threshold and writes nothing', async () => {
    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(1749, 2500), deps());

    expect(result).toEqual({ result: 'below_threshold', fleetKind: 'ci_runner', skipped: [] });
    expect(await events()).toEqual([]);
    expect(await audits()).toEqual([]);
    expect(organization.calls).toEqual([]);
  });

  it('at exactly 70% of the LIVE granted quota grows — the stored 640 is ignored', async () => {
    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(1750, 2500), deps());

    expect(result).toMatchObject({
      result: 'grown',
      outcome: 'waiting_for_quota',
      triggeringShardId: primaryId,
      vcpuInUse: 1750,
      grantedQuota: 2500,
      promotedSpareId: null,
    });
    expect(creates()).toHaveLength(1);
  });

  it('skips and reports an account whose live read failed, never comparing a stored quota', async () => {
    const result = await fleetPoolGrowthService.growKind(
      'ci_runner',
      {
        liveQuotas: [
          {
            shardId: primaryId,
            fleetKind: 'ci_runner',
            failure: new LiveQuotaReadFailedError(primaryId, 'ci-runner-use1-1', 'AccessDenied'),
          },
        ],
        usage: [{ shardId: primaryId, usedVcpu: 600 }],
      },
      deps(),
    );

    expect(result).toEqual({
      result: 'below_threshold',
      fleetKind: 'ci_runner',
      skipped: [{ shardId: primaryId, reason: 'AccessDenied' }],
    });
    expect(organization.calls).toEqual([]);
  });

  it('an account with no live reading this pass is skipped too', async () => {
    const result = await fleetPoolGrowthService.growKind(
      'ci_runner',
      { liveQuotas: [], usage: [{ shardId: primaryId, usedVcpu: 600 }] },
      deps(),
    );
    expect(result).toMatchObject({
      result: 'below_threshold',
      skipped: [{ shardId: primaryId, reason: 'no live quota read this pass' }],
    });
  });

  it('a kind still on Fly answers not_aws and touches nothing', async () => {
    onPool = false;
    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(2490, 2500), deps());

    expect(result).toMatchObject({ result: 'not_aws', fleetKind: 'ci_runner' });
    expect(result.result === 'not_aws' && result.error.code).toBe('GROWTH_KIND_NOT_AWS');
    expect(await events()).toEqual([]);
    expect(await audits()).toEqual([]);
    expect(await adminDb.fleetShard.count()).toBe(1);
    expect(organization.calls).toEqual([]);
  });
});

describe('growKind — promote or create', () => {
  it('promotes a READY spare into the shared pool and creates its replacement', async () => {
    const spare = await spareWithRaise('approved');

    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps());

    expect(result).toMatchObject({
      result: 'grown',
      outcome: 'spare_promoted',
      promotedSpareId: spare.id,
    });
    expect(await shard(spare.id)).toMatchObject({ role: 'primary', state: 'active' });
    // In a non-exempt org's selection set from the next admission.
    const shared = await withSystemContext((tx) =>
      fleetShardRepository.listActiveForKindInTx('ci_runner', ['primary'], tx),
    );
    expect(shared.map((s) => s.id)).toContain(spare.id);

    const newShardId = result.result === 'grown' ? result.newShardId : '';
    expect(await shard(newShardId)).toMatchObject({ role: 'spare', state: 'provisioning' });
    const [event] = await events();
    expect(event).toMatchObject({
      outcome: 'spare_promoted',
      spareShardId: spare.id,
      newShardId,
      triggeringShardId: primaryId,
      vcpuInUse: 2000,
      grantedQuota: 2500,
    });
    expect(await events()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  it('a person-made spare with no raise is ready when active at the kind’s target', async () => {
    const spare = await spareWithRaise(null);
    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps());
    expect(result).toMatchObject({ outcome: 'spare_promoted', promotedSpareId: spare.id });
  });

  // MOTIR-11233: AWS can apply part of an increase and close the case without
  // approving it. Readiness reads the quota the spare HOLDS, not the label.
  it.each(['denied', 'not_approved', 'case_closed', 'invalid_request'])(
    'never promotes a spare whose closed %s raise left it below the target — the next account is created',
    async (status) => {
      const spare = await spareWithRaise(status, 'provisioning', 32);

      const result = await fleetPoolGrowthService.growKind(
        'ci_runner',
        reading(2000, 2500),
        deps(),
      );

      expect(result).toMatchObject({
        result: 'grown',
        outcome: 'waiting_for_quota',
        promotedSpareId: null,
      });
      expect(await shard(spare.id)).toMatchObject({ role: 'spare', state: 'provisioning' });
      expect(creates()).toHaveLength(1);
    },
  );

  it.each(['denied', 'not_approved', 'case_closed'])(
    'promotes a spare whose closed %s raise left it at the target — not a second new account',
    async (status) => {
      const spare = await spareWithRaise(status, 'provisioning', 300);

      const result = await fleetPoolGrowthService.growKind(
        'ci_runner',
        reading(2000, 2500),
        deps(),
      );

      expect(result).toMatchObject({
        result: 'grown',
        outcome: 'spare_promoted',
        promotedSpareId: spare.id,
      });
      expect(await shard(spare.id)).toMatchObject({ role: 'primary', state: 'active' });
      // The one create is the promoted spare's replacement.
      expect(creates()).toHaveLength(1);
    },
  );

  it('never promotes a spare whose raise is pending — it is a growth in flight', async () => {
    const spare = await spareWithRaise('pending', 'provisioning');

    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps());

    expect(result).toMatchObject({ result: 'in_flight' });
    expect(await shard(spare.id)).toMatchObject({ role: 'spare' });
    expect(creates()).toHaveLength(0);
  });

  it('with no ready spare the new account joins the pool only once its raise is approved', async () => {
    const grown = await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps());
    const newShardId = grown.result === 'grown' ? grown.newShardId : '';
    expect(grown).toMatchObject({ outcome: 'waiting_for_quota' });
    expect(await shard(newShardId)).toMatchObject({ role: 'spare', state: 'provisioning' });

    // Before the raise is granted, settling changes nothing.
    expect(await fleetPoolGrowthService.settleGrantedSpares('ci_runner', deps())).toMatchObject({
      joined: [],
      readied: [],
    });

    await approveFiledRaises();
    const settled = await fleetPoolGrowthService.settleGrantedSpares('ci_runner', deps());

    expect(settled.joined).toEqual([
      { shardId: newShardId, eventId: grown.result === 'grown' ? grown.eventId : '' },
    ]);
    expect(await shard(newShardId)).toMatchObject({
      role: 'primary',
      state: 'active',
      vcpuQuota: 300,
    });
    const [event] = await events();
    expect(event).toMatchObject({ outcome: 'account_created', newShardId });
    expect(await audits()).toHaveLength(1);
  });

  it('a replacement spare becomes the kind’s ready spare once its raise is approved', async () => {
    await spareWithRaise('approved');
    const grown = await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps());
    const replacement = grown.result === 'grown' ? grown.newShardId : '';

    await approveFiledRaises();
    const settled = await fleetPoolGrowthService.settleGrantedSpares('ci_runner', deps());

    expect(settled).toMatchObject({ joined: [], readied: [replacement] });
    expect(await shard(replacement)).toMatchObject({ role: 'spare', state: 'active' });
    expect((await events())[0]).toMatchObject({ outcome: 'spare_promoted' });
  });
});

describe('settleGrantedSpares — a raise AWS closed without approving (MOTIR-11233)', () => {
  it('a provisioning spare at the target after a case_closed raise becomes the ready spare', async () => {
    const spare = await spareWithRaise('case_closed', 'provisioning', 300);

    const settled = await fleetPoolGrowthService.settleGrantedSpares('ci_runner', deps());

    expect(settled).toMatchObject({ joined: [], readied: [spare.id] });
    expect(await shard(spare.id)).toMatchObject({ role: 'spare', state: 'active' });
  });

  it('a spare below the target after a case_closed raise stays provisioning', async () => {
    const spare = await spareWithRaise('case_closed', 'provisioning', 32);
    expect(await fleetPoolGrowthService.settleGrantedSpares('ci_runner', deps())).toMatchObject({
      joined: [],
      readied: [],
    });
    expect(await shard(spare.id)).toMatchObject({ state: 'provisioning' });
  });

  it('a waiting growth’s new account joins the pool when AWS closes its raise with a partial grant', async () => {
    const grown = await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps());
    const newShardId = grown.result === 'grown' ? grown.newShardId : '';
    expect(grown).toMatchObject({ outcome: 'waiting_for_quota' });

    // AWS applies the kind's target and closes the case CASE_CLOSED, not
    // APPROVED — the shape ci-runner-pool-1 met in production.
    const newShard = await shard(newShardId);
    for (const [id, request] of organization.quotaRequests) {
      if (request.accountId === newShard.awsAccountId) {
        organization.settleQuotaRequest(id, 'CASE_CLOSED');
        organization.quotaByAccount.set(request.accountId, 300);
      }
    }
    await fleetQuotaRaiseService.refreshOpenRequests('ci_runner', {
      management: () => organization,
      now: () => NOW,
    });
    expect(await shard(newShardId)).toMatchObject({ vcpuQuota: 300 });

    const settled = await fleetPoolGrowthService.settleGrantedSpares('ci_runner', deps());

    expect(settled.joined).toEqual([
      { shardId: newShardId, eventId: grown.result === 'grown' ? grown.eventId : '' },
    ]);
    expect(await shard(newShardId)).toMatchObject({ role: 'primary', state: 'active' });
  });
});

describe('spareReady', () => {
  const closed = new Date('2026-11-01T00:00:00Z');
  const spareOf = (
    vcpuQuota: number | null,
    state: 'active' | 'provisioning' = 'provisioning',
  ) => ({
    state,
    vcpuQuota,
    fleetKind: 'ci_runner',
  });

  it('never while a raise is open, even at the target', () => {
    for (const status of ['pending', 'case_opened'] as const) {
      expect(spareReady(spareOf(300), { status, desiredValue: 200, closedAt: null })).toBe(false);
    }
  });

  it('after any closed raise, when the spare holds the kind’s target', () => {
    for (const status of [
      'approved',
      'denied',
      'not_approved',
      'case_closed',
      'invalid_request',
    ] as const) {
      expect(spareReady(spareOf(300), { status, desiredValue: 2500, closedAt: closed })).toBe(true);
    }
  });

  it('below the target only after an approved raise it already holds', () => {
    expect(
      spareReady(spareOf(64), { status: 'approved', desiredValue: 64, closedAt: closed }),
    ).toBe(true);
    expect(
      spareReady(spareOf(64), { status: 'case_closed', desiredValue: 64, closedAt: closed }),
    ).toBe(false);
    expect(
      spareReady(spareOf(32), { status: 'approved', desiredValue: 64, closedAt: closed }),
    ).toBe(false);
  });

  it('never when disabled or with no quota recorded', () => {
    const request = { status: 'case_closed' as const, desiredValue: 200, closedAt: closed };
    expect(spareReady({ ...spareOf(300), state: 'disabled' }, request)).toBe(false);
    expect(spareReady(spareOf(null), request)).toBe(false);
  });
});

describe('growKind — one growth in flight', () => {
  it('repeated calls while a growth waits on its raise create, file and write nothing more', async () => {
    const first = await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps());
    const again = await fleetPoolGrowthService.growKind('ci_runner', reading(2400, 2500), deps());
    const third = await fleetPoolGrowthService.growKind('ci_runner', reading(2490, 2500), deps());

    expect(again).toMatchObject({
      result: 'in_flight',
      eventId: first.result === 'grown' ? first.eventId : 'x',
    });
    expect(third).toMatchObject({ result: 'in_flight' });
    expect(creates()).toHaveLength(1);
    expect(raises()).toHaveLength(1);
    expect(await events()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  it('two concurrent calls produce exactly one growth', async () => {
    const results = await Promise.all([
      fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps()),
      fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps()),
    ]);

    expect(results.map((r) => r.result).sort()).toEqual(['grown', 'in_flight']);
    expect(creates()).toHaveLength(1);
    expect(raises()).toHaveLength(1);
    expect(await events()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  it('a fresh unsettled claim holds the kind; a stale one no longer does', async () => {
    const claim = await adminDb.fleetGrowthEvent.create({
      data: {
        fleetKind: 'ci_runner',
        triggeringShardId: primaryId,
        vcpuInUse: 80,
        grantedQuota: 100,
        outcome: 'waiting_for_quota',
        createdAt: new Date(NOW.getTime() - GROWTH_CLAIM_STALE_MS + 60_000),
      },
    });
    expect(await fleetGrowthEventService.hasUnfinishedGrowth('ci_runner', NOW)).toBe(true);
    expect(
      await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps()),
    ).toMatchObject({
      result: 'in_flight',
      eventId: claim.id,
    });

    const later = new Date(NOW.getTime() + 2 * 60_000);
    expect(await fleetGrowthEventService.hasUnfinishedGrowth('ci_runner', later)).toBe(false);
    expect(
      await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps(later)),
    ).toMatchObject({ result: 'grown' });
    expect(creates()).toHaveLength(1);
  });
});

describe('growKind — a refused create', () => {
  it('returns AWS’s reason and the promoted spare, writes no row and releases the claim', async () => {
    const spare = await spareWithRaise('approved');
    organization.createFailure = 'ACCOUNT_NUMBER_LIMIT_EXCEEDED';

    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps());

    expect(result).toMatchObject({
      result: 'refused',
      reason: 'ACCOUNT_NUMBER_LIMIT_EXCEEDED',
      promotedSpareId: spare.id,
      triggeringShardId: primaryId,
    });
    // The promotion stands; no new account row; the claim is gone.
    expect(await shard(spare.id)).toMatchObject({ role: 'primary', state: 'active' });
    expect(await adminDb.fleetShard.count()).toBe(2);
    expect(await events()).toEqual([]);
    expect(await audits()).toEqual([]);
    expect(raises()).toEqual([]);
    expect(await fleetGrowthEventService.hasUnfinishedGrowth('ci_runner', NOW)).toBe(false);
  });
});

/** The primary as AWS reads it this pass: `granted` On-Demand (and its row). */
async function primaryHolds(granted: number, spot: number | null = null) {
  await adminDb.fleetShard.update({
    where: { id: primaryId },
    data: { vcpuQuota: granted, vcpuSpotQuota: spot },
  });
  organization.quotaByAccount.set('111122223333', granted);
}

const DEFAULT_QUOTA_CODE = 'L-1216C47A';

const requestsOf = (shardId: string, quotaCode?: string) =>
  adminDb.fleetQuotaRequest.findMany({
    where: { shardId, ...(quotaCode ? { quotaCode } : {}) },
    orderBy: { createdAt: 'asc' },
  });

/** Close every open raise of the primary as AWS would, and read it back. */
async function settleAll(status: string, granted?: number) {
  for (const id of [...organization.quotaRequests.keys()]) {
    organization.settleQuotaRequest(id, status, granted);
  }
  await fleetQuotaRaiseService.refreshOpenRequests('ci_runner', {
    management: () => organization,
    now: () => NOW,
  });
}

describe('nextQuotaStepVcpu', () => {
  it('is 1.5x rounded up and never above the 2,500 target', () => {
    expect(nextQuotaStepVcpu(300)).toBe(450);
    expect(nextQuotaStepVcpu(5)).toBe(8);
    expect(nextQuotaStepVcpu(451)).toBe(677);
    expect(nextQuotaStepVcpu(2000)).toBe(2500);
    expect(nextQuotaStepVcpu(1667)).toBe(2500);
    expect(nextQuotaStepVcpu(2499)).toBe(2500);
  });
});

describe('growKind — a raise in place (MOTIR-12967)', () => {
  it('an account at 70% of 300 files a raise to 450 and no account is created', async () => {
    await primaryHolds(300);

    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(210, 300), deps());

    expect(result).toMatchObject({ result: 'raised', outcome: 'waiting_for_quota' });
    expect(creates()).toHaveLength(0);
    expect(await adminDb.fleetShard.count()).toBe(1);
    const [onDemand] = await requestsOf(primaryId, DEFAULT_QUOTA_CODE);
    expect(onDemand).toMatchObject({ desiredValue: 450, requestedFrom: 300 });
  });

  it('from 2,000 the request is for 2,500, not 3,000', async () => {
    await primaryHolds(2000);
    await fleetPoolGrowthService.growKind('ci_runner', reading(1400, 2000), deps());
    const [onDemand] = await requestsOf(primaryId, DEFAULT_QUOTA_CODE);
    expect(onDemand!.desiredValue).toBe(2500);
  });

  it('with a raise already open the next pass files nothing and writes no row', async () => {
    await primaryHolds(300);
    await fleetPoolGrowthService.growKind('ci_runner', reading(210, 300), deps());
    const filed = raises().length;

    const again = await fleetPoolGrowthService.growKind('ci_runner', reading(250, 300), deps());

    expect(again).toMatchObject({ result: 'held', why: 'raise_open', eventId: null });
    expect(raises()).toHaveLength(filed);
    expect(creates()).toHaveLength(0);
    expect(await events()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  it('a CI account raises Spot and On-Demand to the same value', async () => {
    await primaryHolds(300, 32);
    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(210, 300), deps());
    expect(
      result.result === 'raised' && result.raises.map((r) => [r.quotaCode, r.from, r.to]),
    ).toEqual([
      [DEFAULT_QUOTA_CODE, 300, 450],
      [SPOT_FLEET_QUOTA_CODE, 32, 450],
    ]);
    expect(await requestsOf(primaryId, SPOT_FLEET_QUOTA_CODE)).toHaveLength(1);
  });

  it('files no Spot raise when the Spot quota already holds the value', async () => {
    await primaryHolds(300, 450);
    await fleetPoolGrowthService.growKind('ci_runner', reading(210, 300), deps());
    expect(await requestsOf(primaryId, SPOT_FLEET_QUOTA_CODE)).toHaveLength(0);
  });

  it('an agent account raises On-Demand only', async () => {
    const agent = await fleetShardService.createShard({
      name: 'agent-use1-1',
      fleetKind: 'agent_instance',
      provider: 'aws',
      state: 'active',
      githubOrg: ORG,
      githubInstallationId: '9001',
      awsAccountId: '777788889999',
      awsRegion: 'us-east-1',
      credentialRef: 'FLEET_SHARD_AGENT_USE1_1',
      limits: { vcpuQuota: 300 },
    });
    organization.quotaByAccount.set('777788889999', 300);
    const result = await fleetPoolGrowthService.growKind(
      'agent_instance',
      {
        liveQuotas: [
          {
            shardId: agent.id,
            fleetKind: 'agent_instance',
            granted: 300,
            changed: false,
            spotGranted: 32,
          },
        ],
        usage: [{ shardId: agent.id, usedVcpu: 210 }],
      },
      deps(),
    );
    expect(result).toMatchObject({ result: 'raised' });
    expect(await requestsOf(agent.id)).toHaveLength(1);
    expect(await requestsOf(agent.id, SPOT_FLEET_QUOTA_CODE)).toHaveLength(0);
  });

  it('a full account at the target hands the raise to the fullest account below it', async () => {
    await primaryHolds(2500);
    const other = await fleetShardService.createShard({
      name: 'ci-runner-use1-2',
      fleetKind: 'ci_runner',
      provider: 'aws',
      state: 'active',
      githubOrg: ORG,
      githubInstallationId: '9001',
      awsAccountId: '555566667777',
      awsRegion: 'us-east-1',
      credentialRef: 'FLEET_SHARD_CI_RUNNER_USE1_2',
      limits: { vcpuQuota: 300 },
    });
    organization.quotaByAccount.set('555566667777', 300);
    const result = await fleetPoolGrowthService.growKind(
      'ci_runner',
      {
        liveQuotas: [
          {
            shardId: primaryId,
            fleetKind: 'ci_runner',
            granted: 2500,
            changed: false,
            spotGranted: 2500,
          },
          {
            shardId: other.id,
            fleetKind: 'ci_runner',
            granted: 300,
            changed: false,
            spotGranted: 32,
          },
        ],
        usage: [
          { shardId: primaryId, usedVcpu: 1800 },
          { shardId: other.id, usedVcpu: 100 },
        ],
      },
      deps(),
    );
    expect(result).toMatchObject({ result: 'raised', triggeringShardId: primaryId });
    expect(await requestsOf(other.id, DEFAULT_QUOTA_CODE)).toHaveLength(1);
    expect(await requestsOf(primaryId)).toHaveLength(0);
    expect(creates()).toHaveLength(0);
  });

  it('with every shared account at 2,500 and one at 70% a new account is created', async () => {
    await primaryHolds(2500);
    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(1750, 2500), deps());
    expect(result).toMatchObject({ result: 'grown' });
    expect(creates()).toHaveLength(1);
  });

  it('holds, creating nothing, while a shared account cannot be read', async () => {
    const other = await fleetShardService.createShard({
      name: 'ci-runner-use1-2',
      fleetKind: 'ci_runner',
      provider: 'aws',
      state: 'active',
      githubOrg: ORG,
      githubInstallationId: '9001',
      awsAccountId: '555566667777',
      awsRegion: 'us-east-1',
      credentialRef: 'FLEET_SHARD_CI_RUNNER_USE1_2',
      limits: { vcpuQuota: 2500 },
    });
    const result = await fleetPoolGrowthService.growKind(
      'ci_runner',
      {
        liveQuotas: [
          {
            shardId: primaryId,
            fleetKind: 'ci_runner',
            granted: 2500,
            changed: false,
            spotGranted: null,
          },
          {
            shardId: other.id,
            fleetKind: 'ci_runner',
            failure: new LiveQuotaReadFailedError(other.id, 'ci-runner-use1-2', 'AccessDenied'),
          },
        ],
        usage: [{ shardId: primaryId, usedVcpu: 1800 }],
      },
      deps(),
    );
    expect(result).toMatchObject({ result: 'held', why: 'unreadable_account' });
    expect(creates()).toHaveLength(0);
  });

  it('promotes a ready spare and creates no replacement while a shared account is below 2,500', async () => {
    await primaryHolds(300);
    const spare = await spareWithRaise('approved');

    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(210, 300), deps());

    expect(result).toMatchObject({
      result: 'raised',
      outcome: 'spare_promoted',
      promotedSpareId: spare.id,
    });
    expect(await shard(spare.id)).toMatchObject({ role: 'primary', state: 'active' });
    expect(creates()).toHaveLength(0);
  });

  it('promotes a ready spare even when the raise is already open', async () => {
    await primaryHolds(300);
    await fleetPoolGrowthService.growKind('ci_runner', reading(210, 300), deps());
    const spare = await spareWithRaise('approved');

    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(250, 300), deps());

    expect(result).toMatchObject({
      result: 'held',
      why: 'raise_open',
      promotedSpareId: spare.id,
    });
    expect(await events()).toHaveLength(2);
    expect(creates()).toHaveLength(0);
  });

  it('shows the account, the old value and the requested value in the history and the audit log', async () => {
    await primaryHolds(300, 32);
    await fleetPoolGrowthService.growKind('ci_runner', reading(210, 300), deps());

    const [event] = await events();
    expect(event!.reason).toContain('ci-runner-use1-1 On-Demand vCPU quota 300 to 450');
    expect(event!.reason).toContain('Spot vCPU quota 32 to 450');
    const [audit] = await audits();
    expect(audit!.metadata).toMatchObject({
      raises: [
        { shardName: 'ci-runner-use1-1', quotaCode: DEFAULT_QUOTA_CODE, from: 300, to: 450 },
        { shardName: 'ci-runner-use1-1', quotaCode: SPOT_FLEET_QUOTA_CODE, from: 32, to: 450 },
      ],
    });
    // The admin growth history reads the stored raises, not the reason text.
    const [shown] = await fleetPoolStatusService.listGrowthEvents('ci_runner');
    expect(shown!.raises).toEqual([
      { account: 'ci-runner-use1-1', quota: 'on_demand', from: 300, to: 450 },
      { account: 'ci-runner-use1-1', quota: 'spot', from: 32, to: 450 },
    ]);
  });

  it('reads no raises from a growth event that stored none or a malformed value', async () => {
    const base = {
      fleetKind: 'ci_runner',
      vcpuInUse: 1,
      grantedQuota: 2,
      outcome: 'refused' as const,
    };
    await adminDb.fleetGrowthEvent.create({ data: base });
    await adminDb.fleetGrowthEvent.create({
      data: { ...base, raises: [null, { account: 5, to: 1 }, { account: 'a', to: 'x' }, 7] },
    });
    await adminDb.fleetGrowthEvent.create({ data: { ...base, raises: { account: 'a', to: 1 } } });
    const shown = await fleetPoolStatusService.listGrowthEvents('ci_runner');
    expect(shown.map((e) => e.raises)).toEqual([[], [], []]);
  });

  it('a raise AWS denies alerts once, repeats no request and creates no account', async () => {
    await primaryHolds(300);
    await fleetPoolGrowthService.growKind('ci_runner', reading(210, 300), deps());
    await settleAll('DENIED');
    const filed = raises().length;
    const alerts: unknown[] = [];

    expect(await alertQuotaRequests(NOW, (a) => void alerts.push(a))).toBeGreaterThan(0);
    const before = alerts.length;
    expect(await alertQuotaRequests(NOW, (a) => void alerts.push(a))).toBe(0);
    const again = await fleetPoolGrowthService.growKind('ci_runner', reading(250, 300), deps());

    expect(alerts.length).toBe(before);
    expect(again).toMatchObject({ result: 'held', why: 'no_increase' });
    expect(raises()).toHaveLength(filed);
    expect(creates()).toHaveLength(0);
  });

  it('a raise closed with no increase alerts once and is not repeated', async () => {
    await primaryHolds(300);
    await fleetPoolGrowthService.growKind('ci_runner', reading(210, 300), deps());
    await settleAll('CASE_CLOSED');
    const filed = raises().length;
    const alerts: unknown[] = [];

    expect(await alertQuotaRequests(NOW, (a) => void alerts.push(a))).toBe(1);
    expect(await alertQuotaRequests(NOW, (a) => void alerts.push(a))).toBe(0);
    expect(
      await fleetPoolGrowthService.growKind('ci_runner', reading(250, 300), deps()),
    ).toMatchObject({ result: 'held', why: 'no_increase' });
    expect(raises()).toHaveLength(filed);
  });

  it('a raise granted in part makes the next step 1.5x the granted value', async () => {
    await primaryHolds(300);
    await fleetPoolGrowthService.growKind('ci_runner', reading(210, 300), deps());
    // AWS applies 400 of the 450 and closes the case.
    organization.quotaByAccount.set('111122223333', 400);
    await settleAll('CASE_CLOSED', 400);
    await adminDb.fleetShard.update({ where: { id: primaryId }, data: { vcpuQuota: 400 } });
    expect(await alertQuotaRequests(NOW, () => undefined)).toBe(0);

    const next = await fleetPoolGrowthService.growKind('ci_runner', reading(280, 400), deps());

    expect(next).toMatchObject({ result: 'raised' });
    const closed = await requestsOf(primaryId, DEFAULT_QUOTA_CODE);
    expect(closed[0]).toMatchObject({ grantedValue: null, appliedValue: 400 });
    expect(closed[1]).toMatchObject({ desiredValue: 600, requestedFrom: 400 });
  });

  it('answers refused, creating nothing, when the raise cannot be filed', async () => {
    await primaryHolds(300);
    organization.requestFailure = new Error('ServiceException');
    const result = await fleetPoolGrowthService.growKind('ci_runner', reading(210, 300), deps());
    expect(result).toMatchObject({ result: 'refused' });
    expect(creates()).toHaveLength(0);
  });
});

describe('no secret leaves the growth', () => {
  it('appears in no result, event, audit row or log line', async () => {
    const logs: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => void logs.push(args));
    }
    await spareWithRaise('approved');
    const grown = await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps());
    organization.createFailure = 'ACCOUNT_NUMBER_LIMIT_EXCEEDED';
    await approveFiledRaises();
    await fleetPoolGrowthService.settleGrantedSpares('ci_runner', deps());
    const refused = await fleetPoolGrowthService.growKind('ci_runner', reading(2000, 2500), deps());

    const outputs = JSON.stringify([grown, refused, await events(), await audits(), logs]);
    for (const secret of Object.values(SECRETS)) expect(outputs).not.toContain(secret);
    vi.restoreAllMocks();
  });
});
