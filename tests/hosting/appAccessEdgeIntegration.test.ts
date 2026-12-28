import { once } from 'node:events';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as hostContract } from '@/app/api/public/hosts/[host]/route';
import { db } from '@/lib/db';
import { resetHostingFakes } from '@/lib/orchestrator/hosting';
import { appGateService } from '@/lib/services/appGateService';
import { parseOutcome, type FetchLike } from '../../packages/hosting-edge/src/contract';
import type { Transport } from '../../packages/hosting-edge/src/forward';
import { createEdgeServer } from '../../packages/hosting-edge/src/server';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  MOTIR_SITE,
  bindCustomerDomain,
  releaseMotirSiteApp,
  seedMotirSiteApp,
  type MotirSiteApp,
} from '../helpers/motirSiteApp';

// THE EDGE OVER THE REAL CONTRACT (Story MOTIR-9817 · Subtask MOTIR-13616). The edge's own
// server, whose contract `fetch` calls the real host contract route over real Postgres and
// is counted, in front of a loopback app that records what it RECEIVED. No contract answer
// here is written by hand; the edge against hand-written ones is `edgeGate.test.ts`.

const BASE_URL = 'https://app.motir.test';
const EDGE_TOKEN = 'edge-contract-token-for-tests';
const DOMAIN = 'shop.acme.example';

let app: MotirSiteApp;
let upstream: Server;
let edge: Server;
let received: IncomingHttpHeaders[];
let contractCalls: { gate: Record<string, string>; body: { kind?: string } }[];

const portOf = (server: Server) => (server.address() as AddressInfo).port;

/** The edge's one call, answered by the real route. */
const realContract: FetchLike = async (url, init) => {
  const host = decodeURIComponent(url.split('/api/public/hosts/')[1]!);
  const res = await hostContract(new Request(url, init), { params: Promise.resolve({ host }) });
  const headers = Object.entries(init.headers as Record<string, string>);
  contractCalls.push({
    gate: Object.fromEntries(headers.filter(([name]) => name.startsWith('x-motir-'))),
    body: await res.clone().json(),
  });
  return res;
};

const loopback: Transport = {
  request: (options, onResponse) =>
    httpRequest(
      { ...options, protocol: 'http:', hostname: '127.0.0.1', port: portOf(upstream) },
      onResponse,
    ),
  connect: (_origin, onReady) => connect(portOf(upstream), '127.0.0.1', onReady),
};

beforeEach(async () => {
  await truncateAuthTables();
  await adminDb.appGateAdmission.deleteMany();
  resetHostingFakes();
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_BASE_URL', BASE_URL);
  vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', MOTIR_SITE);
  vi.stubEnv('MOTIR_EDGE_CONTRACT_TOKEN', EDGE_TOKEN);
  vi.stubEnv('MOTIR_HOSTING_GATE_SIGNING_KEY', 'test-gate-signing-key');
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  received = [];
  contractCalls = [];
  app = await seedMotirSiteApp();
  await releaseMotirSiteApp(app);

  upstream = createServer((req, res) => {
    received.push(req.headers);
    res.end('from the app');
  }).listen(0, '127.0.0.1');
  edge = createEdgeServer(
    { baseUrl: BASE_URL, contractToken: EDGE_TOKEN, originSecretKey: 'the-hosting-key' },
    { fetch: realContract, transport: loopback },
  ).listen(0, '127.0.0.1');
  await Promise.all([once(upstream, 'listening'), once(edge, 'listening')]);
});
afterEach(async () => {
  for (const server of [edge, upstream]) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await adminDb.appGateAdmission.deleteMany();
  await db.$disconnect();
  await adminDb.$disconnect();
});

type Answer = { status: number; headers: IncomingHttpHeaders; body: string };

/** A visitor's request to `host`, following nothing. */
function visit(host: string, path = '/', cookie?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers = { host, ...(cookie && { cookie }) };
    httpRequest({ host: '127.0.0.1', port: portOf(edge), path, headers }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    })
      .on('error', reject)
      .end();
  });
}

/** Where the door sends the app's owner, as a path on the app's host. */
async function throughTheDoor(host: string, returnPath: string): Promise<string> {
  const result = await appGateService.admit({ userId: app.ownerId, host, returnPath });
  if (!result.admitted) throw new Error('the door refused the owner');
  const url = new URL(result.url);
  expect(url.host).toBe(host);
  return `${url.pathname}${url.search}`;
}

const setAccess = (access: 'public' | 'members_only') =>
  adminDb.hostedApplication.update({ where: { id: app.applicationId }, data: { access } });

