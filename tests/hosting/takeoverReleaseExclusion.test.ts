import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/jobs/sendEvent', () => ({ sendEvent: vi.fn(async () => undefined) }));

import { resetOwnedOrgCache } from '@/lib/ciMetering/ownedOrgs';
import { db } from '@/lib/db';
import * as appKeyClient from '@/lib/gateway/appKeyClient';
import { ApplicationReleaseInProgressError } from '@/lib/hosting/errors';
import { getHostingDeployPort, resetHostingFakes } from '@/lib/orchestrator/hosting';
import { hostedApplicationRepository } from '@/lib/repositories/hostedApplicationRepository';
import { buildRecordService } from '@/lib/services/buildRecordService';
import { directBuildExpirySweepService } from '@/lib/services/directBuildExpirySweepService';
import { hostedApplicationHandoverService } from '@/lib/services/hostedApplicationHandoverService';
import * as orgPlanReader from '@/lib/services/orgPlanReader';
import { takeoverReleaseExclusionService } from '@/lib/services/takeoverReleaseExclusionService';
import {
  runHandoverStep,
  tenantAccountHandoverService as handover,
} from '@/lib/services/tenantAccountHandoverService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  GITHUB_OWNER,
  OWNER_EMAIL,
  createHandoverFakes,
  seedHandoverWorld,
} from '../helpers/tenantHandoverFixtures';

// AN EXPIRY RELEASE AND A TAKEOVER NEVER HOLD ONE APPLICATION TOGETHER (MOTIR-13526), over
// the real Postgres: both sides take the application's row lock in the transaction that
// makes their claim, so the races here are real ones. The gateway is a spy and the hosting
// provider is the orchestrator's fake.

const NOW = new Date('2026-12-24T12:00:00.000Z');
const PAST = new Date('2026-12-24T11:00:00.000Z');

const { releaseOne } = directBuildExpirySweepService;
const { prepareForTransfer, startGrace } = hostedApplicationHandoverService;

let fx: WorkItemFixture;
let calls: string[];
let seq = 0;

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv('GITHUB_FALLBACK_ORG', 'motir-projects');
  resetHostingFakes();
  resetOwnedOrgCache();
  fx = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  calls = [];
  vi.spyOn(orgPlanReader, 'readOrgPlan').mockImplementation(
    async () => ({ kind: 'subscription', subscription: { status: null } }) as never,
  );
  vi.spyOn(appKeyClient, 'revokeGatewayAppKey').mockImplementation(async (keyId) => {
    calls.push(`revoke:${keyId}`);
    return { keyId, revoked: 1 };
  });
  const port = getHostingDeployPort('fly');
  const destroy = port.destroyApp.bind(port);
  vi.spyOn(port, 'destroyApp').mockImplementation(async (input) => {
    calls.push(`destroy:${input.appRef}`);
    return destroy(input);
  });
  const revokeCredentials = port.revokeDeployCredentials.bind(port);
  vi.spyOn(port, 'revokeDeployCredentials').mockImplementation(async (input) => {
    calls.push('withdraw_credentials');
    return revokeCredentials(input);
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetOwnedOrgCache();
});

afterAll(async () => {
  await truncateAuthTables();
  await db.$disconnect();
  await adminDb.$disconnect();
});

interface SeedOptions {
  appState?: 'live' | 'handing_over' | 'grace' | 'handed_over';
  releaseStartedAt?: Date | null;
  expiredAt?: Date | null;
}

/** One directly built app that is due: its repository row (never realized on GitHub, so
 *  nothing here reaches it), its Fly application and its build record. */
async function seedApp(o: SeedOptions = {}) {
  seq += 1;
  const name = `app-${seq}`;
  const row = await adminDb.projectRepo.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      role: 'web',
      name,
      position: `x${seq}`,
      seedSource: 'initialised',
      state: 'created',
    },
  });
  const app = await adminDb.hostedApplication.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      projectRepositoryId: row.id,
      target: 'fly',
      slug: name,
      state: o.appState ?? 'live',
      productionAppName: `mh-${name}`,
      productionAddress: `${name}.motir.site`,
    },
  });
  const record = await adminDb.buildRecord.create({
    data: {
      workspaceId: fx.workspaceId,
      userId: fx.ownerId,
      projectId: fx.projectId,
      choiceId: `choice-${seq}`,
      outcome: 'launched',
      claimedAt: PAST,
      gatewayKeyRef: 100 + seq,
      repositoryId: row.id,
      expiresAt: PAST,
      releaseStartedAt: o.releaseStartedAt ?? null,
      expiredAt: o.expiredAt ?? null,
    },
  });
  return {
    name,
    rowId: row.id,
    applicationId: app.id,
    keyRef: record.gatewayKeyRef,
    due: { recordId: record.id, workspaceId: fx.workspaceId },
  };
}

