// Node-only GATEWAY APP-KEY boundary mock for E2E (Story MOTIR-8363 · MOTIR-13214).
//
// The build-directly launch mints the per-app gateway key through
// `lib/gateway/appKeyClient.ts` — a POST on `/api/motir/app-keys` — and revokes a
// key minted for a job that never started. Two other seams already claim paths on
// the same gateway origin (`lib/test-hosted-run-mock.ts`: the run-keys paths;
// `lib/test-selfserve-api-mock.ts`: the self-serve-keys paths); neither claims
// `/api/motir/app-keys`, so a with-credit launch driven from a browser had no
// intercept for its mint. This seam answers exactly four requests on the origin
// `MOTIR_GATEWAY_URL` names, each matched on PATHNAME so it shadows nothing else:
//
//   - POST   /api/motir/app-keys                  → 201 the mint answer
//   - DELETE /api/motir/app-keys/:keyId           → 200 {keyId, revoked}
//   - DELETE /api/motir/app-keys?projectRef=<ref> → 200 {projectRef, revoked}
//   - POST   /api/motir/app-keys/:keyId/unlimited → 200 {keyId, updated} (MOTIR-13555)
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
  writeFixtureFileSync,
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

/** The control file: the spec's switch beside the seam's own ledger. */
export interface AppKeysControl {
  /** While true every mint answers 409 `app_key_not_minted`. */
  refuseMint?: boolean;
  minted?: AppKeyLedgerRow[];
}

export interface AppKeysJournalEntry {
  method: string;
  path: string;
  body: unknown;
}

interface MockReply {
  statusCode: number;
  data: object;
  responseOptions: { headers: Record<string, string> };
}
interface MockRequest {
  path: string;
  method: string;
  body?: unknown;
  headers?: unknown;
}

const json = (statusCode: number, data: object): MockReply => ({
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
  if (path) writeFixtureFileSync(path, JSON.stringify(control));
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
  const isOneKey = (p: string) => splitPath(p).pathname.startsWith(`${KEYS_PATH}/`) && !isLift(p);
  const gated = (
    method: 'POST' | 'DELETE',
    match: (p: string) => boolean,
    answer: (req: MockRequest, query: URLSearchParams) => MockReply,
  ) =>
    pool
      .intercept({ path: match, method })
      .reply((req: MockRequest): MockReply => {
        journal(method, req.path, parseBody(req.body));
        const refused = gate(req);
        if (refused) return refused;
        return answer(req, splitPath(req.path).query);
      })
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
}
