import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetOwnedOrgCache } from '@/lib/ciMetering/ownedOrgs';
import { db } from '@/lib/db';
import * as appKeyClient from '@/lib/gateway/appKeyClient';
import { GatewayAppKeyUnavailableError } from '@/lib/gateway/errors';
import * as repoArchive from '@/lib/github/repoArchive';
import {
  DIRECT_BUILD_EXPIRY_SWEEP_CRON,
  directBuildExpirySweep,
} from '@/lib/jobs/definitions/directBuildExpirySweep';
import { jobDefinitions } from '@/lib/jobs/registry';
import { SUB_HOURLY_CADENCE } from '@/lib/jobs/schedules';
import { jobServices } from '@/lib/jobs/services';
import { getDatabasePort, resetDatabaseFakes } from '@/lib/orchestrator/database';
import { getHostingDeployPort, resetHostingFakes } from '@/lib/orchestrator/hosting';
import { hostedApplicationRepository } from '@/lib/repositories/hostedApplicationRepository';
import { buildDirectlyExpiryService } from '@/lib/services/buildDirectlyExpiryService';
import { buildRecordService } from '@/lib/services/buildRecordService';
import { directBuildExpirySweepService } from '@/lib/services/directBuildExpirySweepService';
import * as orgPlanReader from '@/lib/services/orgPlanReader';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// THE EXPIRY SWEEP (MOTIR-13397) over the real Postgres. The gateway, GitHub, the hosting
// provider and the database provider are the outward seams: the first two are spies, the last
// two the orchestrator's fakes.

vi.mock('@/lib/jobs/sendEvent', () => ({ sendEvent: vi.fn(async () => undefined) }));

const NOW = new Date('2026-12-24T12:00:00.000Z');
const PAST = new Date('2026-12-24T11:00:00.000Z');
const FUTURE = new Date('2026-12-24T13:00:00.000Z');
const HOST_INSTALLATION = '9001';

let f: Awaited<ReturnType<typeof makeWorkItemFixture>>;
let calls: string[];
let planStatus: string | null;
// The keys the gateway was asked to lift the ceiling of (MOTIR-13555), apart from `calls`,
// which holds only what takes an app down.
let lifts: number[];
let seq = 0;

const { listDue, releaseOne, sweep } = directBuildExpirySweepService;

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv('GITHUB_FALLBACK_ORG', 'motir-projects');
  resetHostingFakes();
  resetDatabaseFakes();
  resetOwnedOrgCache();
  f = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  await adminDb.projectMembership.deleteMany({ where: { userId: f.ownerId } });
  calls = [];
  planStatus = null;
  vi.spyOn(orgPlanReader, 'readOrgPlan').mockImplementation(
    async () => ({ kind: 'subscription', subscription: { status: planStatus } }) as never,
  );
  lifts = [];
  vi.spyOn(appKeyClient, 'liftGatewayAppKeyQuota').mockImplementation(async (keyId) => {
    lifts.push(keyId);
    return { keyId, updated: 1 };
  });
  vi.spyOn(appKeyClient, 'revokeGatewayAppKey').mockImplementation(async (keyId) => {
    calls.push(`revoke:${keyId}`);
    return { keyId, revoked: calls.filter((c) => c === `revoke:${keyId}`).length === 1 ? 1 : 0 };
  });
  vi.spyOn(repoArchive, 'archiveMotirRepository').mockImplementation(async (input) => {
    calls.push(`archive:${input.installationId}:${input.owner}/${input.repo}`);
  });
  const port = getHostingDeployPort('fly');
  const destroy = port.destroyApp.bind(port);
  vi.spyOn(port, 'destroyApp').mockImplementation(async (input) => {
    calls.push(`destroy:${input.appRef}`);
    return destroy(input);
  });
  const databases = getDatabasePort();
  const deleteDatabase = databases.deleteDatabase.bind(databases);
  vi.spyOn(databases, 'deleteDatabase').mockImplementation(async (handle) => {
    calls.push(`database:${handle.databaseRef}`);
    return deleteDatabase(handle);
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
  await db.$disconnect();
  await adminDb.$disconnect();
});

