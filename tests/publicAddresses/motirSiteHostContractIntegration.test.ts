import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProjectAccessMode } from '@/generated/prisma/client';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { projectAccessData } from '../helpers/projectAccess';
import { seedMotirRepository } from '../helpers/motirRepository';

// THE STORY'S INTEGRATION GATE — the motir.site arm of the host contract
// (Story MOTIR-11284 · Subtask MOTIR-12978).
//
// `resolveHost` and the route `app/api/public/hosts/[host]` driven over rows
// written to the REAL tables and read through the client the services import,
// which in this lane connects as the non-bypass runtime role (asserted by
// `tests/app-role-harness.test.ts`), so the row-level policies execute on every
// query. Fixtures are seeded through the OWNER client (`adminDb`), so a fixture
// writes what the runtime role must then read under the policy it is supposed
// to pass through.
//
// This file mocks NEITHER seam `publicHostResolution.test.ts` stands in for:
//
//   * `resolveApplicationTarget` is the real one, reading the in-process fake
//     hosting deploy port (`MOTIR_FLEET_ORCHESTRATOR=fake`) where a release is
//     seeded the way `previewGateFixture.ts` seeds one;
//   * `findForHostContract` is the real one, and the access value is the one
//     STORED on the application row (MOTIR-12966).
//
// It ships no production code: a failing case here is a finding on the arm it
// waits on, never a fix to make in this file.

const { db } = await import('@/lib/db');
const { publicAddressesService } = await import('@/lib/services/publicAddressesService');
const { publicSubdomainService } = await import('@/lib/services/publicSubdomainService');
const { publicAddressRepository } = await import('@/lib/repositories/publicAddressRepository');
const { GET: resolveRoute } = await import('@/app/api/public/hosts/[host]/route');
const { NOT_FOUND_CACHE_CONTROL } = await import('@/lib/publicAddresses/hostContractCache');
const { hostingFakeControls, resetHostingFakes } = await import('@/lib/orchestrator/hosting');
const { createTestWorkspace } = await import('../fixtures');

const BASE = 'motir.site';
const EDGE_TOKEN = 'edge-contract-token-for-tests';
const DAY = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  await truncateAuthTables();
  resetHostingFakes();
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', BASE);
  vi.stubEnv('MOTIR_EDGE_CONTRACT_TOKEN', EDGE_TOKEN);
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── Fixtures ────────────────────────────────────────────────────────────────

const ANON = { credentialed: false } as const;
const EDGE = { credentialed: true } as const;

interface World {
  workspaceId: string;
  ownerId: string;
  projectId: string;
  /** The application (when one was seeded). */
  applicationId: string | null;
  /** The production app's name on the fake port. */
  appRef: string | null;
  /** The origin the fake port's own release description reports. */
  expectedUpstream: { origin: string; appRef: string; credential: string } | null;
}

interface WorldOptions {
  label?: string | null;
  projectMode?: ProjectAccessMode;
  /** `undefined` leaves the column's own default, `members_only`. */
  access?: 'public' | 'members_only';
  /** The application exists. */
  application?: boolean;
  /** The workspace's default application is set to it. */
  defaultApplication?: boolean;
  /** A production release (the row and the fake port's live release). */
  released?: boolean;
  slug?: string;
}

/**
 * A workspace holding a live `<label>.motir.site` address row, one project of
 * `projectMode`, and (by default) a released application whose slug is `shop`.
 */
