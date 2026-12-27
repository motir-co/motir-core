import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { projectAccessData } from '@/tests/helpers/projectAccess';
import type { ProjectAccessMode } from '@/generated/prisma/client';
import { seedMotirRepository } from '@/tests/helpers/motirRepository';

// Host resolution — Story MOTIR-3878 · Subtask MOTIR-4217.
//
// The producer end of the integration `motir-marketing`'s router consumes. Two
// properties are worth more than the rest and are asserted first in their
// sections: that each of the two shapes RESOLVES, and that everything else —
// a retired name included (Story MOTIR-4528 · MOTIR-9511) — refuses
// IDENTICALLY. A resolver that refused everything would pass every
// denial test ever written.

// The one seam to the hosting runtime (MOTIR-9525). Stubbed: what a target's
// port answers is the hosting suite's business; what the CONTRACT does with the
// answer — and that it asks only for the edge — is this file's.
const resolveApplicationTarget = vi.hoisted(() => vi.fn());
vi.mock('@/lib/publicAddresses/applicationTarget', () => ({ resolveApplicationTarget }));

const EDGE_TOKEN = 'edge-contract-token-for-tests';
const UPSTREAM = {
  origin: 'https://mh-shop.fly.dev',
  appRef: 'mh-shop',
  credential: 'origin_secret',
} as const;

const { db } = await import('@/lib/db');
const { withSystemContext } = await import('@/lib/workspaces/context');
const { publicAddressesService, PublicHostNotFoundError, normaliseHost } =
  await import('@/lib/services/publicAddressesService');
const { PublicAddressesUnavailableError } = await import('@/lib/publicAddresses/errors');
const { publicSubdomainService } = await import('@/lib/services/publicSubdomainService');
const { GET: resolveRoute } = await import('@/app/api/public/hosts/[host]/route');
const {
  HOST_CONTRACT_CACHE_CONTROL,
  HOST_CONTRACT_CREDENTIALED_CACHE_CONTROL,
  HOST_CONTRACT_CREDENTIALED_VARY,
  HOST_CONTRACT_MAX_AGE_SECONDS,
  NOT_FOUND_CACHE_CONTROL,
} = await import('@/lib/publicAddresses/hostContractCache');
const { publicHostResolutionSchema } = await import('@/lib/api/public/openapi/schemas');
const { createTestWorkspace } = await import('../fixtures');
const { hostedApplicationRepository } =
  await import('@/lib/repositories/hostedApplicationRepository');
const { applicationAccessOf } = await import('@/lib/publicAddresses/applicationAccess');
const { publicAddressRepository } = await import('@/lib/repositories/publicAddressRepository');

// The access an application is seeded with (the stored column, MOTIR-12966).
// A test that wants the column's own default sets it to `undefined`.
let storedAccess: 'public' | 'members_only' | undefined = 'public';

const BASE = 'motir.example';

interface Tenant {
  workspaceId: string;
  ownerId: string;
  projectId: string;
  identifier: string;
}

let host: Tenant;

beforeEach(async () => {
  await truncateAuthTables();
  process.env['MOTIR_CLOUD'] = 'true';
  process.env['MOTIR_PUBLIC_TENANT_DOMAIN'] = BASE;
  process.env['MOTIR_EDGE_CONTRACT_TOKEN'] = EDGE_TOKEN;
  resolveApplicationTarget.mockReset();
  resolveApplicationTarget.mockResolvedValue(UPSTREAM);
  storedAccess = 'public';
  host = await seedTenant('acme', 'ACME', 'public');
});