interface SeedOptions {
  owner?: string;
  seedSource?: string;
  rowState?: 'created' | 'connected';
  realized?: boolean;
  appState?: 'live' | 'grace' | 'handing_over' | 'handed_over' | null;
  keyRef?: number | null;
  expiresAt?: Date | null;
  repository?: boolean;
  outcome?: 'launched' | 'failed';
  /** Give the application a production database at the provider (MOTIR-13409). */
  database?: boolean;
}

async function installation() {
  return adminDb.githubInstallation.upsert({
    where: { installationId: HOST_INSTALLATION },
    create: {
      installationId: HOST_INSTALLATION,
      accountLogin: 'motir-projects',
      accountType: 'Organization',
    },
    update: {},
  });
}

/** One built app: its record, repository row and mirror, and hosted application. */
async function seedApp(o: SeedOptions = {}) {
  seq += 1;
  const name = `app-${seq}`;
  let repositoryId: string | null = null;
  let applicationId: string | null = null;
  if (o.repository !== false) {
    const mirror =
      o.realized === false
        ? null
        : await adminDb.githubRepo.create({
            data: {
              installationId: (await installation()).id,
              workspaceId: f.workspaceId,
              organizationId: f.workspace.organizationId,
              repoId: `gh-${seq}`,
              owner: o.owner ?? 'motir-projects',
              name,
              defaultBranch: 'main',
              archived: false,
            },
          });
    const row = await adminDb.projectRepo.create({
      data: {
        workspaceId: f.workspaceId,
        projectId: f.projectId,
        role: 'web',
        name,
        position: `x${seq}`,
        seedSource: o.seedSource ?? 'initialised',
        state: o.rowState ?? 'created',
        githubRepoId: mirror?.id ?? null,
      },
    });
    repositoryId = row.id;
    if (o.appState !== null) {
      const app = await adminDb.hostedApplication.create({
        data: {
          workspaceId: f.workspaceId,
          projectId: f.projectId,
          projectRepositoryId: row.id,
          target: 'fly',
          slug: name,
          state: o.appState ?? 'live',
          productionAppName: `mh-${name}`,
          productionAddress: `${name}.motir.site`,
        },
      });
      applicationId = app.id;
      if (o.database) {
        const { handle } = await getDatabasePort().createDatabase({ applicationRef: row.id });
        await adminDb.hostedApplication.update({
          where: { id: app.id },
          data: { databaseProjectId: handle.databaseRef, databaseUrlCiphertext: 'sealed' },
        });
      }
    }
  }
  const record = await adminDb.buildRecord.create({
    data: {
      workspaceId: f.workspaceId,
      userId: f.ownerId,
      projectId: f.projectId,
      choiceId: `choice-${seq}`,
      outcome: o.outcome ?? 'launched',
      claimedAt: PAST,
      gatewayKeyRef: o.keyRef === undefined ? 100 + seq : o.keyRef,
      repositoryId,
      expiresAt: o.expiresAt === undefined ? PAST : o.expiresAt,
    },
  });
  const due = { recordId: record.id, workspaceId: f.workspaceId };
  return { due, name, keyRef: record.gatewayKeyRef, repositoryId, applicationId };
}

type App = Awaited<ReturnType<typeof seedApp>>;
const recordOf = (a: App) =>
  adminDb.buildRecord.findUniqueOrThrow({ where: { id: a.due.recordId } });
const rowOf = (a: App) => adminDb.projectRepo.findUniqueOrThrow({ where: { id: a.repositoryId! } });
const appOf = (a: App) =>
  adminDb.hostedApplication.findUniqueOrThrow({ where: { id: a.applicationId! } });
const order = (a: App) => [
  `revoke:${a.keyRef}`,
  `destroy:mh-${a.name}`,
  `archive:${HOST_INSTALLATION}:motir-projects/${a.name}`,
];