type App = Awaited<ReturnType<typeof seedApp>>;
const recordOf = (a: App) =>
  adminDb.buildRecord.findUniqueOrThrow({ where: { id: a.due.recordId } });
const stateOf = async (a: App) =>
  (await adminDb.hostedApplication.findUniqueOrThrow({ where: { id: a.applicationId } })).state;

/**
 * THE INVARIANT: exactly one side holds the application. The release holds it once its
 * record is marked begun; the takeover while the application reads a takeover state.
 */
async function holderOf(a: App): Promise<'release' | 'takeover' | 'both' | 'neither'> {
  const begun = (await recordOf(a)).releaseStartedAt !== null;
  const taken = ['handing_over', 'grace'].includes(await stateOf(a));
  if (begun && taken) return 'both';
  if (begun) return 'release';
  return taken ? 'takeover' : 'neither';
}

describe('a takeover of an application whose release has begun', () => {
  it('is refused before its transfer, with nothing written and nothing withdrawn', async () => {
    const app = await seedApp({ releaseStartedAt: PAST });
    const error = await prepareForTransfer(app.rowId).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApplicationReleaseInProgressError);
    expect(error).toMatchObject({
      code: 'APPLICATION_RELEASE_IN_PROGRESS',
      applicationId: app.applicationId,
    });
    expect(await stateOf(app)).toBe('live');
    expect(calls).toEqual([]);
  });

  it('does not start a grace window, and tells the caller why', async () => {
    const app = await seedApp({ releaseStartedAt: PAST });
    expect(await startGrace(app.rowId, NOW)).toEqual({
      outcome: 'release_in_progress',
      applicationId: app.applicationId,
      notice: null,
    });
    expect(await stateOf(app)).toBe('live');
  });

  it('is refused by the state move itself, whatever state it asks for', async () => {
    const app = await seedApp({ releaseStartedAt: PAST });
    const subject = { id: app.applicationId, projectRepositoryId: app.rowId };
    for (const to of ['handing_over', 'grace', 'handed_over'] as const) {
      await expect(
        withWorkspaceServiceContext(fx.workspaceId, (tx) =>
          takeoverReleaseExclusionService.move(subject, ['live', 'handing_over'], to, {}, tx),
        ),
      ).rejects.toBeInstanceOf(ApplicationReleaseInProgressError);
    }
    expect(await stateOf(app)).toBe('live');
  });

  it('goes on for an application the takeover already holds', async () => {
    // A release marked begun beside a takeover is a state only older code could leave. The
    // takeover holds the application, and its repository may have moved already.
    const app = await seedApp({ appState: 'handing_over', releaseStartedAt: PAST });
    expect(await prepareForTransfer(app.rowId)).toEqual({
      outcome: 'prepared',
      applicationId: app.applicationId,
    });
    expect((await startGrace(app.rowId, NOW)).outcome).toBe('started');
    expect(await stateOf(app)).toBe('grace');
  });

  it.each([
    ['a release not begun', { releaseStartedAt: null, expiredAt: null }],
    ['a release that has finished', { releaseStartedAt: PAST, expiredAt: PAST }],
  ] as const)('is not refused by %s', async (_name, record) => {
    const app = await seedApp(record);
    expect(await prepareForTransfer(app.rowId)).toEqual({
      outcome: 'prepared',
      applicationId: app.applicationId,
    });
    expect(await stateOf(app)).toBe('handing_over');
    expect(calls).toEqual(['withdraw_credentials']);
  });

  it('is not refused by the release of another repository', async () => {
    await seedApp({ releaseStartedAt: PAST });
    const app = await seedApp();
    expect((await prepareForTransfer(app.rowId)).outcome).toBe('prepared');
  });
});

