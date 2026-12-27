import { once } from 'node:events';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  APP_ACCESS_PATH as DOOR_PATH,
  APP_AUTH_PATH as DOOR_AUTH_PATH,
} from '@/lib/hosting/appGate';
import {
  GATE_COOKIE,
  GATE_COOKIE_MAX_AGE_SECONDS,
  isMotirCookie,
  safeReturnPath,
} from '@/lib/preview/gate';
import type { EdgeConfig } from '../../packages/hosting-edge/src/config';
import { parseOutcome, type FetchLike } from '../../packages/hosting-edge/src/contract';
import type { Transport } from '../../packages/hosting-edge/src/forward';
import {
  APP_ACCESS_PATH,
  APP_AUTH_PATH,
  GATE_COOKIE_NAME,
  admissionOf,
  appAccessUrl,
  gateCookieHeader,
  gateCookieOf,
  safeGateReturnPath,
  withoutMotirCookies,
} from '../../packages/hosting-edge/src/gate';
import { createEdgeServer } from '../../packages/hosting-edge/src/server';

// THE APP GATE AT THE EDGE (MOTIR-13615), shaped like `edgeForwarder.test.ts`: a
// real loopback upstream that records what the app RECEIVED, an injected and
// counted contract `fetch`, and contract answers written by hand. The seam against
// the real host contract is MOTIR-13616's.

const BASE_URL = 'https://app.motir.test';
const CONFIG: EdgeConfig = {
  baseUrl: BASE_URL,
  contractToken: 'edge-bearer',
  originSecretKey: 'the-hosting-key',
};
const HOST = 'shop--acme.motir.site';
const PASS = 'cGFzcw.c2ln';

const membersOnly = (gateApplies?: unknown) => ({
  kind: 'members_only_application',
  workspace: { name: 'Acme' },
  application: { id: 'app_1', slug: 'shop' },
  opensAt: null,
  ...(gateApplies === undefined ? {} : { gateApplies }),
});
const admitted = (over: Record<string, unknown> = {}) => ({
  kind: 'gate_admitted',
  workspace: { name: 'Acme' },
  application: { id: 'app_1', slug: 'shop' },
  gateCookie: PASS,
  returnPath: '/cart?item=7',
  ...over,
});
const application = {
  kind: 'application',
  workspace: { name: 'Acme' },
  application: { id: 'app_1', slug: 'shop' },
  upstream: { origin: 'https://mh-abc.fly.dev', appRef: 'mh-abc', credential: 'none' },
};

let upstream: Server;
let edge: Server;
let edgePort: number;
let received: { headers: IncomingHttpHeaders; url?: string }[];
let upgraded: IncomingHttpHeaders[];
let sockets: Socket[];
let calls: { url: string; headers: Record<string, string> }[];
let answer: { status: number; body: unknown };

const portOf = (server: Server) => (server.address() as AddressInfo).port;

const countedFetch: FetchLike = async (url, init) => {
  calls.push({ url, headers: init.headers as Record<string, string> });
  return new Response(JSON.stringify(answer.body), { status: answer.status });
};

beforeEach(async () => {
  received = [];
  upgraded = [];
  sockets = [];
  calls = [];
  answer = { status: 200, body: application };
  upstream = createServer((req, res) => {
    received.push({ headers: req.headers, url: req.url });
    res.end('from the app');
  });
  upstream.on('upgrade', (req, socket) => {
    upgraded.push(req.headers);
    socket.end('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\n\r\n');
  });
  upstream.on('connection', (s: Socket) => sockets.push(s));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const loopback: Transport = {
    request: (options, onResponse) =>
      httpRequest(
        { ...options, protocol: 'http:', hostname: '127.0.0.1', port: portOf(upstream) },
        onResponse,
      ),
    connect: (_origin, onReady) => connect(portOf(upstream), '127.0.0.1', onReady),
  };
  edge = createEdgeServer(CONFIG, { fetch: countedFetch, transport: loopback });
  edge.on('connection', (s: Socket) => sockets.push(s));
  edge.listen(0, '127.0.0.1');
  await once(edge, 'listening');
  edgePort = portOf(edge);
});

afterEach(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((r) => edge.close(r));
  await new Promise((r) => upstream.close(r));
});