async function expectReleased(a: App) {
  expect((await recordOf(a)).expiredAt).toEqual(NOW);
  expect((await rowOf(a)).state).toBe('released');
  expect(await appOf(a)).toMatchObject({
    state: 'handed_over',
    productionAppName: null,
    // The address stays, so it can say the app has expired.
    productionAddress: `${a.name}.motir.site`,
    slug: a.name,
  });
}

describe('releasing one app', () => {
  it('revokes, destroys, archives and marks, in that order, and once', async () => {
    const app = await seedApp();
    const realMark = buildRecordService.markExpired;
    vi.spyOn(buildRecordService, 'markExpired').mockImplementation(async (...args) => {
      calls.push('mark');
      return realMark(...args);
    });
    expect(await releaseOne(app.due, NOW)).toBe('released');
    expect(calls).toEqual([...order(app), 'mark']);
    await expectReleased(app);

    expect(await releaseOne(app.due, NOW)).toBe('not_due');
    expect(calls).toHaveLength(4);
    expect(await listDue(NOW)).toEqual([]);
  });

  it.each([
    ['the revoke', () => vi.mocked(appKeyClient.revokeGatewayAppKey), 0],
    ['the destroy', () => vi.mocked(getHostingDeployPort('fly').destroyApp), 1],
    ['the archive', () => vi.mocked(repoArchive.archiveMotirRepository), 2],
    ['the mark', () => vi.spyOn(buildRecordService, 'markExpired'), 3],
  ] as const)('is finished by the next fire when %s fails', async (_name, seam, done) => {
    const app = await seedApp();
    seam().mockRejectedValueOnce(new Error('cut off'));
    expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 0, failed: 1 });
    expect((await recordOf(app)).expiredAt).toBeNull();
    expect(calls).toEqual(order(app).slice(0, done));

    calls = [];
    expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 1, failed: 0 });
    // The gateway answers zero for a key already revoked; nothing else runs twice.
    expect(calls).toEqual(done === 0 ? order(app) : [order(app)[0], ...order(app).slice(done)]);
    await expectReleased(app);
  });

  it('finishes a release cut off between the archive and the row', async () => {
    const app = await seedApp();
    await adminDb.hostedApplication.update({
      where: { id: app.applicationId! },
      data: { state: 'handed_over', productionAppName: null },
    });
    expect(await releaseOne(app.due, NOW)).toBe('released');
    expect(calls).toEqual([order(app)[0], order(app)[2]]);
    await expectReleased(app);
  });

  it.each([
    ['the revoke', () => vi.mocked(getHostingDeployPort('fly').destroyApp), 1],
    ['the destroy', () => vi.mocked(repoArchive.archiveMotirRepository), 2],
    ['the archive', () => vi.spyOn(buildRecordService, 'markExpired'), 3],
  ] as const)(
    'finishes a release cut off after %s, though the builder pays in between',
    async (_name, next, done) => {
      const app = await seedApp();
      next().mockRejectedValueOnce(new Error('cut off'));
      expect(await sweep({ now: NOW })).toMatchObject({ failed: 1 });
      expect((await recordOf(app)).releaseStartedAt).toEqual(NOW);

      planStatus = 'active';
      expect(
        await buildDirectlyExpiryService.reapplyExpiryForOrganization(
          f.workspace.organizationId,
          NOW,
        ),
      ).toMatchObject({ checked: 1, released: 0, extended: 0 });
      expect((await recordOf(app)).expiresAt).toEqual(PAST);
      expect(lifts).toEqual([]);

      calls = [];
      expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 1, failed: 0 });
      expect(calls).toEqual([order(app)[0], ...order(app).slice(done)]);
      await expectReleased(app);
    },
  );

  it('takes nothing down when the expiry is lifted as the release begins', async () => {
    const app = await seedApp();
    const realBegin = buildRecordService.beginRelease;
    vi.spyOn(buildRecordService, 'beginRelease').mockImplementationOnce(async (id, at, scope) => {
      await buildDirectlyExpiryService.releaseExpiry(id, scope);
      return realBegin(id, at, scope);
    });
    expect(await releaseOne(app.due, NOW)).toBe('not_due');
    expect(calls).toEqual([]);
    expect(await recordOf(app)).toMatchObject({ expiresAt: null, releaseStartedAt: null });
  });

  it('lifts the expiry of a builder who pays now, and takes nothing down', async () => {
    const app = await seedApp();
    planStatus = 'active';
    expect(await releaseOne(app.due, NOW)).toBe('lifted');
    expect(calls).toEqual([]);
    expect(await recordOf(app)).toMatchObject({ expiresAt: null, expiredAt: null });
    expect((await appOf(app)).state).toBe('live');
    // Its key loses its ceiling in the same step, and nothing is revoked.
    expect(lifts).toEqual([app.keyRef]);
    expect((await rowOf(app)).state).toBe('created');
    expect(getDatabasePort().deleteDatabase).not.toHaveBeenCalled();
  });

  it('keeps the app up when lifting its key’s ceiling fails', async () => {
    const app = await seedApp();
    planStatus = 'active';
    vi.mocked(appKeyClient.liftGatewayAppKeyQuota).mockRejectedValueOnce(
      new GatewayAppKeyUnavailableError('down'),
    );
    expect(await releaseOne(app.due, NOW)).toBe('lifted');
    expect(calls).toEqual([]);
    expect(await recordOf(app)).toMatchObject({ expiresAt: null, expiredAt: null });
    expect((await appOf(app)).state).toBe('live');
  });

  it('lifts no ceiling for a free builder’s due app, which it takes down', async () => {
    const app = await seedApp();
    expect(await releaseOne(app.due, NOW)).toBe('released');
    expect(lifts).toEqual([]);
    expect(calls).toEqual(order(app));
  });

  describe('when the plan cannot be read', () => {
    const unreadableOnce = () =>
      vi.mocked(orgPlanReader.readOrgPlan).mockResolvedValueOnce({ kind: 'unknown' });

    it.each([
      ['lifts the expiry once the plan reads as paying', 'active', 'lifted'],
      ['takes the app down once the plan reads as free', null, 'released'],
    ] as const)('takes nothing down, stays due, and %s', async (_name, status, outcome) => {
      const app = await seedApp();
      planStatus = status;
      unreadableOnce();
      expect(await releaseOne(app.due, NOW)).toBe('standing_unreadable');
      expect(calls).toEqual([]);
      expect(lifts).toEqual([]);
      expect(await recordOf(app)).toMatchObject({
        expiresAt: PAST,
        expiredAt: null,
        releaseStartedAt: null,
      });
      expect((await appOf(app)).state).toBe('live');
      expect((await rowOf(app)).state).toBe('created');
      expect(await listDue(NOW)).toEqual([app.due]);

      expect(await releaseOne(app.due, NOW)).toBe(outcome);
    });

    it('counts it as neither released nor failed', async () => {
      await seedApp();
      unreadableOnce();
      expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 0, failed: 0 });
    });

    it('still finishes a release that has begun', async () => {
      const app = await seedApp();
      vi.mocked(getHostingDeployPort('fly').destroyApp).mockRejectedValueOnce(new Error('cut off'));
      expect(await sweep({ now: NOW })).toMatchObject({ failed: 1 });
      vi.mocked(orgPlanReader.readOrgPlan).mockResolvedValue({ kind: 'unknown' });
      expect(await releaseOne(app.due, NOW)).toBe('released');
      await expectReleased(app);
    });
  });

  it('leaves a record whose expiry moved ahead after it was listed', async () => {
    const app = await seedApp({ expiresAt: FUTURE });
    expect(await releaseOne(app.due, NOW)).toBe('not_due');
    expect(calls).toEqual([]);
  });

  it('answers not due when another pass marked the record first', async () => {
    const app = await seedApp();
    vi.spyOn(buildRecordService, 'markExpired').mockResolvedValueOnce({
      record: {} as never,
      moved: false,
    });
    expect(await releaseOne(app.due, NOW)).toBe('not_due');
  });

  it.each(['grace', 'handing_over'] as const)(
    'leaves an app in %s to its takeover, and releases it afterwards',
    async (appState) => {
      const app = await seedApp({ appState });
      expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 0, failed: 0 });
      expect(calls).toEqual([]);
      expect((await recordOf(app)).expiredAt).toBeNull();

      await adminDb.hostedApplication.update({
        where: { id: app.applicationId! },
        data: { state: 'handed_over' },
      });
      expect(await releaseOne(app.due, NOW)).toBe('released');
      // It may be running in the organisation's own account now: never destroyed.
      expect(calls).not.toContain(order(app)[1]);
    },
  );
});