async function seedWorld(options: WorldOptions = {}): Promise<World> {
  const {
    label = 'acme',
    projectMode = 'public',
    access,
    application = true,
    defaultApplication = true,
    released = true,
    slug = 'shop',
  } = options;

  const { workspace, owner } = await createTestWorkspace({ name: 'Acme' });
  const project = await adminDb.project.create({
    data: {
      workspaceId: workspace.id,
      name: 'Project ACME',
      slug: 'acme',
      identifier: 'ACME',
      ...projectAccessData(projectMode),
    },
  });
  const repository = await seedMotirRepository({
    workspaceId: workspace.id,
    projectId: project.id,
  });
  if (label) {
    await adminDb.publicAddress.create({
      data: {
        workspaceId: workspace.id,
        hostname: `${label}.${BASE}`,
        kind: 'workspace_subdomain',
        status: 'active',
        createdAt: new Date(Date.now() - 60 * DAY),
      },
    });
  }

  const world: World = {
    workspaceId: workspace.id,
    ownerId: owner.id,
    projectId: project.id,
    applicationId: null,
    appRef: null,
    expectedUpstream: null,
  };
  if (!application) return world;

  // The production app on the in-process fake deploy port, with a live release.
  const port = hostingFakeControls('fly');
  const environment = { kind: 'production' } as const;
  const app = await port.ensureApp({ repositoryId: repository.id, environment });
  const handle = await port.deploy({
    appRef: app.appRef,
    environment,
    artifact: { kind: 'image', ref: `registry.fly.io/${app.appRef}:${'a'.repeat(40)}` },
    runtime: {
      port: 3000,
      healthCheck: { path: '/api/health' },
      startCommand: 'node server.js',
      database: { kind: 'none' },
    },
    env: [],
    idle: { mode: 'suspend', idleSeconds: 300 },
  });
  port.setHealth(app.appRef, 'healthy');
  const description = await port.describe(handle);

  const row = await adminDb.hostedApplication.create({
    data: {
      workspaceId: workspace.id,
      projectId: project.id,
      projectRepositoryId: repository.id,
      target: 'fly',
      slug,
      productionAppName: app.appRef,
      productionAddress: label ? `${slug}--${label}.${BASE}` : null,
      ...(access ? { access } : {}),
    },
  });
  if (released) {
    const release = await adminDb.hostedRelease.create({
      data: {
        workspaceId: workspace.id,
        applicationId: row.id,
        commitSha: 'a'.repeat(40),
        cause: 'merge',
        state: 'live',
      },
    });
    await adminDb.hostedApplication.update({
      where: { id: row.id },
      data: { currentReleaseId: release.id },
    });
  }
  if (defaultApplication) {
    await adminDb.workspace.update({
      where: { id: workspace.id },
      data: { defaultApplicationId: row.id },
    });
  }

  return {
    ...world,
    applicationId: row.id,
    appRef: app.appRef,
    expectedUpstream: {
      origin: new URL(description.upstreamAddress!).origin,
      appRef: app.appRef,
      credential: description.originCredential,
    },
  };
}

const port = () => hostingFakeControls('fly');

/** Asking the contract must never reach the hosting target for these answers. */
const callsMade = () => port().calls.length;

const applicationAnswer = (w: World) => ({
  kind: 'application',
  workspace: { name: 'Acme' },
  application: { id: w.applicationId, slug: 'shop' },
});

const membersOnlyAnswer = (w: World, opensAt: string | null) => ({
  kind: 'members_only_application',
  workspace: { name: 'Acme' },
  application: { id: w.applicationId, slug: 'shop' },
  opensAt,
  gateApplies: true,
});

const noApplicationAnswer = { kind: 'no_application', workspace: { name: 'Acme' } };

/** The contract route, as `motir-edge` (credentialed) or anyone else. */
function viaRoute(host: string, credentialed = false) {
  return resolveRoute(
    new Request(`https://app.motir.co/api/public/hosts/${host}`, {
      headers: credentialed ? { authorization: `Bearer ${EDGE_TOKEN}` } : {},
    }),
    { params: Promise.resolve({ host }) },
  );
}

// ── The bare label.motir.site host ──────────────────────────────────────────