describe('the two crossing', () => {
  it('a takeover that takes the application after the sweep read it stops the release before it begins', async () => {
    const app = await seedApp();
    const read = hostedApplicationRepository.findTeardownByProjectRepository;
    vi.spyOn(hostedApplicationRepository, 'findTeardownByProjectRepository').mockImplementationOnce(
      async (...args) => {
        const seen = await read(...args);
        await prepareForTransfer(app.rowId);
        return seen;
      },
    );
    calls = [];
    expect(await releaseOne(app.due, NOW)).toBe('in_takeover');
    // The key is kept and nothing is destroyed: the takeover holds the whole app.
    expect(calls).toEqual(['withdraw_credentials']);
    expect(await holderOf(app)).toBe('takeover');
    expect((await recordOf(app)).expiredAt).toBeNull();
  });

  it('a takeover that arrives once the release has begun is refused, and the release finishes', async () => {
    const app = await seedApp();
    let refusal: unknown = null;
    vi.mocked(appKeyClient.revokeGatewayAppKey).mockImplementationOnce(async (keyId) => {
      calls.push(`revoke:${keyId}`);
      refusal = await prepareForTransfer(app.rowId).catch((e: unknown) => e);
      return { keyId, revoked: 1 };
    });
    expect(await releaseOne(app.due, NOW)).toBe('released');
    expect(refusal).toBeInstanceOf(ApplicationReleaseInProgressError);
    expect(calls).toEqual([`revoke:${app.keyRef}`, `destroy:mh-${app.name}`]);
    expect(await stateOf(app)).toBe('handed_over');
    expect((await recordOf(app)).expiredAt).toEqual(NOW);
  });

  it('a takeover that arrives while the app is being destroyed is refused too', async () => {
    const app = await seedApp();
    let refusal: unknown = null;
    const port = getHostingDeployPort('fly');
    const destroy = vi.mocked(port.destroyApp).getMockImplementation()!;
    vi.mocked(port.destroyApp).mockImplementationOnce(async (input) => {
      refusal = await prepareForTransfer(app.rowId).catch((e: unknown) => e);
      return destroy(input);
    });
    expect(await releaseOne(app.due, NOW)).toBe('released');
    expect(refusal).toBeInstanceOf(ApplicationReleaseInProgressError);
    expect(calls).not.toContain('withdraw_credentials');
    expect(await stateOf(app)).toBe('handed_over');
  });

  it('a takeover that read the application before a release finished finds it gone, and withdraws nothing', async () => {
    const app = await seedApp();
    const read = hostedApplicationRepository.findByProjectRepository;
    vi.spyOn(hostedApplicationRepository, 'findByProjectRepository').mockImplementationOnce(
      async (...args) => {
        const seen = await read(...args);
        expect(await releaseOne(app.due, NOW)).toBe('released');
        return seen;
      },
    );
    calls = [];
    expect(await prepareForTransfer(app.rowId)).toEqual({ outcome: 'past_transfer' });
    // Only the release's own calls: the takeover withdrew no credentials.
    expect(calls).not.toContain('withdraw_credentials');
    expect(calls.some((call) => call.startsWith('destroy:'))).toBe(true);
    expect(await stateOf(app)).toBe('handed_over');
  });

  it('started at the same moment, exactly one of them holds the application, every time', async () => {
    const winners = new Set<string>();
    for (let round = 0; round < 12; round += 1) {
      const app = await seedApp();
      calls = [];
      // Alternate who is called first, so neither side wins by its place in the line.
      const sides = [() => releaseOne(app.due, NOW), () => prepareForTransfer(app.rowId)] as const;
      const [first, second] = round % 2 === 0 ? [0, 1] : [1, 0];
      const settled = await Promise.allSettled([sides[first]!(), sides[second]!()]);
      const release = settled[round % 2 === 0 ? 0 : 1]!;
      const takeover = settled[round % 2 === 0 ? 1 : 0]!;

      const holder = await holderOf(app);
      winners.add(holder);
      if (holder === 'takeover') {
        // The release never began: the key is kept and nothing was destroyed.
        expect(release).toMatchObject({ status: 'fulfilled', value: 'in_takeover' });
        expect(takeover).toMatchObject({ status: 'fulfilled', value: { outcome: 'prepared' } });
        expect(calls).toEqual(['withdraw_credentials']);
        expect((await recordOf(app)).expiredAt).toBeNull();
      } else {
        // The release won and finished, and the takeover withdrew nothing: it was refused
        // while the release ran, or found the application gone once it had finished.
        expect(holder).toBe('release');
        expect(release).toMatchObject({ status: 'fulfilled', value: 'released' });
        if (takeover.status === 'rejected') {
          expect(takeover.reason).toBeInstanceOf(ApplicationReleaseInProgressError);
        } else {
          expect(takeover.value).toEqual({ outcome: 'past_transfer' });
        }
        expect(calls).toEqual([`revoke:${app.keyRef}`, `destroy:mh-${app.name}`]);
        expect(await stateOf(app)).toBe('handed_over');
      }
    }
    expect([...winners].every((w) => w === 'release' || w === 'takeover')).toBe(true);
  });

  it('the mark is not written while a takeover holds the application, and the record stays due', async () => {
    const app = await seedApp({ appState: 'grace' });
    const begun = await buildRecordService.beginRelease(app.due.recordId, NOW, app.due, (tx) =>
      takeoverReleaseExclusionService.lockAndCheckTakeover(app.applicationId, tx),
    );
    expect(begun).toMatchObject({ moved: false, held: true });
    expect(begun.record.releaseStartedAt).toBeNull();
    expect(await directBuildExpirySweepService.listDue(NOW)).toEqual([app.due]);
  });

  it('an application that is gone holds nothing, and the release begins', async () => {
    const app = await seedApp();
    const begun = await buildRecordService.beginRelease(app.due.recordId, NOW, app.due, (tx) =>
      takeoverReleaseExclusionService.lockAndCheckTakeover('no-such-application', tx),
    );
    expect(begun).toMatchObject({ moved: true, held: false });
  });
});