// THE PRODUCTION DATABASE (MOTIR-13409): deleted at expiry, with no copy kept, after the
// release is destroyed and before the application is marked no longer served.
describe('the app’s production database', () => {
  const databaseOf = async (a: App) => (await appOf(a)).databaseProjectId;
  const atProvider = async () => (await getDatabasePort().list()).map((d) => d.handle.databaseRef);
  /** The whole order for an app that has a database. */
  const withDatabase = (a: App, ref: string) => [
    ...order(a).slice(0, 2),
    `database:${ref}`,
    order(a)[2],
  ];

  async function seedWithDatabase(o: SeedOptions = {}) {
    const app = await seedApp({ ...o, database: true });
    const ref = (await databaseOf(app))!;
    expect(await atProvider()).toEqual([ref]);
    return { app, ref };
  }

  async function expectDatabaseGone(a: App) {
    expect(await atProvider()).toEqual([]);
    expect(await appOf(a)).toMatchObject({ databaseProjectId: null, databaseUrlCiphertext: null });
  }

  it('is deleted at the provider and forgotten on the row, after the destroy and once', async () => {
    const { app, ref } = await seedWithDatabase();
    expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 1, failed: 0 });
    expect(calls).toEqual(withDatabase(app, ref));
    await expectDatabaseGone(app);
    await expectReleased(app);

    expect(await releaseOne(app.due, NOW)).toBe('not_due');
    expect(calls).toHaveLength(4);
  });

  it('is kept, and the app stays live and due, while its delete fails', async () => {
    const { app, ref } = await seedWithDatabase();
    vi.mocked(getDatabasePort().deleteDatabase).mockRejectedValueOnce(new Error('cut off'));
    expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 0, failed: 1 });
    expect(calls).toEqual(order(app).slice(0, 2));
    expect(await appOf(app)).toMatchObject({ state: 'live', databaseProjectId: ref });
    expect(await recordOf(app)).toMatchObject({ expiredAt: null, releaseStartedAt: NOW });
    expect(await listDue(NOW)).toEqual([app.due]);

    calls = [];
    expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 1, failed: 0 });
    // The app is already destroyed; the database step is where the next fire resumes.
    expect(calls).toEqual([order(app)[0], `database:${ref}`, order(app)[2]]);
    await expectDatabaseGone(app);
    await expectReleased(app);
  });

  it.each([
    [
      'the application is marked no longer served',
      () => vi.spyOn(hostedApplicationRepository, 'setStateIfIn'),
      [0, 2],
    ],
    ['the archive', () => vi.mocked(repoArchive.archiveMotirRepository), [0, 2]],
    ['the mark', () => vi.spyOn(buildRecordService, 'markExpired'), [0]],
  ] as const)(
    'is not deleted twice when the sweep is cut off after it, at %s',
    async (_name, seam, resumed) => {
      const { app, ref } = await seedWithDatabase();
      seam().mockRejectedValueOnce(new Error('cut off'));
      expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 0, failed: 1 });
      expect(calls).toContain(`database:${ref}`);
      await expectDatabaseGone(app);
      // The record is marked expired only after the database step, never before.
      expect((await recordOf(app)).expiredAt).toBeNull();

      calls = [];
      expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 1, failed: 0 });
      expect(calls).toEqual(resumed.map((step) => order(app)[step]));
      await expectReleased(app);
    },
  );

  it('is asked for again, and is already gone, when the row was not cleared', async () => {
    const { app, ref } = await seedWithDatabase();
    vi.spyOn(hostedApplicationRepository, 'clearDatabase').mockRejectedValueOnce(
      new Error('cut off'),
    );
    expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 0, failed: 1 });
    expect(await atProvider()).toEqual([]);
    expect(await appOf(app)).toMatchObject({ state: 'live', databaseProjectId: ref });

    expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 1, failed: 0 });
    await expectDatabaseGone(app);
    await expectReleased(app);
  });

  it.each(['grace', 'handing_over'] as const)(
    'is kept while a takeover holds the app in %s, and after that takeover ends',
    async (appState) => {
      const { app, ref } = await seedWithDatabase({ appState });
      expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 0, failed: 0 });
      expect(calls).toEqual([]);

      // The takeover finishes: the database left with the organisation's account.
      await adminDb.hostedApplication.update({
        where: { id: app.applicationId! },
        data: { state: 'handed_over', handedOverAccountId: '123456789012' },
      });
      expect(await releaseOne(app.due, NOW)).toBe('released');
      expect(calls).toEqual([order(app)[0], order(app)[2]]);
      expect(await atProvider()).toEqual([ref]);
      expect(await databaseOf(app)).toBe(ref);
    },
  );

  it.each([
    ['finishes', 'handed_over', 'released'],
    ['begins', 'handing_over', 'in_takeover'],
  ] as const)(
    'is kept when a takeover %s after the release began',
    async (_name, movedTo, outcome) => {
      const { app, ref } = await seedWithDatabase();
      vi.mocked(appKeyClient.revokeGatewayAppKey).mockImplementationOnce(async (keyId) => {
        await adminDb.hostedApplication.update({
          where: { id: app.applicationId! },
          data: { state: movedTo },
        });
        return { keyId, revoked: 1 };
      });
      expect(await releaseOne(app.due, NOW)).toBe(outcome);
      expect(calls.filter((c) => !c.startsWith('archive:'))).toEqual([]);
      expect(await atProvider()).toEqual([ref]);
      expect(await appOf(app)).toMatchObject({ state: movedTo, databaseProjectId: ref });
      expect((await recordOf(app)).expiredAt === null).toBe(outcome === 'in_takeover');
    },
  );
  it('is kept when a takeover begins while the release is being destroyed', async () => {
    const { app, ref } = await seedWithDatabase();
    const port = getHostingDeployPort('fly');
    const destroy = vi.mocked(port.destroyApp).getMockImplementation()!;
    vi.mocked(port.destroyApp).mockImplementationOnce(async (input) => {
      await adminDb.hostedApplication.update({
        where: { id: app.applicationId! },
        data: { state: 'handing_over' },
      });
      return destroy(input);
    });
    expect(await sweep({ now: NOW })).toEqual({ selected: 1, released: 0, failed: 0 });
    expect(calls).toEqual(order(app).slice(0, 2));
    expect(await atProvider()).toEqual([ref]);
    expect(await appOf(app)).toMatchObject({ state: 'handing_over', databaseProjectId: ref });
    // Nothing after the destroy ran: the repository is not archived and the record stays due.
    expect((await rowOf(app)).state).toBe('created');
    expect((await recordOf(app)).expiredAt).toBeNull();
    expect(await listDue(NOW)).toEqual([app.due]);
  });
});