type Sent = { status: number; headers: IncomingHttpHeaders; body: string };

function send(
  path = '/',
  headers: Record<string, string | string[]> = {},
  method = 'GET',
): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: edgePort, method, path, headers: { host: HOST, ...headers } },
      (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** The raw answer to a websocket upgrade. */
async function upgrade(path: string, cookie?: string): Promise<string> {
  const socket = connect(edgePort, '127.0.0.1');
  let data = '';
  socket.on('data', (c: Buffer) => (data += c.toString()));
  await once(socket, 'connect');
  socket.write(
    `GET ${path} HTTP/1.1\r\nhost: ${HOST}\r\nconnection: Upgrade\r\nupgrade: websocket\r\n` +
      `${cookie ? `cookie: ${cookie}\r\n` : ''}\r\n`,
  );
  await once(socket, 'close');
  return data;
}

const gateHeadersOf = (call: { headers: Record<string, string> }) =>
  Object.fromEntries(Object.entries(call.headers).filter(([name]) => /^x-motir-/i.test(name)));

function expectNotFound(res: Sent) {
  expect(res.status).toBe(404);
  expect(res.body).toContain('There’s no site here');
  expect(res.headers.location).toBeUndefined();
  expect(res.headers['set-cookie']).toBeUndefined();
  expect(received).toEqual([]);
}

describe('the edge’s own primitives', () => {
  it('names the cookie and the two paths the gate and its door name', () => {
    expect(GATE_COOKIE_NAME).toBe(GATE_COOKIE);
    expect(APP_ACCESS_PATH).toBe(DOOR_PATH);
    expect(APP_AUTH_PATH).toBe(DOOR_AUTH_PATH);
  });

  it.each([
    [undefined, null],
    ['', null],
    ['theme=dark', null],
    [`theme=dark; ${GATE_COOKIE_NAME}=${PASS}`, PASS],
    [`x${GATE_COOKIE_NAME}=${PASS}`, null],
    [GATE_COOKIE_NAME, null],
    [`${GATE_COOKIE_NAME}=`, null],
    [`${GATE_COOKIE_NAME}=a b`, null],
  ])('reads the gate cookie of %j as %j', (header, expected) => {
    expect(gateCookieOf(header)).toBe(expected);
  });

  it.each([
    ['/__motir/app-auth', null],
    ['/__motir/app-auth?other=1', null],
    ['/__motir/app-auth?token=', null],
    ['/__motir/app-auth?token=a%0d%0ab', null],
    ['/__motir/app-auth?token=abc.def', 'abc.def'],
  ])('reads the admission of %s as %j', (url, expected) => {
    expect(admissionOf(url)).toBe(expected);
  });

  it('strips exactly the cookies the preview gate calls Motir’s', () => {
    const names = [
      GATE_COOKIE_NAME,
      'better-auth.session_token',
      '__Secure-better-auth.session_token',
      '__Host-better-auth.x',
      'session',
      'my-better-auth.x',
      '__Host-other',
    ];
    for (const name of names) {
      expect(withoutMotirCookies(`${name}=1`), name).toBe(isMotirCookie(name) ? null : `${name}=1`);
    }
    expect(withoutMotirCookies(`a=1; ${GATE_COOKIE_NAME}=x; b=2=3`)).toBe('a=1; b=2=3');
    expect(withoutMotirCookies('a=1;b="2"')).toBe('a=1;b="2"');
    expect(withoutMotirCookies(' ; ')).toBeNull();
  });

  it.each([
    ['/cart?item=7#top', '/cart?item=7#top'],
    ['/', '/'],
    [undefined, '/'],
    [7, '/'],
    ['', '/'],
    ['cart', '/'],
    ['https://evil.example/', '/'],
    ['//evil.example', '/'],
    ['/\\evil.example', '/'],
    ['/a\nb', '/'],
    ['/%2F%2Fevil.example', '/'],
    ['/%252Fevil.example', '/'],
    ['/%5Cevil.example', '/'],
    ['/%0d%0aset-cookie:x', '/'],
    ['/%', '/'],
    ['/.//evil.example', '/'],
    [`/${'a'.repeat(2048)}`, '/'],
  ])('makes the return path %j safe as %j', (raw, expected) => {
    expect(safeGateReturnPath(raw)).toBe(expected);
    if (typeof raw === 'string' && raw !== '/.//evil.example') {
      expect(safeReturnPath(raw)).toBe(expected);
    }
  });

  it('builds the door’s address on the contract’s own origin', () => {
    const url = new URL(appAccessUrl(BASE_URL, HOST, '/cart?a=1&b=2'));
    expect(url.origin + url.pathname).toBe(`${BASE_URL}/app-access`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ host: HOST, return: '/cart?a=1&b=2' });
  });

  it('writes the gate cookie for eight hours, on this host alone', () => {
    expect(gateCookieHeader(PASS)).toBe(
      `${GATE_COOKIE_NAME}=${PASS}; Max-Age=${GATE_COOKIE_MAX_AGE_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`,
    );
    expect(gateCookieHeader('a; Domain=motir.site')).toBeNull();
  });
});

