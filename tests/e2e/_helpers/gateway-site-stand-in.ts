// A stand-in for Motir Gateway's website, for the browser tests of "Continue
// with Motir" (Story MOTIR-12632 · Subtask MOTIR-12646).
//
// The gateway's real website does not exist yet, so this small HTTP server plays
// its part: a "Continue with Motir" button, the registered callback
// `/auth/motir/callback`, and the account read, renewal and revoke the
// gateway's server makes. It is a REAL server, started and stopped in the test
// runner's own process the way `startPreviewTlsFront` is, because the code
// exchange must come from a server: a browser-side route stub would never prove
// that a code works.
//
// What it keeps and what it shows:
//   - the state, the PKCE verifier and the tokens stay on ITS side, keyed by a
//     session cookie of its own; the client secret, the access token and the
//     refresh token never reach the browser;
//   - each press of the button sends a NEW state;
//   - its pages show only results: the code or error that came back, whether
//     the state matched, the account answer with its status, and the buttons
//     to read again, renew and revoke;
//   - it writes down every request it receives (`requests`), so a test can
//     prove an address was never asked for, and every code per state
//     (`codesFor`), so a test can prove a page fetched ahead did not use one up.
//
// It listens on 127.0.0.1 while Motir runs on `localhost`: cookies ignore the
// port, so two ports on `localhost` would share Motir's session cookie.

import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import {
  E2E_GATEWAY_SITE_CLIENT_ID,
  E2E_GATEWAY_SITE_CLIENT_SECRET,
  currentGatewaySiteOrigin,
} from './gateway-site-const';

/** The stand-in's own session cookie (on 127.0.0.1, never Motir's host). */
const SESSION_COOKIE = 'gw_stand_in_sid';

export interface StandInOrg {
  id: string;
  name: string;
  role: string;
  canManageBilling: boolean;
  suspended: boolean;
}

interface Tokens {
  access_token: string;
  refresh_token: string;
}

interface Session {
  tokens: Tokens | null;
  /** The last answer from Motir, as the page shows it. */
  last: {
    callback?: { code: boolean; error: string | null; state: string | null; matched: boolean };
    exchange?: { status: number; error?: string };
    account?: { status: number; code?: string; body?: unknown };
    renew?: { status: number; error?: string };
    revoke?: { status: number };
  };
}

