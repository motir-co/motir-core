// THE EDGE FORWARDER (MOTIR-10127), the process `motir-edge` runs: every
// request to a customer domain makes ONE call to the host contract and is
// dispatched on the answer — forwarded to the application it names, or answered
// with one of the edge's four pages, or, for an app that expired, sent to
// Motir's own page. Total over the seven outcomes `contract.ts` reads, with no
// fall-through to a forward.
//
// ── THE APP GATE (MOTIR-13615) ────────────────────────────────────────────
//
// A members-only app whose gate applies sends its visitor to the door on Motir's
// origin. They come back to `APP_AUTH_PATH` on the app's host with an admission,
// which the contract consumes; the edge then sets the gate cookie and sends them
// on. Whether a host has a gate is only ever the contract's `gateApplies`.
//
// Dependency-free (`node:http`, `node:https`, `node:tls`, `node:crypto`), so the
// image runs this source directly, as the guard's does.

import {
  STATUS_CODES,
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { Duplex } from 'node:stream';
import type { EdgeConfig } from './config.ts';
import {
  createContractClient,
  type EdgeOutcome,
  type FetchLike,
  type GateInput,
} from './contract.ts';
import { credentialHeaders } from './credential.ts';
import { TLS_TRANSPORT, forwardHttp, forwardUpgrade, type Transport } from './forward.ts';
import {
  APP_AUTH_PATH,
  admissionOf,
  appAccessUrl,
  gateCookieHeader,
  gateCookieOf,
} from './gate.ts';
import { pageFor, pageHeaders } from './pages.ts';

export interface EdgeDeps {
  /** The contract call's `fetch`; injected so a test counts and inspects it. */
  readonly fetch: FetchLike;
  /** How an origin is reached; production is TLS. */
  readonly transport?: Transport;
  readonly contractTimeoutMs?: number;
}

/** The visitor's host from `Host`: lower case, without a port, or null. */
export function visitorHostOf(req: IncomingMessage): string | null {
  const raw = req.headers.host?.trim().toLowerCase();
  if (!raw) return null;
  // `[v6]:port` is never a customer domain; a bare name keeps everything before
  // the port separator.
  if (raw.startsWith('[')) return null;
  const host = raw.replace(/:\d+$/, '').replace(/\.$/, '');
  return host === '' ? null : host;
}

interface EdgeAnswer {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

const NOT_FOUND: EdgeOutcome = { kind: 'not-found' };

/** Whether a request is for the path where an admission is consumed. */
function isAdmissionPath(req: IncomingMessage): boolean {
  return req.url!.split('?', 1)[0] === APP_AUTH_PATH;
}

/** What this request presents to the gate: on the admission path the token alone,
 *  anywhere else the visitor's gate cookie. */
function gateInputOf(req: IncomingMessage): GateInput | null {
  const admission = isAdmissionPath(req);
  const value = admission ? admissionOf(req.url!) : gateCookieOf(req.headers.cookie);
  return value === null ? null : { kind: admission ? 'admission' : 'pass', value };
}

/** The gate's answers belong to one path each: an admission is granted only where it
 *  is consumed, and there a refused one is not sent back to the door. */
function gateSettled(outcome: EdgeOutcome, onAdmissionPath: boolean): EdgeOutcome {
  if (outcome.kind === 'gate-admitted' && !onAdmissionPath) return NOT_FOUND;
  if (outcome.kind === 'members-only' && outcome.gateApplies && onAdmissionPath) return NOT_FOUND;
  return outcome;
}

function redirectTo(status: number, location: string, setCookie?: string | null): EdgeAnswer {
  return {
    status,
    headers: {
      location,
      ...(setCookie && { 'set-cookie': setCookie }),
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
      'content-length': '0',
    },
    body: '',
  };
}

type Answered = Exclude<EdgeOutcome, { kind: 'forward' }>;

/** What an outcome that is not forwarded answers. The edge has no page for an
 *  expired app: only Motir knows the reader's language, so it sends them there. The
 *  gate's two redirects are 303, so a refused write is never sent again. */
function answerFor(outcome: Answered, doorUrl: string): EdgeAnswer {
  if (outcome.kind === 'expired-application') return redirectTo(302, outcome.pageUrl);
  if (outcome.kind === 'gate-admitted') {
    return redirectTo(303, outcome.returnPath, gateCookieHeader(outcome.gateCookie));
  }
  if (outcome.kind === 'members-only' && outcome.gateApplies) return redirectTo(303, doorUrl);
  const page = pageFor(outcome);
  return { status: page.status, headers: pageHeaders(page.body), body: page.body };
}

function answerRequest(res: ServerResponse, answer: EdgeAnswer) {
  res.writeHead(answer.status, answer.headers);
  res.end(answer.body);
}

function refuseUpgrade(socket: Duplex, answer: EdgeAnswer) {
  const headers = { ...answer.headers, connection: 'close' };
  let head = `HTTP/1.1 ${answer.status} ${STATUS_CODES[answer.status]}\r\n`;
  for (const [name, value] of Object.entries(headers)) head += `${name}: ${value}\r\n`;
  socket.end(`${head}\r\n${answer.body}`);
}

/** The edge's server, not yet listening. */
export function createEdgeServer(config: EdgeConfig, deps: EdgeDeps): Server {
  const resolve = createContractClient({
    baseUrl: config.baseUrl,
    token: config.contractToken,
    fetch: deps.fetch,
    timeoutMs: deps.contractTimeoutMs,
  });
  const transport = deps.transport ?? TLS_TRANSPORT;

  const outcomeOf = async (req: IncomingMessage): Promise<[EdgeOutcome, string | null]> => {
    const host = visitorHostOf(req);
    if (!host) return [NOT_FOUND, null];
    const outcome = await resolve(host, gateInputOf(req));
    return [gateSettled(outcome, isAdmissionPath(req)), host];
  };

  const answerOf = (outcome: EdgeOutcome, host: string | null, req: IncomingMessage) =>
    answerFor(
      outcome.kind === 'forward' ? { kind: 'not-found' } : outcome,
      appAccessUrl(config.baseUrl, host ?? '', req.url!),
    );

  const targetOf = (outcome: Extract<EdgeOutcome, { kind: 'forward' }>, host: string) => ({
    origin: outcome.origin,
    visitorHost: host,
    credential: credentialHeaders(outcome.credential, config.originSecretKey, outcome.appRef),
  });

  const server = createServer((req, res) => {
    // The body waits in the socket until the forward pipes it on.
    req.pause();
    void outcomeOf(req).then(([outcome, host]) => {
      if (outcome.kind === 'forward' && host) {
        forwardHttp(transport, targetOf(outcome, host), req, res);
        req.resume();
        return;
      }
      req.resume();
      answerRequest(res, answerOf(outcome, host, req));
    });
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    void outcomeOf(req).then(([outcome, host]) => {
      if (outcome.kind === 'forward' && host) {
        forwardUpgrade(transport, targetOf(outcome, host), req, socket, head);
        return;
      }
      refuseUpgrade(socket, answerOf(outcome, host, req));
    });
  });
  return server;
}