describe('parseOutcome', () => {
  it.each([[undefined], [null], ['true'], [1]])(
    'a members-only answer whose gateApplies is %j is not found',
    (gateApplies) => {
      expect(parseOutcome(membersOnly(gateApplies), BASE_URL)).toEqual({ kind: 'not-found' });
    },
  );

  it('keeps the boolean it read', () => {
    for (const gateApplies of [true, false]) {
      expect(parseOutcome(membersOnly(gateApplies), BASE_URL)).toMatchObject({ gateApplies });
    }
  });

  it.each([[undefined], [''], ['a;b'], ['a b'], ['a\r\nb'], ['é'], [7]])(
    'an admitted answer whose cookie is %j is not found',
    (gateCookie) => {
      expect(parseOutcome(admitted({ gateCookie }), BASE_URL)).toEqual({ kind: 'not-found' });
    },
  );

  it('an unusable return path becomes the root', () => {
    expect(parseOutcome(admitted({ returnPath: '//evil.example' }), BASE_URL)).toEqual({
      kind: 'gate-admitted',
      gateCookie: PASS,
      returnPath: '/',
    });
  });
});

describe('the one contract call', () => {
  it('carries no gate header for a visitor who holds nothing', async () => {
    await send('/cart', { cookie: 'theme=dark' });
    expect(calls).toEqual([
      {
        url: `${BASE_URL}/api/public/hosts/${HOST}`,
        headers: { authorization: 'Bearer edge-bearer', accept: 'application/json' },
      },
    ]);
  });

  it('carries the visitor’s gate cookie as their pass', async () => {
    await send('/cart', { cookie: `theme=dark; ${GATE_COOKIE_NAME}=${PASS}` });
    expect(calls.map(gateHeadersOf)).toEqual([{ 'x-motir-gate-pass': PASS }]);
  });

  it('never passes on a gate header the visitor wrote', async () => {
    await send('/', { 'X-Motir-Gate-Pass': 'forged', 'X-Motir-Gate-Admission': 'forged' });
    expect(calls.map(gateHeadersOf)).toEqual([{}]);
    expect(Object.keys(received[0]!.headers).filter((n) => n.startsWith('x-motir-'))).toEqual([]);
  });

  it('carries the admission alone on the admission path', async () => {
    await send(`${APP_AUTH_PATH}?token=abc.def`, { cookie: `${GATE_COOKIE_NAME}=${PASS}` });
    expect(calls.map(gateHeadersOf)).toEqual([{ 'x-motir-gate-admission': 'abc.def' }]);
  });

  it('carries neither on the admission path with no usable token', async () => {
    answer.body = membersOnly(true);
    expectNotFound(await send(APP_AUTH_PATH, { cookie: `${GATE_COOKIE_NAME}=${PASS}` }));
    expect(calls.map(gateHeadersOf)).toEqual([{}]);
  });
});