describe('what there is to take down', () => {
  it.each([
    ['one the organisation brought', { seedSource: 'existing', rowState: 'connected' }],
    ['one moved out of Motir’s org', { owner: 'acme-own' }],
    ['one never realised', { realized: false }],
    ['one in another state', { rowState: 'connected' }],
  ] as const)('never archives a repository: %s', async (_name, over) => {
    const app = await seedApp(over);
    const before = await rowOf(app);
    expect(await releaseOne(app.due, NOW)).toBe('released');
    expect(calls).toEqual(order(app).slice(0, 2));
    expect((await rowOf(app)).state).toBe(before.state);
  });

  it('never touches another repository of the same project', async () => {
    const mine = await seedApp();
    const brought = await seedApp({ expiresAt: null });
    await releaseOne(mine.due, NOW);
    expect((await rowOf(brought)).state).toBe('created');
    expect((await appOf(brought)).state).toBe('live');
  });

  it('releases a failed build with no key, and one with no repository or application', async () => {
    const noKey = await seedApp({ keyRef: null, outcome: 'failed' });
    expect(await releaseOne(noKey.due, NOW)).toBe('released');
    expect(calls).toEqual(order(noKey).slice(1));

    calls = [];
    const nothing = await seedApp({ keyRef: null, repository: false, outcome: 'failed' });
    expect(await releaseOne(nothing.due, NOW)).toBe('released');
    const noApp = await seedApp({ keyRef: null, realized: false, appState: null });
    expect(await releaseOne(noApp.due, NOW)).toBe('released');
    expect(calls).toEqual([]);
    expect(await recordOf(nothing)).toMatchObject({ expiredAt: NOW, outcome: 'failed' });
  });

  it('leaves a row someone else moved during the archive', async () => {
    const app = await seedApp();
    vi.mocked(repoArchive.archiveMotirRepository).mockImplementationOnce(async () => {
      await adminDb.projectRepo.delete({ where: { id: app.repositoryId! } });
    });
    expect(await releaseOne(app.due, NOW)).toBe('released');
  });

  it('fails, and stays due, when the GitHub installation is not on record', async () => {
    const app = await seedApp();
    const { githubInstallationRepository } =
      await import('@/lib/repositories/githubInstallationRepository');
    vi.spyOn(githubInstallationRepository, 'findHostInstallationIdsByIds').mockResolvedValue(
      new Map(),
    );
    await expect(releaseOne(app.due, NOW)).rejects.toThrow('no longer on record');
    expect((await recordOf(app)).expiredAt).toBeNull();
  });
});