describe('the bare label.motir.site host, from the default application', () => {
  it('a public application with a production release carries the upstream on the credentialed call only', async () => {
    const w = await seedWorld({ access: 'public' });

    const credentialed = await publicAddressesService.resolveHost(`acme.${BASE}`, EDGE);
    expect(credentialed).toEqual({ ...applicationAnswer(w), upstream: w.expectedUpstream });
    expect(credentialed).toMatchObject({
      upstream: { origin: expect.stringMatching(/^https:\/\/mh-.+\.fake\.invalid$/) },
    });

    const before = callsMade();
    const anonymous = await publicAddressesService.resolveHost(`acme.${BASE}`);
    expect(anonymous).toEqual(applicationAnswer(w));
    expect('upstream' in anonymous).toBe(false);
    // The anonymous read never asks the target.
    expect(callsMade()).toBe(before);
  });

  it('a default application with no production release answers no_application on both calls', async () => {
    await seedWorld({ access: 'public', released: false });
    expect(await publicAddressesService.resolveHost(`acme.${BASE}`, ANON)).toEqual(
      noApplicationAnswer,
    );
    expect(await publicAddressesService.resolveHost(`acme.${BASE}`, EDGE)).toEqual(
      noApplicationAnswer,
    );
  });

  it('a workspace with no default application answers no_application', async () => {
    await seedWorld({ access: 'public', defaultApplication: false });
    expect(await publicAddressesService.resolveHost(`acme.${BASE}`, ANON)).toEqual(
      noApplicationAnswer,
    );
    expect(await publicAddressesService.resolveHost(`acme.${BASE}`, EDGE)).toEqual(
      noApplicationAnswer,
    );
  });

  it('a workspace holding the label with no application at all answers no_application', async () => {
    await seedWorld({ application: false });
    expect(await publicAddressesService.resolveHost(`acme.${BASE}`, EDGE)).toEqual(
      noApplicationAnswer,
    );
  });

  it('a members-only application — the stored default — is never given an upstream', async () => {
    const w = await seedWorld(); // access left at the column's own default
    expect(
      (await adminDb.hostedApplication.findUniqueOrThrow({ where: { id: w.applicationId! } }))
        .access,
    ).toBe('members_only');

    const before = callsMade();
    for (const options of [ANON, EDGE, ANON, EDGE]) {
      const answer = await publicAddressesService.resolveHost(`acme.${BASE}`, options);
      expect(answer).toEqual(membersOnlyAnswer(w, `shop--acme.${BASE}`));
      expect('upstream' in answer).toBe(false);
    }
    // The fake deploy port is never asked.
    expect(callsMade()).toBe(before);
  });

  it('an explicit members_only application reads the same as the default', async () => {
    const w = await seedWorld({ access: 'members_only' });
    expect(await publicAddressesService.resolveHost(`acme.${BASE}`, EDGE)).toEqual(
      membersOnlyAnswer(w, `shop--acme.${BASE}`),
    );
  });
});

// ── The system read, for a workspace whose projects are all private ─────────