describe('the AWS account handover', () => {
  it('fails open_upstream for an app whose release has begun, opening nothing, and resumes once it has finished', async () => {
    const world = await seedHandoverWorld();
    const fakes = createHandoverFakes(world);
    await fakes.seedStacks();
    const [shop] = world.apps;
    const record = await adminDb.buildRecord.create({
      data: {
        workspaceId: shop!.workspaceId,
        userId: world.fx.ownerId,
        projectId: world.fx.projectId,
        choiceId: 'choice-aws',
        outcome: 'launched',
        claimedAt: PAST,
        repositoryId: shop!.repoId,
        expiresAt: PAST,
        releaseStartedAt: PAST,
      },
    });
    const drain = async () => {
      for (let i = 0; i < 40 && fakes.enqueued.length > 0; i += 1) {
        await handover.advance(fakes.enqueued.shift()!, fakes.deps);
      }
    };
    const step = () =>
      adminDb.hostingTenantHandoverStep.findUniqueOrThrow({
        where: {
          tenantAccountId_step: { tenantAccountId: world.tenantAccountId, step: 'open_upstream' },
        },
      });
    const shopState = async () =>
      (await adminDb.hostedApplication.findUniqueOrThrow({ where: { id: shop!.id } })).state;

    await handover.start(
      world.organizationId,
      { ownerEmail: OWNER_EMAIL, githubOwner: GITHUB_OWNER },
      world.fx.ownerId,
      fakes.deps,
    );
    await drain();
    expect(await step()).toMatchObject({ status: 'failed' });
    expect((await step()).lastError).toMatch(/^APPLICATION_RELEASE_IN_PROGRESS: /);
    expect(await shopState()).toBe('live');
    expect(fakes.log).not.toContain(`open_upstream:mh-${shop!.repoId}`);

    // The sweep finishes the release: the record is marked and the app is off Motir.
    await adminDb.buildRecord.update({ where: { id: record.id }, data: { expiredAt: NOW } });
    await adminDb.hostedApplication.update({
      where: { id: shop!.id },
      data: { state: 'handed_over' },
    });
    expect(await runHandoverStep(world.tenantAccountId, 'open_upstream', fakes.deps)).toMatchObject(
      { outcome: 'ran', status: 'done' },
    );
    expect(await shopState()).toBe('handed_over');
  });
});