describe('a visitor to a members-only app', () => {
  it('goes to the door, comes back with a cookie, and reaches the app', async () => {
    const path = '/orders?page=2&sort=name';
    const first = await visit(app.appHost, path);
    expect(first.status).toBe(303);
    const doorUrl = new URL(first.headers.location!);
    expect(doorUrl.origin + doorUrl.pathname).toBe(`${BASE_URL}/app-access`);
    const asked = Object.fromEntries(doorUrl.searchParams);
    expect(asked).toEqual({ host: app.appHost, return: path });

    const back = await throughTheDoor(asked.host!, asked.return!);
    const admitted = await visit(app.appHost, back);
    expect(admitted.status).toBe(303);
    expect(admitted.headers.location).toBe(path);
    expect(admitted.headers['set-cookie']).toHaveLength(1);
    const [cookie, ...attributes] = admitted.headers['set-cookie']![0]!.split('; ');
    expect(cookie).toMatch(/^__Host-motir-gate=\S+$/);
    expect(attributes.sort()).toEqual([
      'HttpOnly',
      'Max-Age=28800',
      'Path=/',
      'SameSite=Lax',
      'Secure',
    ]);
    expect(received).toEqual([]);

    const opened = await visit(app.appHost, path, cookie);
    expect(opened).toMatchObject({ status: 200, body: 'from the app' });
    expect(received).toHaveLength(1);

    const token = new URLSearchParams(back.split('?')[1]).get('token');
    expect(contractCalls.map((call) => call.gate)).toEqual([
      {},
      { 'x-motir-gate-admission': token },
      { 'x-motir-gate-pass': cookie!.split('=')[1] },
    ]);
  });

  it('gets no cookie from an admission that is used, another host’s or altered', async () => {
    const used = await throughTheDoor(app.appHost, '/');
    expect((await visit(app.appHost, used)).status).toBe(303);
    for (const path of [used, await throughTheDoor(app.bareHost, '/'), `${used}x`]) {
      const refused = await visit(app.appHost, path);
      expect(refused.status).toBe(404);
      expect(refused.headers['set-cookie']).toBeUndefined();
      expect(refused.headers.location).toBeUndefined();
    }
    expect(received).toEqual([]);
  });

  it('is sent to the door again with another host’s cookie', async () => {
    const back = await throughTheDoor(app.bareHost, '/');
    const cookie = (await visit(app.bareHost, back)).headers['set-cookie']![0]!.split(';')[0]!;
    expect((await visit(app.bareHost, '/', cookie)).body).toBe('from the app');
    expect((await visit(app.appHost, '/', cookie)).status).toBe(303);
    expect(received).toHaveLength(1);
  });

  it('shares none of Motir’s cookies with the app, and keeps their own', async () => {
    const back = await throughTheDoor(app.appHost, '/');
    const gate = (await visit(app.appHost, back)).headers['set-cookie']![0]!.split(';')[0]!;
    const motirs = `better-auth.session_token=s; __Host-better-auth.csrf=c; ${gate}`;
    await visit(app.appHost, '/', `cart=7; ${motirs}; theme=dark`);
    await visit(app.appHost, '/', motirs);
    expect(received.map((headers) => headers.cookie)).toEqual(['cart=7; theme=dark', undefined]);
  });
});

describe('where the edge does not run the gate', () => {
  it('a customer domain shows its members-only page, admission or not', async () => {
    await bindCustomerDomain(app, DOMAIN);
    const back = await throughTheDoor(app.appHost, '/');
    for (const path of ['/', back]) {
      const page = await visit(DOMAIN, path);
      expect(page.status).toBe(200);
      expect(page.body).toContain('This site is for members only');
      expect(page.body).toContain(`https://${app.appHost}/`);
      expect(page.headers.location).toBeUndefined();
      expect(page.headers['set-cookie']).toBeUndefined();
    }
    expect(received).toEqual([]);
  });

  it('a public app is open to everyone, on the very next request, until it is not', async () => {
    const gate = [
      vi.spyOn(appGateService, 'verifyPass'),
      vi.spyOn(appGateService, 'consumeAdmission'),
    ];
    await setAccess('public');
    const open = await visit(app.appHost, '/', '__Host-motir-gate=anything');
    expect(open.body).toBe('from the app');
    for (const spy of gate) expect(spy).not.toHaveBeenCalled();
    await setAccess('members_only');
    expect((await visit(app.appHost)).status).toBe(303);
  });

  it('an app with no release, one whose target is gone and an unknown host answer as ever', async () => {
    expect((await visit(`nobody.${MOTIR_SITE}`)).status).toBe(404);
    await setAccess('public');
    resetHostingFakes();
    const gone = await visit(app.appHost);
    await adminDb.hostedApplication.update({
      where: { id: app.applicationId },
      data: { currentReleaseId: null },
    });
    const unreleased = await visit(app.appHost);
    for (const page of [gone, unreleased]) {
      expect(page.status).toBe(200);
      expect(page.body).toContain('Nothing is published here yet');
    }
    expect(received).toEqual([]);
  });
});

describe('the edge’s reading of the contract’s own answers', () => {
  /** The real answers, each broken one field at a time. */
  it('takes them whole or not at all', async () => {
    await visit(app.appHost);
    await visit(app.appHost, await throughTheDoor(app.appHost, '/orders'));
    const [refused, admitted] = contractCalls.map((call) => call.body);
    expect(parseOutcome(refused, BASE_URL)).toMatchObject({
      kind: 'members-only',
      gateApplies: true,
    });
    expect(parseOutcome(admitted, BASE_URL)).toMatchObject({
      kind: 'gate-admitted',
      returnPath: '/orders',
    });
    for (const broken of [
      { ...refused, gateApplies: 'true' },
      { ...refused, kind: 'something_new' },
      { ...admitted, gateCookie: undefined },
      { ...admitted, gateCookie: 'a; Domain=motir.site' },
    ]) {
      expect(parseOutcome(broken, BASE_URL)).toEqual({ kind: 'not-found' });
    }
  });
});
