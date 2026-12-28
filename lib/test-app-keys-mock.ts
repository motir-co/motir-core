// Node-only GATEWAY APP-KEY boundary mock for E2E (Story MOTIR-8363 · MOTIR-13214).
//
// The build-directly launch mints the per-app gateway key through
// `lib/gateway/appKeyClient.ts` — a POST on `/api/motir/app-keys` — and revokes a
// key minted for a job that never started. Two other seams already claim paths on
// the same gateway origin (`lib/test-hosted-run-mock.ts`: the run-keys paths;
// `lib/test-selfserve-api-mock.ts`: the self-serve-keys paths); neither claims
// `/api/motir/app-keys`, so a with-credit launch driven from a browser had no
// intercept for its mint. This seam answers exactly six requests on the origin
// `MOTIR_GATEWAY_URL` names, each matched on PATHNAME so it shadows nothing else:
//
//   - POST   /api/motir/app-keys                  → 201 the mint answer
//   - DELETE /api/motir/app-keys/:keyId           → 200 {keyId, revoked}
//   - DELETE /api/motir/app-keys?projectRef=<ref> → 200 {projectRef, revoked}
//   - POST   /api/motir/app-keys/:keyId/unlimited → 200 {keyId, updated} (MOTIR-13555)
//   - GET    /api/motir/app-keys/:keyId/usage     → 200 {keyId, usedQuota, remainingQuota, unlimitedQuota}
//     (Story MOTIR-13134 · MOTIR-13456)
//   - GET    /api/motir/app-keys/:keyId/debit?from=&to= → 200 {keyId, from, to, debitedQuota}
//     (Story MOTIR-8367 · MOTIR-13655)
//
// THE USAGE READ IS DRIVEN PER KEY from the control file's `usage` map: the figures the
// spec gave that key, a `hold` that keeps the answer open until the spec clears it, and a
// `refuse` that answers the gateway's own read failure. A key the map does not name
// answers 404 `app_key_not_found` — this seam mints with no figures, so it has none to
// invent. The usage read writes nothing to the ledger.
//
// THE RUN DEBIT READ IS DRIVEN PER KEY THE SAME WAY, from the control file's `debits` map:
// the debit the spec gave that key, whatever window is asked for, echoed with that window.
// It is a map of its own, so a run's figure and the key's lifetime figures never mix.
//
// STATE is one JSON control file (`MOTIR_APP_KEYS_CONTROL_PATH`), re-read on EVERY
// request, written through `lib/test-fixture-file`: the spec's refuse-the-next-mint
// switch (`refuseMint`) and this seam's own ledger of minted keys (`minted`: keyId,
// projectRef, revoked, and lifted once its quota ceiling was lifted). An absent or unreadable file declares nothing — a mint
// succeeds. A JSONL journal (`MOTIR_APP_KEYS_JOURNAL_PATH`) records each answered
// request's method, path with its query string and body — never the Authorization
// header, never the lane secret, never a minted key value; the key value is not
// stored in the ledger either, so no file this seam writes holds one.
//
// ⚠️ THE MINT SECRET'S NAME IS READ FROM THE KEY CLIENT'S EXPORTED CONSTANT. The
// single-reader boundary scan over lib/, app/, components/ and packages/ finds that
// variable in `lib/gateway/appKeyClient.ts` alone; this module must not spell it.

import { randomBytes } from 'node:crypto';
import { MOTIR_APP_KEY_MINT_SECRET_ENV_VAR } from '@/lib/gateway/appKeyClient';
import {
  appendFixtureFileSync,
  readFixtureFileSync,
  replaceFixtureFileSync,
} from '@/lib/test-fixture-file';
import { headerOf } from '@/lib/test-selfserve-api-mock';
import type { MockAgent } from 'undici';

const KEYS_PATH = '/api/motir/app-keys';

export interface AppKeyLedgerRow {
  keyId: number;
  projectRef: string;
  revoked: boolean;
  /** Its quota ceiling was lifted in place. Absent on a key that still carries one. */
  lifted?: boolean;
}