describe('a workspace with every project private answers through the system read', () => {
  it('both host shapes answer exactly as a public-project workspace, and the unbound read cannot see the row', async () => {
    const w = await seedWorld({ projectMode: 'members', access: 'public' });

    // The discriminator: the anonymous, unbound read returns null for the row
    // (`public_address_public_read` admits a workspace subdomain only when its
    // workspace has a public project), so the answers below had to come through
    // `withSystemContext` and the `public_address_system` policy.
    expect(await publicAddressRepository.findByHostname(`acme.${BASE}`)).toBeNull();

    const expectedBare = { ...applicationAnswer(w), upstream: w.expectedUpstream };
    expect(await publicAddressesService.resolveHost(`acme.${BASE}`, EDGE)).toEqual(expectedBare);
    expect(await publicAddressesService.resolveHost(`acme.${BASE}`, ANON)).toEqual(
      applicationAnswer(w),
    );
    expect(await publicAddressesService.resolveHost(`shop--acme.${BASE}`, EDGE)).toEqual(
      expectedBare,
    );
    expect(await publicAddressesService.resolveHost(`shop--acme.${BASE}`, ANON)).toEqual(
      applicationAnswer(w),
    );

    // Flip the SAME fixture to a public project: the unbound read now finds the
    // row, and every answer is unchanged — project visibility did no work.
    await adminDb.project.update({
      where: { id: w.projectId },
      data: projectAccessData('public'),
    });
    expect(await publicAddressRepository.findByHostname(`acme.${BASE}`)).not.toBeNull();
    expect(await publicAddressesService.resolveHost(`acme.${BASE}`, EDGE)).toEqual(expectedBare);
    expect(await publicAddressesService.resolveHost(`shop--acme.${BASE}`, EDGE)).toEqual(
      expectedBare,
    );
  });

  it('a members-only application in an all-private workspace answers members_only_application with no upstream', async () => {
    const w = await seedWorld({ projectMode: 'members' });
    expect(await publicAddressRepository.findByHostname(`acme.${BASE}`)).toBeNull();
    for (const host of [`acme.${BASE}`, `shop--acme.${BASE}`]) {
      for (const options of [ANON, EDGE]) {
        const answer = await publicAddressesService.resolveHost(host, options);
        expect(answer).toEqual(membersOnlyAnswer(w, `shop--acme.${BASE}`));
        expect('upstream' in answer).toBe(false);
      }
    }
  });
});

// ── The app--label.motir.site host ──────────────────────────────────────────