export interface GatewaySiteStandIn {
  /** `http://127.0.0.1:<port>` — the origin Motir has registered. */
  origin: string;
  /** Every request it received, as `METHOD /path?query`, oldest first. */
  requests: string[];
  /** The states it sent, oldest first. */
  states: string[];
  /** How many codes came back for `state`. */
  codesFor(state: string): number;
  /** The client secret and every token the stand-in has held: what must never
   *  reach the browser. */
  secrets(): string[];
  stop(): Promise<void>;
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

function cookieOf(req: IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

/**
 * Start the stand-in on the origin the lane registered with Motir, talking to
 * the Motir at `motirOrigin` (the lane's `baseURL`).
 */
export async function startGatewaySiteStandIn(motirOrigin: string): Promise<GatewaySiteStandIn> {
  const origin = currentGatewaySiteOrigin();
  const { hostname, port } = new URL(origin);
  const callback = `${origin}/auth/motir/callback`;
  const motir = motirOrigin.replace(/\/$/, '');
  const basic = `Basic ${Buffer.from(
    `${encodeURIComponent(E2E_GATEWAY_SITE_CLIENT_ID)}:${encodeURIComponent(E2E_GATEWAY_SITE_CLIENT_SECRET)}`,
  ).toString('base64')}`;

  const sessions = new Map<string, Session>();
  const pending = new Map<string, { verifier: string; sid: string }>();
  const codes = new Map<string, number>();
  const requests: string[] = [];
  const states: string[] = [];
  const held = new Set<string>([E2E_GATEWAY_SITE_CLIENT_SECRET]);
  const keep = (tokens: Tokens) => {
    held.add(tokens.access_token);
    held.add(tokens.refresh_token);
    return { access_token: tokens.access_token, refresh_token: tokens.refresh_token };
  };

  function sessionFor(req: IncomingMessage, res: ServerResponse): [string, Session] {
    let sid = cookieOf(req, SESSION_COOKIE);
    if (!sid || !sessions.has(sid)) {
      sid = b64url(randomBytes(16));
      sessions.set(sid, { tokens: null, last: {} });
      res.setHeader('set-cookie', `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax`);
    }
    return [sid, sessions.get(sid)!];
  }

  async function tokenRequest(form: Record<string, string>, path: 'token' | 'revoke') {
    return fetch(`${motir}/api/auth/oauth2/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basic,
      },
      body: new URLSearchParams(form).toString(),
    });
  }

  async function errorOf(res: Response): Promise<string | undefined> {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      error_description?: string;
    };
    return [body.error, body.error_description].filter(Boolean).join(': ') || undefined;
  }

  async function readAccount(session: Session): Promise<void> {
    if (!session.tokens) return;
    const res = await fetch(`${motir}/api/gateway/account`, {
      headers: { authorization: `Bearer ${session.tokens.access_token}` },
    });
    const body = (await res.json().catch(() => ({}))) as { code?: string };
    session.last.account = { status: res.status, code: body.code, body };
  }

  function page(session: Session): string {
    const { last } = session;
    const rows: string[] = [];
    if (last.callback) {
      const c = last.callback;
      rows.push(
        `<p data-testid="gw-result">${c.code ? 'code received' : `error: ${escapeHtml(c.error ?? 'none')}`}</p>`,
        `<p data-testid="gw-state">${c.matched ? 'state matched' : 'state did not match'}</p>`,
      );
    }
    if (last.exchange) {
      rows.push(
        `<p data-testid="gw-exchange">exchange ${last.exchange.status}${last.exchange.error ? ` ${escapeHtml(last.exchange.error)}` : ''}</p>`,
      );
    }
    if (last.account) {
      const a = last.account;
      rows.push(`<p data-testid="gw-account-status">account ${a.status}</p>`);
      if (a.code) rows.push(`<p data-testid="gw-account-code">${escapeHtml(a.code)}</p>`);
      if (a.status === 200) {
        const body = a.body as {
          person: { name: string; email: string };
          organizations: StandInOrg[];
        };
        rows.push(
          `<p data-testid="gw-person-name">${escapeHtml(body.person.name)}</p>`,
          `<p data-testid="gw-person-email">${escapeHtml(body.person.email)}</p>`,
          '<ul data-testid="gw-orgs">',
          ...body.organizations.map(
            (o) =>
              `<li data-testid="gw-org" data-org-name="${escapeHtml(o.name)}" data-role="${escapeHtml(o.role)}" data-can-manage-billing="${o.canManageBilling}">${escapeHtml(o.name)} · ${escapeHtml(o.role)} · canManageBilling ${o.canManageBilling}</li>`,
          ),
          '</ul>',
        );
      }
    }
    if (last.renew) {
      rows.push(
        `<p data-testid="gw-renew">renew ${last.renew.status}${last.renew.error ? ` ${escapeHtml(last.renew.error)}` : ''}</p>`,
      );
    }
    if (last.revoke) rows.push(`<p data-testid="gw-revoke">revoke ${last.revoke.status}</p>`);
    const signedIn = session.tokens
      ? `<form method="post" action="/account/read"><button>Read account</button></form>
         <form method="post" action="/account/renew"><button>Renew tokens</button></form>
         <form method="post" action="/account/revoke"><button>Revoke</button></form>`
      : '';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Gateway stand-in</title></head>
<body><main><h1>Gateway stand-in</h1>
<form method="get" action="/start"><button>Continue with Motir</button></form>
${signedIn}
<section data-testid="gw-panel">${rows.join('\n')}</section>
</main></body></html>`;
  }

  function send(res: ServerResponse, status: number, html: string): void {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(html);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', origin);
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    const [sid, session] = sessionFor(req, res);

    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, page(session));

    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(404);
      return void res.end();
    }

    if (req.method === 'GET' && url.pathname === '/start') {
      const state = `gw-${b64url(randomBytes(9))}`;
      const verifier = b64url(randomBytes(32));
      const challenge = b64url(createHash('sha256').update(verifier).digest());
      pending.set(state, { verifier, sid });
      states.push(state);
      const authorize = new URL(`${motir}/api/auth/oauth2/authorize`);
      authorize.search = new URLSearchParams({
        response_type: 'code',
        client_id: E2E_GATEWAY_SITE_CLIENT_ID,
        redirect_uri: callback,
        state,
        scope: 'offline_access',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: `${motir}/api/gateway`,
      }).toString();
      res.writeHead(302, { location: authorize.toString() });
      return void res.end();
    }

    if (req.method === 'GET' && url.pathname === '/auth/motir/callback') {
      const state = url.searchParams.get('state');
      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      const request = state ? pending.get(state) : undefined;
      session.last = {
        callback: {
          code: Boolean(code),
          error,
          state,
          matched: Boolean(request && request.sid === sid),
        },
      };
      if (code && state) codes.set(state, (codes.get(state) ?? 0) + 1);
      if (code && request) {
        pending.delete(state!);
        const answer = await tokenRequest(
          {
            grant_type: 'authorization_code',
            code,
            redirect_uri: callback,
            code_verifier: request.verifier,
          },
          'token',
        );
        if (answer.ok) {
          const body = (await answer.json()) as Tokens;
          session.tokens = keep(body);
          session.last.exchange = { status: answer.status };
          await readAccount(session);
        } else {
          session.last.exchange = { status: answer.status, error: await errorOf(answer) };
        }
      }
      return send(res, 200, page(session));
    }

    if (req.method === 'POST' && url.pathname.startsWith('/account/')) {
      const action = url.pathname.slice('/account/'.length);
      if (session.tokens) {
        if (action === 'read') {
          session.last = {};
          await readAccount(session);
        } else if (action === 'renew') {
          const answer = await tokenRequest(
            { grant_type: 'refresh_token', refresh_token: session.tokens.refresh_token },
            'token',
          );
          session.last = {};
          if (answer.ok) {
            const body = (await answer.json()) as Tokens;
            session.tokens = keep(body);
            session.last.renew = { status: answer.status };
            await readAccount(session);
          } else {
            session.last.renew = { status: answer.status, error: await errorOf(answer) };
          }
        } else if (action === 'revoke') {
          const answer = await tokenRequest(
            { token: session.tokens.refresh_token, token_type_hint: 'refresh_token' },
            'revoke',
          );
          session.last = { revoke: { status: answer.status } };
        }
      }
      res.writeHead(303, { location: '/' });
      return void res.end();
    }

    send(res, 404, '<!doctype html><title>Not found</title><p>Not found</p>');
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`gateway stand-in: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
  server.listen(Number(port), hostname);
  await once(server, 'listening');

  return {
    origin,
    requests,
    states,
    codesFor: (state) => codes.get(state) ?? 0,
    secrets: () => [...held],
    async stop() {
      server.closeAllConnections();
      await promisify(server.close.bind(server))();
    },
  };
}