/** What the gateway has recorded for one key, and how its usage read is to answer. */
export interface AppKeyUsageRow {
  usedQuota: number;
  remainingQuota: number;
  /** True for a key with no ceiling; absent, the key has one. */
  unlimitedQuota?: boolean;
  /** While true the usage answer is held open; cleared, it answers the figures then stored. */
  hold?: boolean;
  /** While true the usage read answers 500 `app_key_usage_not_read`. */
  refuse?: boolean;
}

/** What the gateway debited from one key over the run asked about, and how it is to answer. */
export interface AppKeyRunDebitRow {
  debitedQuota: number;
  /** While true the answer is held open; cleared, it answers the figure then stored. */
  hold?: boolean;
  /** While true the read answers 500 `app_key_debit_not_read`. */
  refuse?: boolean;
}

/** The control file: the spec's switches beside the seam's own ledger. */
export interface AppKeysControl {
  /** While true every mint answers 409 `app_key_not_minted`. */
  refuseMint?: boolean;
  minted?: AppKeyLedgerRow[];
  /** Usage by key id (JSON keys are strings). Written by the spec, only read here. */
  usage?: Record<string, AppKeyUsageRow>;
  /** Run debits by key id. Written by the spec, only read here. */
  debits?: Record<string, AppKeyRunDebitRow>;
}

export interface AppKeysJournalEntry {
  method: string;
  path: string;
  body: unknown;
}

interface MockReply {
  statusCode: number;
  /** A function is called when the answer is sent and may resolve later: a held answer. */
  data: object | (() => Promise<object>);
  responseOptions: { headers: Record<string, string> };
}
interface MockRequest {
  path: string;
  method: string;
  body?: unknown;
  headers?: unknown;
}

const json = (statusCode: number, data: MockReply['data']): MockReply => ({
  statusCode,
  data,
  responseOptions: { headers: { 'content-type': 'application/json' } },
});

const gatewayError = (statusCode: number, code: string, message: string): MockReply =>
  json(statusCode, { error: { code, message } });

export function readAppKeysControl(): AppKeysControl {
  const path = process.env['MOTIR_APP_KEYS_CONTROL_PATH'];
  if (!path) return {};
  try {
    const parsed: unknown = JSON.parse(readFixtureFileSync(path));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as AppKeysControl)
      : {};
  } catch {
    // Absent or half-written ⇒ nothing declared.
    return {};
  }
}

function writeControl(control: AppKeysControl): void {
  const path = process.env['MOTIR_APP_KEYS_CONTROL_PATH'];
  if (path) replaceFixtureFileSync(path, JSON.stringify(control));
}

function journal(method: string, path: string, body: unknown): void {
  const file = process.env['MOTIR_APP_KEYS_JOURNAL_PATH'];
  if (!file) return;
  try {
    appendFixtureFileSync(
      file,
      `${JSON.stringify({ method, path, body } satisfies AppKeysJournalEntry)}\n`,
    );
  } catch {
    /* the journal is evidence, not behaviour — never fail a request over it */
  }
}