describe('the app--label.motir.site host, from the stored production address', () => {
  it('a public application: no upstream anonymously, the upstream credentialed', async () => {
    const w = await seedWorld({ access: 'public', defaultApplication: false });
    const before = callsMade();
    const anonymous = await publicAddressesService.resolveHost(`shop--acme.${BASE}`, ANON);
    expect(anonymous).toEqual(applicationAnswer(w));
    expect('upstream' in anonymous).toBe(false);
    expect(callsMade()).toBe(before);
    expect(await publicAddressesService.resolveHost(`shop--acme.${BASE}`, EDGE)).toEqual({
      ...applicationAnswer(w),
      upstream: w.expectedUpstream,
    });
  });

  it('a members-only application never carries an upstream on either call', async () => {
    const w = await seedWorld({ defaultApplication: false });
    const before = callsMade();
    for (const options of [ANON, EDGE]) {
      const answer = await publicAddressesService.resolveHost(`shop--acme.${BASE}`, options);
      expect(answer).toEqual(membersOnlyAnswer(w, `shop--acme.${BASE}`));
      expect('upstream' in answer).toBe(false);
    }
    expect(callsMade()).toBe(before);
  });

  it('an application without a production release answers no_application', async () => {
    await seedWorld({ access: 'public', released: false, defaultApplication: false });
    expect(await publicAddressesService.resolveHost(`shop--acme.${BASE}`, EDGE)).toEqual(
      noApplicationAnswer,
    );
  });

  it('answers only while the workspace still holds the label: a released label is the single not-found', async () => {
    const w = await seedWorld({ access: 'public' });
    expect(await publicAddressesService.resolveHost(`shop--acme.${BASE}`, EDGE)).toMatchObject({
      kind: 'application',
    });

    await adminDb.publicAddress.deleteMany({ where: { hostname: `acme.${BASE}` } });
    // The application row still carries the production address.
    expect(
      (await adminDb.hostedApplication.findUniqueOrThrow({ where: { id: w.applicationId! } }))
        .productionAddress,
    ).toBe(`shop--acme.${BASE}`);

    for (const host of [`shop--acme.${BASE}`, `acme.${BASE}`]) {
      await expect(publicAddressesService.resolveHost(host, EDGE)).rejects.toMatchObject({
        name: 'PublicHostNotFoundError',
        code: 'NOT_FOUND',
      });
    }
  });

  it('a label renamed through the shipped service: the old app host is not found, the new bare host answers', async () => {
    const w = await seedWorld({ access: 'public' });

    const renamed = await publicSubdomainService.rename(w.workspaceId, 'acme-labs', w.ownerId);
    expect(renamed.label).toBe('acme-labs');
    // The shipped service removed the old address row.
    expect(await adminDb.publicAddress.count({ where: { hostname: `acme.${BASE}` } })).toBe(0);

    await expect(
      publicAddressesService.resolveHost(`shop--acme.${BASE}`, EDGE),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(publicAddressesService.resolveHost(`acme.${BASE}`, EDGE)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(await publicAddressesService.resolveHost(`acme-labs.${BASE}`, EDGE)).toEqual({
      ...applicationAnswer(w),
      upstream: w.expectedUpstream,
    });
  });

  it('a label released through the shipped service: the old app host is not found', async () => {
    const w = await seedWorld({ access: 'public' });
    await publicSubdomainService.release(w.workspaceId, w.ownerId);
    await expect(
      publicAddressesService.resolveHost(`shop--acme.${BASE}`, EDGE),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// ── The one 404 ─────────────────────────────────────────────────────────────

describe('every host that is not a live tenant address answers the one 404', () => {
  it('an unknown label, an unknown slug, a `--` label naming no application, a released label and the apex are byte-identical', async () => {
    const w = await seedWorld({ access: 'public' });
    // A label released through the shipped service, then its old app host.
    const released = await seedWorld({ label: 'gone', access: 'public' });
    await publicSubdomainService.release(released.workspaceId, released.ownerId);

    // The reference: a host no tenant holds at all.
    const reference = await viaRoute('unknown-host.example.test');
    expect(reference.status).toBe(404);
    const referenceBody = await reference.text();
    expect(referenceBody).toBe('{"code":"NOT_FOUND"}');
    expect(reference.headers.get('cache-control')).toBe(NOT_FOUND_CACHE_CONTROL);

    const hosts = [
      `nobody.${BASE}`, // an unknown label
      `ghost--acme.${BASE}`, // an unknown application slug under a held label
      `app--notacme.${BASE}`, // a `--` label that names no application
      `shop--gone.${BASE}`, // a released label's old app host
      BASE, // the apex
    ];
    for (const host of hosts) {
      for (const credentialed of [false, true]) {
        const res = await viaRoute(host, credentialed);
        expect(res.status, host).toBe(404);
        expect(await res.text(), host).toBe(referenceBody);
        expect(res.headers.get('cache-control'), host).toBe(NOT_FOUND_CACHE_CONTROL);
        expect(res.headers.get('content-type'), host).toBe(reference.headers.get('content-type'));
      }
    }

    // And the held label still answers, so the refusals are not a blanket 404.
    const live = await viaRoute(`acme.${BASE}`);
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual(applicationAnswer(w));
  });
});

// ── The customer-domain arm, unchanged ──────────────────────────────────────

describe('an expired app, read through the workspace-only policy on build_record (MOTIR-13398)', () => {
  async function takeDown(w: World, expiredAt: Date | null) {
    const app = await adminDb.hostedApplication.update({
      where: { id: w.applicationId! },
      data: { state: 'handed_over', currentReleaseId: null, productionAppName: null },
    });
    const choice = await adminDb.onboardingChoice.create({
      data: {
        workspaceId: w.workspaceId,
        userId: w.ownerId,
        ideaText: 'A shop for our members',
        choice: 'build_directly',
      },
    });
    const claimedAt = new Date(Date.now() - 31 * DAY);
    await adminDb.buildRecord.create({
      data: {
        choiceId: choice.id,
        workspaceId: w.workspaceId,
        projectId: w.projectId,
        repositoryId: app.projectRepositoryId,
        userId: w.ownerId,
        outcome: 'launched',
        claimedAt,
        expiresAt: new Date(claimedAt.getTime() + 30 * DAY),
        expiredAt,
      },
    });
  }

  const expiredAnswer = (host: string) => ({
    kind: 'expired_application',
    workspace: { name: 'Acme' },
    keptForHours: 720,
    pageUrl: `http://localhost:3000/expired?host=${host}`,
  });

  it('every arm answers expired_application, and the target is never asked', async () => {
    const w = await seedWorld({ access: 'public' });
    await takeDown(w, new Date());
    await adminDb.publicAddress.create({
      data: {
        workspaceId: w.workspaceId,
        applicationId: w.applicationId,
        hostname: 'shop.acme.test',
        kind: 'custom_domain',
        status: 'issued',
        verificationToken: 'motir-verify-shop',
      },
    });
    const before = callsMade();
    for (const host of [`shop--acme.${BASE}`, `acme.${BASE}`, 'shop.acme.test']) {
      for (const options of [ANON, EDGE]) {
        expect(await publicAddressesService.resolveHost(host, options), host).toEqual(
          expiredAnswer(host),
        );
      }
      const res = await viaRoute(host, true);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(expiredAnswer(host));
    }
    expect(callsMade()).toBe(before);
    // The proof that the binding is what admits the read: the row is there, and unbound it
    // is not seen.
    expect(await adminDb.buildRecord.count()).toBe(1);
    expect(await db.buildRecord.findMany()).toEqual([]);
  });

  it('handed over with a record not marked expired answers no_application', async () => {
    const w = await seedWorld({ access: 'public' });
    await takeDown(w, null);
    expect(await publicAddressesService.resolveHost(`shop--acme.${BASE}`, EDGE)).toEqual(
      noApplicationAnswer,
    );
  });
});

describe('a customer domain answers as it did before the motir.site arm', () => {
  const domain = 'roadmap.acme.test';

  async function seedDomain(
    w: World,
    status: 'issued' | 'pending_certificate' | 'unverified',
    applicationId: string | null,
  ) {
    await adminDb.publicAddress.create({
      data: {
        workspaceId: w.workspaceId,
        applicationId,
        hostname: domain,
        kind: 'custom_domain',
        status,
        verificationToken: `motir-verify-${domain}`,
      },
    });
  }

  it('issued and bound to a public application: the upstream on the credentialed call only', async () => {
    const w = await seedWorld({ access: 'public' });
    await seedDomain(w, 'issued', w.applicationId);

    const before = callsMade();
    const anonymous = await publicAddressesService.resolveHost(domain, ANON);
    expect(anonymous).toEqual(applicationAnswer(w));
    expect('upstream' in anonymous).toBe(false);
    expect(callsMade()).toBe(before);
    expect(await publicAddressesService.resolveHost(domain, EDGE)).toEqual({
      ...applicationAnswer(w),
      upstream: w.expectedUpstream,
    });
  });

  it('issued and bound to a members-only application: no upstream on either call', async () => {
    const w = await seedWorld();
    await seedDomain(w, 'issued', w.applicationId);
    for (const options of [ANON, EDGE]) {
      const answer = await publicAddressesService.resolveHost(domain, options);
      expect(answer).toMatchObject({
        kind: 'members_only_application',
        application: { id: w.applicationId },
      });
      expect('upstream' in answer).toBe(false);
    }
  });

  it('issued and bound to no application answers no_application', async () => {
    const w = await seedWorld({ access: 'public' });
    await seedDomain(w, 'issued', null);
    for (const options of [ANON, EDGE]) {
      expect(await publicAddressesService.resolveHost(domain, options)).toEqual(
        noApplicationAnswer,
      );
    }
  });

  it('a domain whose status is not issued is the single not-found', async () => {
    const w = await seedWorld({ access: 'public' });
    await seedDomain(w, 'pending_certificate', w.applicationId);
    for (const options of [ANON, EDGE]) {
      await expect(publicAddressesService.resolveHost(domain, options)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
    const res = await viaRoute(domain, true);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('{"code":"NOT_FOUND"}');
  });
});