describe('a whole pass', () => {
  it('selects what is due in every workspace, whatever the project’s kind, and no more', async () => {
    const b = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const mine = await seedApp();
    await seedApp({ expiresAt: FUTURE });
    await seedApp({ expiresAt: null });
    const theirs = await seedApp({ repository: false });
    await adminDb.buildRecord.update({
      where: { id: theirs.due.recordId },
      data: { workspaceId: b.workspaceId, userId: b.ownerId, projectId: null },
    });
    await adminDb.project.update({ where: { id: f.projectId }, data: { kind: 'regular' } });
    const due = await listDue(NOW);
    expect(due).toHaveLength(2);
    expect(due).toEqual(
      expect.arrayContaining([
        mine.due,
        { recordId: theirs.due.recordId, workspaceId: b.workspaceId },
      ]),
    );
    expect(await sweep({ now: NOW })).toEqual({ selected: 2, released: 2, failed: 0 });
  });

  it('runs as the job, one step a record, past one that fails', async () => {
    const bad = await seedApp();
    const good = await seedApp();
    const real = buildDirectlyExpiryService.reapplyExpiryForStanding;
    vi.spyOn(buildDirectlyExpiryService, 'reapplyExpiryForStanding').mockImplementation(
      async (id, ...rest) => {
        if (id === bad.due.recordId) throw 'not an error';
        return real(id, ...rest);
      },
    );
    const run = vi.fn(async (_id: string, fn: () => unknown) => fn());
    const ctx = { step: { run } } as unknown as Parameters<
      typeof directBuildExpirySweep.handler
    >[0];
    expect(await directBuildExpirySweep.handler(ctx, jobServices)).toEqual({
      selected: 2,
      released: 1,
      failed: 1,
    });
    expect(run.mock.calls.map(([id]) => id)).toEqual([
      'list-direct-builds-due',
      ...[bad, good].map((a) => `direct-build-expiry:${a.due.recordId}`).sort(),
    ]);
    expect((await recordOf(bad)).expiredAt).toBeNull();
    expect((await recordOf(good)).expiredAt).not.toBeNull();
  });

  it('is registered on the five-minute cadence', () => {
    expect(jobDefinitions).toContain(directBuildExpirySweep);
    expect(DIRECT_BUILD_EXPIRY_SWEEP_CRON).toBe(SUB_HOURLY_CADENCE);
    expect(jobServices.directBuildExpirySweep).toBe(directBuildExpirySweepService);
  });
});