afterEach(() => {
  delete process.env['MOTIR_CLOUD'];
  delete process.env['MOTIR_EDGE_CONTRACT_TOKEN'];
  vi.restoreAllMocks();
  delete process.env['MOTIR_PUBLIC_TENANT_DOMAIN'];
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('normaliseHost — refuses rather than repairs', () => {
  it('accepts a bare hostname and strips a port', () => {
    expect(normaliseHost('acme.motir.example')).toBe('acme.motir.example');
    expect(normaliseHost('ACME.Motir.Example')).toBe('acme.motir.example');
    expect(normaliseHost('acme.motir.example:443')).toBe('acme.motir.example');
  });

  it('refuses anything that is not a hostname', () => {
    // Salvaging a hostile value into "something nearby" is trusting it a
    // little — the argument `returnTarget.ts` makes at length, one surface over.
    for (const bad of [
      'https://acme.motir.example',
      'acme.motir.example/path',
      'acme.motir.example@evil.test',
      'acme motir example',
      '',
      '   ',
      'localhost',
      '-acme.motir.example',
      '..',
    ]) {
      expect(normaliseHost(bad), bad).toBeNull();
    }
  });
});

describe('the two shapes that RESOLVE', () => {
  it('a live workspace subdomain with no default application answers no_application', async () => {
    // The address decision (MOTIR-9790): the bare workspace host belongs to the
    // default application; a workspace that has none has nothing to serve.
    await seedSubdomain(host, `acme.${BASE}`);
    const r = await publicAddressesService.resolveHost(`acme.${BASE}`);
    expect(r).toEqual({ kind: 'no_application', workspace: { name: 'Acme' } });
  });

  it('an ISSUED but UNBOUND customer domain answers no_application', async () => {
    // ADR MOTIR-9521 §1, §3: a customer domain is the workspace's and names at
    // most one application. Naming none, it has nothing to serve.
    await seedCustomDomain(host, 'roadmap.acme.test', 'issued');
    const r = await publicAddressesService.resolveHost('roadmap.acme.test');
    expect(r).toEqual({ kind: 'no_application', workspace: { name: 'Acme' } });
  });

  it('a port on the Host header does not change the answer', async () => {
    await seedSubdomain(host, `acme.${BASE}`);
    await expect(publicAddressesService.resolveHost(`acme.${BASE}:443`)).resolves.toMatchObject({
      kind: 'no_application',
    });
  });
});

describe('the APPLICATION outcome (ADR MOTIR-9521 §3)', () => {
  it('a domain naming an application with a production release answers it — with NO upstream', async () => {
    const app = await seedApplication(host, { released: true });
    await seedCustomDomain(host, 'shop.acme.test', 'issued', app.id);
    const r = await publicAddressesService.resolveHost('shop.acme.test');
    expect(r).toEqual({
      kind: 'application',
      workspace: { name: 'Acme' },
      application: { id: app.id, slug: 'shop' },
    });
    // An anonymous read never asks the runtime: a Fly upstream wakes on any request.
    expect(resolveApplicationTarget).not.toHaveBeenCalled();
  });

  it('the edge (credentialed) gets the upstream the seam names', async () => {
    const app = await seedApplication(host, { released: true });
    await seedCustomDomain(host, 'shop.acme.test', 'issued', app.id);
    const r = await publicAddressesService.resolveHost('shop.acme.test', { credentialed: true });
    expect(r).toEqual({
      kind: 'application',
      workspace: { name: 'Acme' },
      application: { id: app.id, slug: 'shop' },
      upstream: UPSTREAM,
    });
    // Asked exactly once, about THIS application, and the origin is an origin.
    expect(resolveApplicationTarget).toHaveBeenCalledTimes(1);
    expect(resolveApplicationTarget.mock.calls[0]![0]).toMatchObject({ id: app.id });
    const upstream = (r as { upstream: { origin: string } }).upstream;
    expect(new URL(upstream.origin).origin).toBe(upstream.origin);
  });

  it('an application of ANOTHER workspace answers no_application, without asking the runtime', async () => {
    const other = await seedTenant('other', 'OTHR', 'public');
    const theirs = await seedApplication(other, { released: true });
    await seedCustomDomain(host, 'shop.acme.test', 'issued', theirs.id);
    await expect(
      publicAddressesService.resolveHost('shop.acme.test', { credentialed: true }),
    ).resolves.toEqual({ kind: 'no_application', workspace: { name: 'Acme' } });
    expect(resolveApplicationTarget).not.toHaveBeenCalled();
  });

  it('an application with NO production release answers no_application', async () => {
    const app = await seedApplication(host, { released: false });
    await seedCustomDomain(host, 'shop.acme.test', 'issued', app.id);
    await expect(
      publicAddressesService.resolveHost('shop.acme.test', { credentialed: true }),
    ).resolves.toEqual({ kind: 'no_application', workspace: { name: 'Acme' } });
    expect(resolveApplicationTarget).not.toHaveBeenCalled();
  });

  it('to the edge, a release the target no longer serves answers no_application', async () => {
    resolveApplicationTarget.mockResolvedValue(null);
    const app = await seedApplication(host, { released: true });
    await seedCustomDomain(host, 'shop.acme.test', 'issued', app.id);
    await expect(
      publicAddressesService.resolveHost('shop.acme.test', { credentialed: true }),
    ).resolves.toEqual({ kind: 'no_application', workspace: { name: 'Acme' } });
  });

  it('answers for a workspace with NO public project — a domain is not a project page', async () => {
    const priv = await seedTenant('priv2', 'PRIV2', 'members');
    await seedCustomDomain(priv, 'secret.acme.test', 'issued');
    await expect(publicAddressesService.resolveHost('secret.acme.test')).resolves.toEqual({
      kind: 'no_application',
      workspace: { name: 'priv2' },
    });
  });

  it('a MEMBERS-ONLY application is never served on a customer host (MOTIR-9819)', async () => {
    // The member gate stands only on motir.site; no decision puts it on a
    // customer host, so the contract refuses — even to the edge.
    storedAccess = 'members_only';
    const app = await seedApplication(host, { released: true });
    await seedCustomDomain(host, 'shop.acme.test', 'issued', app.id);
    const r = await publicAddressesService.resolveHost('shop.acme.test', { credentialed: true });
    expect(r).toEqual({
      kind: 'members_only_application',
      workspace: { name: 'Acme' },
      application: { id: app.id, slug: 'shop' },
      opensAt: 'shop--acme.motir.example',
      gateApplies: false,
    });
    expect(r).not.toHaveProperty('upstream');
    // …and the anonymous read answers the same refusal.
    await expect(publicAddressesService.resolveHost('shop.acme.test')).resolves.toEqual(r);
    expect(resolveApplicationTarget).not.toHaveBeenCalled();
  });

  it('a MEMBERS-ONLY application with no production address answers opensAt: null', async () => {
    storedAccess = 'members_only';
    const app = await seedApplication(host, { released: true });
    await adminDb.hostedApplication.update({
      where: { id: app.id },
      data: { productionAddress: null },
    });
    await seedCustomDomain(host, 'shop.acme.test', 'issued', app.id);
    const r = await publicAddressesService.resolveHost('shop.acme.test', { credentialed: true });
    expect(r).toEqual({
      kind: 'members_only_application',
      workspace: { name: 'Acme' },
      application: { id: app.id, slug: 'shop' },
      opensAt: null,
      gateApplies: false,
    });
    expect(resolveApplicationTarget).not.toHaveBeenCalled();
  });

  it('FAILS CLOSED: an application left on the column default is members only', async () => {
    // The column's own default, with nothing written: every new application.
    storedAccess = undefined;
    const app = await seedApplication(host, { released: true });
    await seedCustomDomain(host, 'shop.acme.test', 'issued', app.id);
    await expect(
      publicAddressesService.resolveHost('shop.acme.test', { credentialed: true }),
    ).resolves.toMatchObject({ kind: 'members_only_application' });

    expect(
      await adminDb.hostedApplication.findUniqueOrThrow({ where: { id: app.id } }),
    ).toMatchObject({ access: 'members_only' });
    // The contract's read passes the stored value through, and the reader fails
    // closed on one it does not know: only an explicit `public` opens a host.
    await expect(
      withSystemContext((tx) => hostedApplicationRepository.findForHostContract(app.id, tx)),
    ).resolves.toMatchObject({ access: 'members_only' });
    expect(applicationAccessOf('public')).toBe('public');
    for (const stored of [null, undefined, 'members_only', 'PUBLIC', '', 42]) {
      expect(applicationAccessOf(stored), String(stored)).toBe('members_only');
    }
  });

  it('answers the NEW stored value on the next read, with no redeploy (MOTIR-12966)', async () => {
    storedAccess = 'members_only';
    const app = await seedApplication(host, { released: true });
    await seedCustomDomain(host, 'shop.acme.test', 'issued', app.id);
    const ask = () => publicAddressesService.resolveHost('shop.acme.test', { credentialed: true });
    await expect(ask()).resolves.toMatchObject({ kind: 'members_only_application' });

    await adminDb.hostedApplication.update({ where: { id: app.id }, data: { access: 'public' } });
    await expect(ask()).resolves.toMatchObject({ kind: 'application' });

    await adminDb.hostedApplication.update({
      where: { id: app.id },
      data: { access: 'members_only' },
    });
    await expect(ask()).resolves.toMatchObject({ kind: 'members_only_application' });
  });

  it('a REMOVED domain stops answering at once — the same 404 as an unknown host', async () => {
    const app = await seedApplication(host, { released: true });
    const row = await seedCustomDomain(host, 'shop.acme.test', 'issued', app.id);
    await adminDb.publicAddress.delete({ where: { id: row.id } });
    await expect(publicAddressesService.resolveHost('shop.acme.test')).rejects.toBeInstanceOf(
      PublicHostNotFoundError,
    );
  });
});

describe('an EXPIRED app (MOTIR-13398)', () => {
  const APP_HOST = `shop--acme.${BASE}`;
  const DOMAIN = 'shop.acme.test';
  const CLAIMED = new Date('2026-11-01T09:00:00.000Z');
  const DAYS_30 = new Date('2026-12-01T09:00:04.000Z');
  const EXPIRED = {
    kind: 'expired_application',
    workspace: { name: 'Acme' },
    keptForHours: 720,
  } as const;
  const expiredAt = (name: string) => ({
    ...EXPIRED,
    pageUrl: `http://localhost:3000/expired?host=${name}`,
  });

  /** One application reachable on all three arms, with the record its launch wrote. */
  async function seedBuilt(options: {
    state: 'live' | 'handed_over';
    released: boolean;
    record: { expiresAt: Date | null; expiredAt: Date | null } | null;
  }) {
    await seedSubdomain(host, `acme.${BASE}`);
    const app = await seedApplication(host, { released: options.released });
    await adminDb.hostedApplication.update({
      where: { id: app.id },
      data: { state: options.state },
    });
    await adminDb.workspace.update({
      where: { id: host.workspaceId },
      data: { defaultApplicationId: app.id },
    });
    await seedCustomDomain(host, DOMAIN, 'issued', app.id);
    if (options.record) {
      await seedBuildRecord(app.projectRepositoryId, { claimedAt: CLAIMED, ...options.record });
    }
    return app;
  }

  async function seedBuildRecord(
    repositoryId: string,
    data: { claimedAt: Date; expiresAt: Date | null; expiredAt: Date | null; createdAt?: Date },
  ) {
    const choice = await adminDb.onboardingChoice.create({
      data: {
        workspaceId: host.workspaceId,
        userId: host.ownerId,
        ideaText: 'A shop for our members',
        choice: 'build_directly',
      },
    });
    return adminDb.buildRecord.create({
      data: {
        choiceId: choice.id,
        workspaceId: host.workspaceId,
        projectId: host.projectId,
        repositoryId,
        userId: host.ownerId,
        outcome: 'launched',
        ...data,
      },
    });
  }

  const ARMS = [APP_HOST, `acme.${BASE}`, DOMAIN];
  const taken = { expiresAt: DAYS_30, expiredAt: new Date('2026-12-01T09:05:00.000Z') };

  it('answers expired_application on every arm, to anyone and to the edge, with no upstream', async () => {
    await seedBuilt({ state: 'handed_over', released: false, record: taken });
    for (const name of ARMS) {
      for (const credentialed of [false, true]) {
        expect(await publicAddressesService.resolveHost(name, { credentialed }), name).toEqual(
          expiredAt(name),
        );
      }
    }
    expect(resolveApplicationTarget).not.toHaveBeenCalled();
  });

  it('writes nothing: the record and the application read back as they were', async () => {
    const app = await seedBuilt({ state: 'handed_over', released: false, record: taken });
    const read = async () => [
      await adminDb.buildRecord.findMany(),
      await adminDb.hostedApplication.findUnique({ where: { id: app.id } }),
    ];
    const before = await read();
    for (const name of ARMS) await publicAddressesService.resolveHost(name);
    expect(await read()).toEqual(before);
  });

  it('a record kept for less than a full hour says one hour, never none', async () => {
    await seedBuilt({
      state: 'handed_over',
      released: false,
      record: { expiresAt: CLAIMED, expiredAt: DAYS_30 },
    });
    expect(await publicAddressesService.resolveHost(APP_HOST)).toEqual({
      ...expiredAt(APP_HOST),
      keptForHours: 1,
    });
  });

  it('reads the NEWEST record of the repository', async () => {
    const app = await seedBuilt({ state: 'handed_over', released: false, record: taken });
    await seedBuildRecord(app.projectRepositoryId, {
      claimedAt: CLAIMED,
      expiresAt: null,
      expiredAt: null,
      createdAt: new Date(Date.now() + 60_000),
    });
    expect(await publicAddressesService.resolveHost(APP_HOST)).toMatchObject({
      kind: 'no_application',
    });
  });

  it.each([
    ['no build record', null],
    ['a record that carries no expiry', { expiresAt: null, expiredAt: null }],
    ['a record past its expiry but not marked', { expiresAt: DAYS_30, expiredAt: null }],
  ])('handed over with %s answers no_application on every arm', async (_label, record) => {
    await seedBuilt({ state: 'handed_over', released: false, record });
    for (const name of ARMS) {
      expect(await publicAddressesService.resolveHost(name, { credentialed: true }), name).toEqual({
        kind: 'no_application',
        workspace: { name: 'Acme' },
      });
    }
  });

  it('a LIVE application whose record is marked expired answers exactly as before', async () => {
    const app = await seedBuilt({ state: 'live', released: true, record: taken });
    for (const name of ARMS) {
      expect(await publicAddressesService.resolveHost(name), name).toEqual({
        kind: 'application',
        workspace: { name: 'Acme' },
        application: { id: app.id, slug: 'shop' },
      });
    }
    await adminDb.hostedApplication.update({
      where: { id: app.id },
      data: { access: 'members_only' },
    });
    expect(await publicAddressesService.resolveHost(APP_HOST)).toMatchObject({
      kind: 'members_only_application',
    });
  });

  it('a TAKEN-OVER application with its addresses released keeps its 404 and its no_application', async () => {
    const app = await seedBuilt({ state: 'handed_over', released: false, record: null });
    await adminDb.hostedApplication.update({
      where: { id: app.id },
      data: { productionAddress: null },
    });
    await adminDb.publicAddress.updateMany({
      where: { hostname: DOMAIN },
      data: { applicationId: null },
    });
    await expect(publicAddressesService.resolveHost(APP_HOST)).rejects.toBeInstanceOf(
      PublicHostNotFoundError,
    );
    expect(await publicAddressesService.resolveHost(DOMAIN)).toMatchObject({
      kind: 'no_application',
    });
  });

  it('the route answers 200 with the shipped cache bound, as the published schema declares', async () => {
    await seedBuilt({ state: 'handed_over', released: false, record: taken });
    const res = await resolveRoute(new Request(`https://app.test/api/public/hosts/${APP_HOST}`), {
      params: Promise.resolve({ host: APP_HOST }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(HOST_CONTRACT_CACHE_CONTROL);
    expect(res.headers.get('vary')).toBe('Authorization');
    const body = await res.json();
    expect(body).toEqual(expiredAt(APP_HOST));
    expect(publicHostResolutionSchema.parse(body)).toEqual(expiredAt(APP_HOST));
  });
});

describe('the published schema is total over the route’s outcomes (MOTIR-13398)', () => {
  const workspace = { name: 'Acme' };
  const application = { id: 'app_1', slug: 'shop' };

  it.each([
    [{ kind: 'no_application', workspace }],
    [{ kind: 'application', workspace, application }],
    [{ kind: 'application', workspace, application, upstream: UPSTREAM }],
    [
      {
        kind: 'members_only_application',
        workspace,
        application,
        opensAt: null,
        gateApplies: true,
      },
    ],
    [{ kind: 'gate_admitted', workspace, application, gateCookie: 'a.b', returnPath: '/' }],
    [
      {
        kind: 'expired_application',
        workspace,
        keptForHours: 720,
        pageUrl: 'https://app.motir.co/expired?host=shop--acme.motir.site',
      },
    ],
  ])('accepts %j', (body) => {
    expect(publicHostResolutionSchema.parse(body)).toEqual(body);
  });

  it('no longer declares the retired project outcome', () => {
    const project = { identifier: 'ACME', name: 'Acme' };
    expect(
      publicHostResolutionSchema.safeParse({ kind: 'project', project, primary: true }).success,
    ).toBe(false);
  });
});

describe('everything else refuses IDENTICALLY', () => {
  // ⚠️ The point is not that each refuses — it is that they refuse the SAME
  // way. A caller able to tell "no such tenant" from "a tenant exists but is
  // not serving yet" is a caller for whom walking hostnames is worth the
  // trouble.
  it('an unknown host', async () => {
    await expect(publicAddressesService.resolveHost(`nobody.${BASE}`)).rejects.toBeInstanceOf(
      PublicHostNotFoundError,
    );
  });

  it('a leftover legacy ALIAS row — it never redirects, and never reaches the custom-domain branch', async () => {
    // Dormant data from the retired never-released design. The service writes
    // none any more, so the test inserts one.
    const live = await seedSubdomain(host, `old.${BASE}`);
    await adminDb.publicAddress.update({
      where: { id: live.id },
      data: { kind: 'workspace_subdomain_alias', status: 'alias' },
    });
    await seedSubdomain(host, `acme.${BASE}`);
    await expect(publicAddressesService.resolveHost(`old.${BASE}`)).rejects.toBeInstanceOf(
      PublicHostNotFoundError,
    );
  });

  it('a renamed-away-from name and a released name stop answering at once', async () => {
    // ADR §8 Amendment 3 rule 2 — and no row is left behind to answer for them.
    const DAY = 24 * 60 * 60 * 1000;
    await publicSubdomainService.claim(host.workspaceId, 'first', host.ownerId);
    await publicSubdomainService.rename(host.workspaceId, 'second', host.ownerId);
    await expect(publicAddressesService.resolveHost(`first.${BASE}`)).rejects.toBeInstanceOf(
      PublicHostNotFoundError,
    );
    await expect(publicAddressesService.resolveHost(`second.${BASE}`)).resolves.toMatchObject({
      kind: 'no_application',
    });

    // Past the 30-day limit, so the release is allowed.
    await publicSubdomainService.release(
      host.workspaceId,
      host.ownerId,
      new Date(Date.now() + 31 * DAY),
    );
    await expect(publicAddressesService.resolveHost(`second.${BASE}`)).rejects.toBeInstanceOf(
      PublicHostNotFoundError,
    );
    expect(
      await adminDb.publicAddress.count({
        where: { hostname: { in: [`first.${BASE}`, `second.${BASE}`] } },
      }),
    ).toBe(0);
  });

  it('the BASE domain itself', async () => {
    await expect(publicAddressesService.resolveHost(BASE)).rejects.toBeInstanceOf(
      PublicHostNotFoundError,
    );
  });

  it('motir.co, which is not a tenant address at all', async () => {
    await expect(publicAddressesService.resolveHost('motir.co')).rejects.toBeInstanceOf(
      PublicHostNotFoundError,
    );
  });

  it('a customer domain in EVERY non-issued status', async () => {
    // One row, walked through the six states that do not serve. A domain that
    // is merely half-configured must not advertise itself.
    const addr = await seedCustomDomain(host, 'pending.acme.test', 'unverified');
    for (const status of [
      'unverified',
      'verifying',
      'pending_certificate',
      'failed',
      'expired',
      'revoked',
    ] as const) {
      await adminDb.publicAddress.update({ where: { id: addr.id }, data: { status } });
      await expect(
        publicAddressesService.resolveHost('pending.acme.test'),
        status,
      ).rejects.toBeInstanceOf(PublicHostNotFoundError);
      // Invisible to the anonymous read arm, not merely refused by the service.
      expect(await publicAddressRepository.findByHostname('pending.acme.test'), status).toBeNull();
    }
  });

  it('OFF-CLOUD, every host — the capability is absent, not hidden', async () => {
    await seedSubdomain(host, `acme.${BASE}`);
    delete process.env['MOTIR_CLOUD'];
    await expect(publicAddressesService.resolveHost(`acme.${BASE}`)).rejects.toBeInstanceOf(
      PublicAddressesUnavailableError,
    );
  });
});

describe('the motir.site arm (MOTIR-11284)', () => {
  const APP_HOST = `shop--acme.${BASE}`;

  async function setDefault(t: Tenant, applicationId: string | null) {
    await adminDb.workspace.update({
      where: { id: t.workspaceId },
      data: { defaultApplicationId: applicationId },
    });
  }

  async function bareWithDefault(released = true) {
    await seedSubdomain(host, `acme.${BASE}`);
    const app = await seedApplication(host, { released });
    await setDefault(host, app.id);
    return app;
  }

  describe('the bare host', () => {
    it('answers the default application, with no upstream on the anonymous call', async () => {
      const app = await bareWithDefault();
      const r = await publicAddressesService.resolveHost(`acme.${BASE}`);
      expect(r).toEqual({
        kind: 'application',
        workspace: { name: 'Acme' },
        application: { id: app.id, slug: 'shop' },
      });
      expect(r).not.toHaveProperty('upstream');
      expect(resolveApplicationTarget).not.toHaveBeenCalled();
    });

    it('the credentialed call carries the upstream', async () => {
      const app = await bareWithDefault();
      const r = await publicAddressesService.resolveHost(`acme.${BASE}`, { credentialed: true });
      expect(r).toEqual({
        kind: 'application',
        workspace: { name: 'Acme' },
        application: { id: app.id, slug: 'shop' },
        upstream: UPSTREAM,
      });
    });

    it('a members-only default is never an upstream, on either call', async () => {
      storedAccess = 'members_only';
      const app = await bareWithDefault();
      for (const credentialed of [false, true]) {
        const r = await publicAddressesService.resolveHost(`acme.${BASE}`, { credentialed });
        expect(r).toEqual({
          kind: 'members_only_application',
          workspace: { name: 'Acme' },
          application: { id: app.id, slug: 'shop' },
          opensAt: APP_HOST,
          gateApplies: true,
        });
      }
      expect(resolveApplicationTarget).not.toHaveBeenCalled();
    });

    it('an unset access is members only', async () => {
      storedAccess = undefined;
      await bareWithDefault();
      const r = await publicAddressesService.resolveHost(`acme.${BASE}`, { credentialed: true });
      expect(r.kind).toBe('members_only_application');
      expect(r).not.toHaveProperty('upstream');
    });

    it('no production release answers no_application', async () => {
      await bareWithDefault(false);
      await expect(publicAddressesService.resolveHost(`acme.${BASE}`)).resolves.toEqual({
        kind: 'no_application',
        workspace: { name: 'Acme' },
      });
    });

    it('a default application of ANOTHER workspace answers no_application', async () => {
      const other = await seedTenant('other', 'OTH', 'public');
      const theirs = await seedApplication(other, {
        released: true,
        address: `shop--other.${BASE}`,
      });
      await seedSubdomain(host, `acme.${BASE}`);
      await setDefault(host, theirs.id);
      await expect(
        publicAddressesService.resolveHost(`acme.${BASE}`, { credentialed: true }),
      ).resolves.toEqual({ kind: 'no_application', workspace: { name: 'Acme' } });
      expect(resolveApplicationTarget).not.toHaveBeenCalled();
    });

    it('a target that no longer serves the release answers no_application', async () => {
      await bareWithDefault();
      resolveApplicationTarget.mockResolvedValue(null);
      await expect(
        publicAddressesService.resolveHost(`acme.${BASE}`, { credentialed: true }),
      ).resolves.toEqual({ kind: 'no_application', workspace: { name: 'Acme' } });
    });

    it('an all-private workspace answers exactly as one with a public project', async () => {
      const priv = await seedTenant('priv', 'PRIV', 'members');
      await seedSubdomain(priv, `priv.${BASE}`);
      const app = await seedApplication(priv, {
        released: true,
        address: `shop--priv.${BASE}`,
      });
      await setDefault(priv, app.id);
      const r = await publicAddressesService.resolveHost(`priv.${BASE}`, { credentialed: true });
      expect(r).toEqual({
        kind: 'application',
        workspace: { name: 'priv' },
        application: { id: app.id, slug: 'shop' },
        upstream: UPSTREAM,
      });
    });

    it('a private workspace with no default still answers no_application, not the 404', async () => {
      const priv = await seedTenant('priv', 'PRIV', 'members');
      await seedSubdomain(priv, `priv.${BASE}`);
      await expect(publicAddressesService.resolveHost(`priv.${BASE}`)).resolves.toEqual({
        kind: 'no_application',
        workspace: { name: 'priv' },
      });
    });
  });

  describe('the app--label host', () => {
    it('answers the application whose stored production address it is', async () => {
      await seedSubdomain(host, `acme.${BASE}`);
      const app = await seedApplication(host, { released: true });
      const r = await publicAddressesService.resolveHost(APP_HOST, { credentialed: true });
      expect(r).toEqual({
        kind: 'application',
        workspace: { name: 'Acme' },
        application: { id: app.id, slug: 'shop' },
        upstream: UPSTREAM,
      });
      const anon = await publicAddressesService.resolveHost(APP_HOST);
      expect(anon).not.toHaveProperty('upstream');
    });

    it('does not need the application to be the default', async () => {
      await seedSubdomain(host, `acme.${BASE}`);
      await seedApplication(host, { released: true });
      await expect(publicAddressesService.resolveHost(APP_HOST)).resolves.toMatchObject({
        kind: 'application',
      });
    });

    it('a members-only application never carries an upstream', async () => {
      storedAccess = 'members_only';
      await seedSubdomain(host, `acme.${BASE}`);
      const app = await seedApplication(host, { released: true });
      for (const credentialed of [false, true]) {
        const r = await publicAddressesService.resolveHost(APP_HOST, { credentialed });
        expect(r).toEqual({
          kind: 'members_only_application',
          workspace: { name: 'Acme' },
          application: { id: app.id, slug: 'shop' },
          opensAt: APP_HOST,
          gateApplies: true,
        });
      }
      expect(resolveApplicationTarget).not.toHaveBeenCalled();
    });

    it('an unreleased application answers no_application', async () => {
      await seedSubdomain(host, `acme.${BASE}`);
      await seedApplication(host, { released: false });
      await expect(publicAddressesService.resolveHost(APP_HOST)).resolves.toEqual({
        kind: 'no_application',
        workspace: { name: 'Acme' },
      });
    });

    it('an all-private workspace answers exactly as a public one', async () => {
      const priv = await seedTenant('priv', 'PRIV', 'members');
      await seedSubdomain(priv, `priv.${BASE}`);
      const app = await seedApplication(priv, {
        released: true,
        address: `shop--priv.${BASE}`,
      });
      await expect(
        publicAddressesService.resolveHost(`shop--priv.${BASE}`, { credentialed: true }),
      ).resolves.toEqual({
        kind: 'application',
        workspace: { name: 'priv' },
        application: { id: app.id, slug: 'shop' },
        upstream: UPSTREAM,
      });
    });

    it('a RENAMED label stops answering the old app host', async () => {
      await publicSubdomainService.claim(host.workspaceId, 'acme', host.ownerId);
      await seedApplication(host, { released: true });
      await expect(publicAddressesService.resolveHost(APP_HOST)).resolves.toMatchObject({
        kind: 'application',
      });
      await publicSubdomainService.rename(host.workspaceId, 'newname', host.ownerId);
      // The stored address still names the old host; the rebuild no longer matches.
      await expect(publicAddressesService.resolveHost(APP_HOST)).rejects.toBeInstanceOf(
        PublicHostNotFoundError,
      );
    });

    it('a RELEASED label stops answering the old app host', async () => {
      await seedSubdomain(host, `acme.${BASE}`);
      await seedApplication(host, { released: true });
      await adminDb.publicAddress.deleteMany({ where: { workspaceId: host.workspaceId } });
      await expect(publicAddressesService.resolveHost(APP_HOST)).rejects.toBeInstanceOf(
        PublicHostNotFoundError,
      );
    });
  });

  describe('everything else under the base is the single not-found', () => {
    it.each([
      ['an unknown label', `nobody.${BASE}`],
      ['an unknown slug under a held label', `nothere--acme.${BASE}`],
      ['a separator label naming no application', `a--b--c.${BASE}`],
      ['a multi-label host', `a.b.${BASE}`],
      ['the app host of a multi-label host', `shop--acme.x.${BASE}`],
      ['the apex', BASE],
    ])('%s', async (_name, hostname) => {
      await seedSubdomain(host, `acme.${BASE}`);
      await seedApplication(host, { released: true });
      await expect(publicAddressesService.resolveHost(hostname)).rejects.toBeInstanceOf(
        PublicHostNotFoundError,
      );
    });

    it('a bare host whose row is a legacy alias', async () => {
      const live = await seedSubdomain(host, `old.${BASE}`);
      await adminDb.publicAddress.update({
        where: { id: live.id },
        data: { kind: 'workspace_subdomain_alias', status: 'alias' },
      });
      await expect(publicAddressesService.resolveHost(`old.${BASE}`)).rejects.toBeInstanceOf(
        PublicHostNotFoundError,
      );
    });
  });
});

describe('the route’s cache bound — a retired name answers for 30 seconds at most', () => {
  // Story MOTIR-4528 · MOTIR-9511. The database side of rule 2 is exact; a
  // cached 200 is what could keep a retired name answering, so the header IS
  // the promise.
  const call = (h: string, authorization?: string) =>
    resolveRoute(
      new Request(`https://app.motir.co/api/public/hosts/${h}`, {
        headers: authorization ? { authorization } : {},
      }),
      { params: Promise.resolve({ host: h }) },
    );

  it('a 200 carries exactly `public, max-age=30`, with no revalidate window', async () => {
    await seedSubdomain(host, `acme.${BASE}`);
    const res = await call(`acme.${BASE}`);
    expect(res.status).toBe(200);
    expect(HOST_CONTRACT_MAX_AGE_SECONDS).toBe(30);
    expect(res.headers.get('Cache-Control')).toBe(HOST_CONTRACT_CACHE_CONTROL);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=30');
    expect(res.headers.get('Cache-Control')).not.toContain('stale-while-revalidate');
  });

  it('the EDGE’s 200 is private with the same bound, and every 200 varies on who asked', async () => {
    const app = await seedApplication(host, { released: true });
    await seedCustomDomain(host, 'shop.acme.test', 'issued', app.id);
    const edge = await call('shop.acme.test', `Bearer ${EDGE_TOKEN}`);
    expect(edge.status).toBe(200);
    expect(edge.headers.get('Cache-Control')).toBe(HOST_CONTRACT_CREDENTIALED_CACHE_CONTROL);
    expect(edge.headers.get('Cache-Control')).toBe('private, max-age=30');
    expect(edge.headers.get('Vary')).toBe(HOST_CONTRACT_CREDENTIALED_VARY);
    expect(await edge.json()).toMatchObject({ kind: 'application', upstream: UPSTREAM });

    // A wrong token is simply anonymous: no upstream, the shared bound.
    const stranger = await call('shop.acme.test', 'Bearer not-the-token');
    expect(stranger.headers.get('Cache-Control')).toBe(HOST_CONTRACT_CACHE_CONTROL);
    expect(stranger.headers.get('Vary')).toBe('Authorization');
    expect(await stranger.json()).not.toHaveProperty('upstream');

    // No Authorization at all: the anonymous shape, as JSON, with no upstream key.
    const anonymous = await call('shop.acme.test');
    expect(anonymous.headers.get('Cache-Control')).toBe('public, max-age=30');
    expect(anonymous.headers.get('Vary')).toBe('Authorization');
    expect(await anonymous.json()).toEqual({
      kind: 'application',
      workspace: { name: 'Acme' },
      application: { id: app.id, slug: 'shop' },
    });
    expect(resolveApplicationTarget).toHaveBeenCalledTimes(1);
  });

  it('with MOTIR_EDGE_CONTRACT_TOKEN unset, even the edge’s bearer is read anonymously', async () => {
    const app = await seedApplication(host, { released: true });
    await seedCustomDomain(host, 'shop.acme.test', 'issued', app.id);
    delete process.env['MOTIR_EDGE_CONTRACT_TOKEN'];
    const res = await call('shop.acme.test', `Bearer ${EDGE_TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=30');
    expect(await res.json()).not.toHaveProperty('upstream');
    expect(resolveApplicationTarget).not.toHaveBeenCalled();
  });

  it('a 404 is `no-store`, and a legacy alias gets the same 404 body as an unknown host', async () => {
    const live = await seedSubdomain(host, `old.${BASE}`);
    await adminDb.publicAddress.update({
      where: { id: live.id },
      data: { kind: 'workspace_subdomain_alias', status: 'alias' },
    });
    const alias = await call(`old.${BASE}`);
    const unknown = await call(`nobody.${BASE}`);
    for (const res of [alias, unknown]) {
      expect(res.status).toBe(404);
      expect(res.headers.get('Cache-Control')).toBe(NOT_FOUND_CACHE_CONTROL);
    }
    const body = await alias.json();
    expect(body).toEqual(await unknown.json());
    expect(Object.keys(body)).toEqual(['code']);
  });
});

describe('addressesForProject — the ADR §7 default rule', () => {
  it('no address at all → the motir.co URL is primary, and it is never empty', async () => {
    const a = await publicAddressesService.addressesForProject(
      host.projectId,
      host.workspaceId,
      'ACME',
    );
    expect(a.primary).toContain('/p/ACME');
    expect(a.alternates).toEqual([]);
  });

  it('a subdomain claimed → motir.co stays primary, and the subdomain is not listed at all', async () => {
    // The address decision (MOTIR-9790): the bare workspace host belongs to the
    // workspace's default application and serves no project path, so
    // `acme.<base>/ACME` is a 404. Naming it as a canonical or an alternate would
    // send readers and crawlers to a page that does not exist.
    await seedSubdomain(host, `acme.${BASE}`);
    const a = await publicAddressesService.addressesForProject(
      host.projectId,
      host.workspaceId,
      'ACME',
    );
    expect(a.primary).toContain('/p/ACME');
    expect(a.alternates).toEqual([]);
  });

  it('an ISSUED custom domain is never a project address — it serves an application', async () => {
    // ADR MOTIR-9521 §1 retires the primary custom domain: a project's canonical
    // is always its motir.co URL, and a customer domain is neither primary nor
    // an alternate of any project.
    await seedSubdomain(host, `acme.${BASE}`);
    await seedCustomDomain(host, 'roadmap.acme.test', 'issued');
    const a = await publicAddressesService.addressesForProject(
      host.projectId,
      host.workspaceId,
      'ACME',
    );
    expect(a.primary).toContain('/p/ACME');
    expect(a.alternates).toEqual([]);
  });

  it('an ADDED-but-not-issued custom domain is neither primary nor an alternate', async () => {
    // It does not serve, so listing it would put a dead URL in a sitemap.
    await seedCustomDomain(host, 'pending.acme.test', 'pending_certificate');
    const a = await publicAddressesService.addressesForProject(
      host.projectId,
      host.workspaceId,
      'ACME',
    );
    expect([a.primary, ...a.alternates].some((u) => u.includes('pending.acme.test'))).toBe(false);
  });

  it('an ALIAS is never listed — it is a redirect, not an address', async () => {
    const live = await seedSubdomain(host, `old.${BASE}`);
    await adminDb.publicAddress.update({
      where: { id: live.id },
      data: { kind: 'workspace_subdomain_alias', status: 'alias' },
    });
    await seedSubdomain(host, `acme.${BASE}`);
    const a = await publicAddressesService.addressesForProject(
      host.projectId,
      host.workspaceId,
      'ACME',
    );
    expect([a.primary, ...a.alternates].some((u) => u.includes(`old.${BASE}`))).toBe(false);
  });
});

describe('primaryHostsForProjects — the batched crawl read', () => {
  it('agrees with addressesForProject: no project has a host of its own', async () => {
    // Two paths computing one rule is how they come apart. An issued customer
    // domain and a claimed subdomain both present, and neither is a project's.
    await seedSubdomain(host, `acme.${BASE}`);
    await seedCustomDomain(host, 'roadmap.acme.test', 'issued');
    const map = await publicAddressesService.primaryHostsForProjects([
      { id: host.projectId, workspaceId: host.workspaceId, identifier: 'ACME' },
    ]);
    const single = await publicAddressesService.addressesForProject(
      host.projectId,
      host.workspaceId,
      'ACME',
    );
    expect(map.has(host.projectId)).toBe(false);
    expect(single.primary).toContain('/p/ACME');
  });

  it('is empty with a claimed workspace subdomain', async () => {
    await seedSubdomain(host, `acme.${BASE}`);
    const map = await publicAddressesService.primaryHostsForProjects([
      { id: host.projectId, workspaceId: host.workspaceId, identifier: 'ACME' },
    ]);
    expect(map.has(host.projectId)).toBe(false);
  });

  it('handles an empty input without touching the database', async () => {
    await expect(publicAddressesService.primaryHostsForProjects([])).resolves.toEqual(new Map());
  });
});

// ── fixtures ───────────────────────────────────────────────────────────────

function seedSubdomain(t: Tenant, hostname: string) {
  return adminDb.publicAddress.create({
    data: {
      workspaceId: t.workspaceId,
      hostname,
      kind: 'workspace_subdomain',
      status: 'active',
    },
  });
}

function seedCustomDomain(
  t: Tenant,
  hostname: string,
  status: 'unverified' | 'issued' | 'pending_certificate',
  applicationId: string | null = null,
) {
  return adminDb.publicAddress.create({
    data: {
      workspaceId: t.workspaceId,
      applicationId,
      hostname,
      kind: 'custom_domain',
      status,
      verificationToken: `motir-verify-${hostname}`,
    },
  });
}

/** A hosted application of the tenant, with or without a production release. */
async function seedApplication(
  t: Tenant,
  { released, address = 'shop--acme.motir.example' }: { released: boolean; address?: string },
) {
  const repo = await adminDb.projectRepo.create({
    data: {
      workspaceId: t.workspaceId,
      projectId: t.projectId,
      role: 'web',
      name: 'shop',
      position: 'a0',
      seedSource: 'initialised',
    },
  });
  const app = await adminDb.hostedApplication.create({
    data: {
      workspaceId: t.workspaceId,
      projectId: t.projectId,
      projectRepositoryId: repo.id,
      target: 'fly',
      slug: 'shop',
      productionAppName: 'mh-shop',
      productionAddress: address,
      ...(storedAccess ? { access: storedAccess } : {}),
    },
  });
  if (!released) return app;
  const release = await adminDb.hostedRelease.create({
    data: {
      workspaceId: t.workspaceId,
      applicationId: app.id,
      commitSha: 'a'.repeat(40),
      cause: 'merge',
      state: 'live',
    },
  });
  return adminDb.hostedApplication.update({
    where: { id: app.id },
    data: { currentReleaseId: release.id },
  });
}

async function seedTenant(
  tag: string,
  identifier: string,
  mode: ProjectAccessMode,
): Promise<Tenant> {
  const { workspace, owner } = await createTestWorkspace({ name: tag === 'acme' ? 'Acme' : tag });
  const project = await adminDb.project.create({
    data: {
      workspaceId: workspace.id,
      name: `Project ${identifier}`,
      slug: identifier.toLowerCase(),
      identifier,
      ...projectAccessData(mode),
    },
  });
  await seedMotirRepository({ workspaceId: workspace.id, projectId: project.id });
  return {
    workspaceId: workspace.id,
    ownerId: owner.id,
    projectId: project.id,
    identifier,
  };
}