function parseBody(body: unknown): Record<string, unknown> | null {
  if (typeof body !== 'string' || body.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function splitPath(reqPath: string): { pathname: string; query: URLSearchParams } {
  const at = reqPath.indexOf('?');
  return {
    pathname: at === -1 ? reqPath : reqPath.slice(0, at),
    query: new URLSearchParams(at === -1 ? '' : reqPath.slice(at + 1)),
  };
}

function gate(req: MockRequest): MockReply | null {
  const secret = (process.env[MOTIR_APP_KEY_MINT_SECRET_ENV_VAR] ?? '').trim();
  if (!secret) {
    return gatewayError(
      503,
      'app_keys_not_configured',
      'app keys are not configured on this gateway',
    );
  }
  if (headerOf(req.headers, 'authorization') !== `Bearer ${secret}`) {
    return gatewayError(401, 'app_key_unauthorized', 'the bearer secret is not accepted');
  }
  return null;
}

function mintAnswer(body: Record<string, unknown> | null): MockReply {
  const projectRef = typeof body?.['projectRef'] === 'string' ? body['projectRef'].trim() : '';
  const orgId =
    typeof body?.['coreOrganizationId'] === 'string' ? body['coreOrganizationId'].trim() : '';
  if (!projectRef || !orgId) {
    return gatewayError(
      400,
      'app_key_not_minted',
      'projectRef and coreOrganizationId are required',
    );
  }
  const control = readAppKeysControl();
  if (control.refuseMint) {
    return gatewayError(409, 'app_key_not_minted', 'the gateway refused to mint the key (E2E)');
  }
  const minted = control.minted ?? [];
  const keyId = minted.reduce((max, k) => Math.max(max, k.keyId), 0) + 1;
  writeControl({ ...control, minted: [...minted, { keyId, projectRef, revoked: false }] });
  return json(201, {
    key: `sk-${randomBytes(24).toString('hex')}`,
    keyId,
    projectRef,
    coreOrganizationId: orgId,
    expiresAt: body?.['expiresAt'],
    lane: 'app',
  });
}

function revokeOneAnswer(keyId: number): MockReply {
  const control = readAppKeysControl();
  const row = (control.minted ?? []).find((k) => k.keyId === keyId);
  if (!row || row.revoked) return json(200, { keyId, revoked: 0 });
  row.revoked = true;
  writeControl(control);
  return json(200, { keyId, revoked: 1 });
}

/** The first lift of a live minted key changes it; a repeat, a revoked or unknown key does not. */
function liftAnswer(keyId: number): MockReply {
  const control = readAppKeysControl();
  const row = (control.minted ?? []).find((k) => k.keyId === keyId);
  if (!row || row.revoked || row.lifted) return json(200, { keyId, updated: 0 });
  row.lifted = true;
  writeControl(control);
  return json(200, { keyId, updated: 1 });
}

function revokeProjectAnswer(projectRef: string): MockReply {
  if (!projectRef.trim()) {
    return gatewayError(400, 'app_key_invalid', 'projectRef is required');
  }
  const control = readAppKeysControl();
  let revoked = 0;
  for (const k of control.minted ?? []) {
    if (k.projectRef === projectRef && !k.revoked) {
      k.revoked = true;
      revoked += 1;
    }
  }
  if (revoked > 0) writeControl(control);
  return json(200, { projectRef, revoked });
}

const USAGE_SUFFIX = '/usage';
const DEBIT_SUFFIX = '/debit';
/** How often a held answer re-reads the control file. */
const HOLD_POLL_MS = 50;
/** A held answer is released by itself after this long, so a spec that died holds nothing. */
const HOLD_LIMIT_MS = 120_000;

const usageBody = (keyId: number, row: AppKeyUsageRow | undefined) => ({
  keyId,
  usedQuota: row?.usedQuota ?? 0,
  remainingQuota: row?.remainingQuota ?? 0,
  unlimitedQuota: row?.unlimitedQuota ?? false,
});

/** A held answer, once the spec clears the hold: built from the row stored at that moment. */
function heldBody<Row extends { hold?: boolean }>(
  read: () => Row | undefined,
  body: (row: Row | undefined) => object,
): Promise<object> {
  const deadline = Date.now() + HOLD_LIMIT_MS;
  return new Promise((resolve) => {
    const look = () => {
      const row = read();
      if (row?.hold && Date.now() < deadline) setTimeout(look, HOLD_POLL_MS);
      else resolve(body(row));
    };
    look();
  });
}

function usageAnswer(keyId: number): MockReply {
  const read = () => readAppKeysControl().usage?.[String(keyId)];
  const body = (row: AppKeyUsageRow | undefined) => usageBody(keyId, row);
  const row = read();
  if (!row) return gatewayError(404, 'app_key_not_found', 'no app key has that id');
  if (row.refuse) {
    return gatewayError(500, 'app_key_usage_not_read', 'the usage could not be read (E2E)');
  }
  return json(200, row.hold ? () => heldBody(read, body) : body(row));
}

/** A bound as the route takes it: a non-negative integer of unix seconds, else null. */
function boundOf(query: URLSearchParams, name: string): number | null {
  const raw = query.get(name) ?? '';
  return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
}

function debitAnswer(keyId: number, query: URLSearchParams): MockReply {
  const [from, to] = [boundOf(query, 'from'), boundOf(query, 'to')];
  if (from === null || to === null || to <= from) {
    return gatewayError(400, 'invalid_app_key_request', 'from and to must be ordered unix seconds');
  }
  const read = () => readAppKeysControl().debits?.[String(keyId)];
  const body = (row: AppKeyRunDebitRow | undefined) => ({
    keyId,
    from,
    to,
    debitedQuota: row?.debitedQuota ?? 0,
  });
  const row = read();
  if (!row) return gatewayError(404, 'app_key_not_found', 'no app key has this keyId');
  if (row.refuse) {
    return gatewayError(500, 'app_key_debit_not_read', 'the debit could not be read (E2E)');
  }
  return json(200, row.hold ? () => heldBody(read, body) : body(row));
}

export function installAppKeysBoundaryMock(agent: MockAgent): void {
  const gatewayUrl = process.env['MOTIR_GATEWAY_URL'];
  if (!gatewayUrl) return;
  const pool = agent.get(new URL(gatewayUrl).origin);
  const isKeys = (p: string) => splitPath(p).pathname === KEYS_PATH;
  const LIFT_SUFFIX = '/unlimited';
  const isLift = (p: string) => {
    const { pathname } = splitPath(p);
    return pathname.startsWith(`${KEYS_PATH}/`) && pathname.endsWith(LIFT_SUFFIX);
  };
  const isUsage = (p: string) => {
    const { pathname } = splitPath(p);
    return pathname.startsWith(`${KEYS_PATH}/`) && pathname.endsWith(USAGE_SUFFIX);
  };
  const isDebit = (p: string) => {
    const { pathname } = splitPath(p);
    return pathname.startsWith(`${KEYS_PATH}/`) && pathname.endsWith(DEBIT_SUFFIX);
  };
  const isOneKey = (p: string) =>
    splitPath(p).pathname.startsWith(`${KEYS_PATH}/`) && !isLift(p) && !isUsage(p) && !isDebit(p);
  const gated = (
    method: 'GET' | 'POST' | 'DELETE',
    match: (p: string) => boolean,
    answer: (req: MockRequest, query: URLSearchParams) => MockReply,
  ) =>
    pool
      .intercept({ path: match, method })
      // The agent accepts a body that is a function resolving later (a held answer);
      // its types name only the settled forms.
      .reply(((req: MockRequest): MockReply => {
        journal(method, req.path, parseBody(req.body));
        const refused = gate(req);
        if (refused) return refused;
        return answer(req, splitPath(req.path).query);
      }) as never)
      .persist();

  gated('POST', isKeys, (req) => mintAnswer(parseBody(req.body)));
  gated('DELETE', isKeys, (_req, query) => revokeProjectAnswer(query.get('projectRef') ?? ''));
  gated('DELETE', isOneKey, (req) => {
    const id = Number(decodeURIComponent(splitPath(req.path).pathname.slice(KEYS_PATH.length + 1)));
    if (!Number.isSafeInteger(id) || id <= 0) {
      return gatewayError(400, 'app_key_invalid', 'keyId must be a positive integer');
    }
    return revokeOneAnswer(id);
  });
  gated('POST', isLift, (req) => {
    const { pathname } = splitPath(req.path);
    const raw = pathname.slice(KEYS_PATH.length + 1, pathname.length - LIFT_SUFFIX.length);
    const id = Number(decodeURIComponent(raw));
    if (raw === '' || !Number.isSafeInteger(id) || id <= 0) {
      return gatewayError(400, 'app_keys_not_lifted', 'keyId must be a positive integer');
    }
    return liftAnswer(id);
  });
  gated('GET', isUsage, (req) => {
    const { pathname } = splitPath(req.path);
    const raw = pathname.slice(KEYS_PATH.length + 1, pathname.length - USAGE_SUFFIX.length);
    const id = Number(decodeURIComponent(raw));
    if (raw === '' || !Number.isSafeInteger(id) || id <= 0) {
      return gatewayError(400, 'invalid_app_key_request', 'keyId must be a positive integer');
    }
    return usageAnswer(id);
  });
  gated('GET', isDebit, (req, query) => {
    const { pathname } = splitPath(req.path);
    const raw = pathname.slice(KEYS_PATH.length + 1, pathname.length - DEBIT_SUFFIX.length);
    const id = Number(decodeURIComponent(raw));
    if (raw === '' || !Number.isSafeInteger(id) || id <= 0) {
      return gatewayError(400, 'invalid_app_key_request', 'keyId must be a positive integer');
    }
    return debitAnswer(id, query);
  });
}