describe('the door', () => {
  it.each(['GET', 'POST'])('a gated %s goes to the door and reaches no app', async (method) => {
    answer.body = membersOnly(true);
    const res = await send('/cart?item=7&qty=2', {}, method);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(appAccessUrl(BASE_URL, HOST, '/cart?item=7&qty=2'));
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(received).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it.each(['/cart', `${APP_AUTH_PATH}?token=abc.def`])(
    'a customer domain keeps the edge’s own page at %s',
    async (path) => {
      answer.body = membersOnly(false);
      const res = await send(path);
      expect(res.status).toBe(200);
      expect(res.body).toContain('This site is for members only');
      expect(res.headers.location).toBeUndefined();
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(received).toEqual([]);
    },
  );

  it('an answer that does not say whether the gate applies is not found', async () => {
    answer.body = membersOnly();
    expectNotFound(await send('/cart'));
  });
});

describe('the admission path', () => {
  it('sets the gate cookie once and goes on to the path that was asked for', async () => {
    answer.body = admitted();
    const res = await send(`${APP_AUTH_PATH}?token=abc.def`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/cart?item=7');
    expect(res.headers['set-cookie']).toEqual([gateCookieHeader(PASS)]);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(received).toEqual([]);
  });

  it('answers a refused admission not found, never the door again', async () => {
    answer.body = membersOnly(true);
    expectNotFound(await send(`${APP_AUTH_PATH}?token=replayed`));
  });

  it('answers a cookie that cannot be set not found', async () => {
    answer.body = admitted({ gateCookie: 'a; Domain=motir.site' });
    expectNotFound(await send(`${APP_AUTH_PATH}?token=abc.def`));
  });

  it('forwards an app the gate is not consulted for, as on any other path', async () => {
    const res = await send(`${APP_AUTH_PATH}?token=abc.def`);
    expect(res.body).toBe('from the app');
    expect(received).toHaveLength(1);
  });

  it.each([
    [{ kind: 'no_application', workspace: { name: 'Acme' } }, 200, 200],
    [{ ...application, upstream: { ...application.upstream, credential: 'aws_sigv4' } }, 200, 503],
    [{ code: 'NOT_FOUND' }, 404, 404],
  ])('answers %j as on any other path', async (body, status, expected) => {
    answer = { status, body };
    const here = await send(`${APP_AUTH_PATH}?token=abc.def`);
    const there = await send('/');
    expect(here.status).toBe(expected);
    expect(here.body).toBe(there.body);
    expect(here.headers['set-cookie']).toBeUndefined();
  });

  it('an admission granted anywhere else sets nothing', async () => {
    answer.body = admitted();
    expectNotFound(await send('/cart'));
    expectNotFound(await send(`${APP_AUTH_PATH}/more?token=abc.def`));
  });
});

describe('what the app receives', () => {
  it('keeps the visitor’s own cookies and none of Motir’s', async () => {
    await send('/', {
      cookie: `session=abc; ${GATE_COOKIE_NAME}=${PASS}; __Secure-better-auth.session_token=s; theme=dark`,
    });
    expect(received[0]!.headers.cookie).toBe('session=abc; theme=dark');
  });

  it('receives no Cookie header when only Motir’s were sent', async () => {
    await send('/', { cookie: `${GATE_COOKIE_NAME}=${PASS}; better-auth.session_token=s` });
    expect(received[0]!.headers).not.toHaveProperty('cookie');
  });

  it('receives neither on a websocket upgrade', async () => {
    await upgrade('/live', `theme=dark; ${GATE_COOKIE_NAME}=${PASS}`);
    expect(upgraded[0]!.cookie).toBe('theme=dark');
    expect(calls.map(gateHeadersOf)).toEqual([{ 'x-motir-gate-pass': PASS }]);
  });
});

describe('a websocket upgrade meeting a gate answer', () => {
  it('is refused to the door', async () => {
    answer.body = membersOnly(true);
    const raw = await upgrade('/live?room=1');
    expect(raw).toMatch(/^HTTP\/1\.1 303 See Other\r\n/);
    expect(raw).toContain(`location: ${appAccessUrl(BASE_URL, HOST, '/live?room=1')}\r\n`);
    expect(raw).not.toContain('set-cookie');
    expect(upgraded).toEqual([]);
  });

  it('is refused with the admission’s cookie and path', async () => {
    answer.body = admitted();
    const raw = await upgrade(`${APP_AUTH_PATH}?token=abc.def`);
    expect(raw).toMatch(/^HTTP\/1\.1 303 See Other\r\n/);
    expect(raw).toContain('location: /cart?item=7\r\n');
    expect(raw).toContain(`set-cookie: ${gateCookieHeader(PASS)}\r\n`);
    expect(upgraded).toEqual([]);
  });
});
