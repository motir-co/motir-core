import 'server-only';

import {
  GatewayOrgErasureConfigError,
  GatewayOrgErasureRefusedError,
  GatewayOrgErasureUnavailableError,
  GatewayRunKeyConfigError,
} from './errors';
import {
  GATEWAY_RUN_KEY_TIMEOUT_MS,
  MOTIR_GATEWAY_URL_ENV_VAR,
  gatewayBaseUrl,
} from './runKeyClient';

// THE MOTIR-CORE → MOTIR-GATEWAY ORGANIZATION ERASURE CLIENT (MOTIR-13062) — a
// SERVER-ONLY leaf primitive beside `./selfServeKeyClient.ts`. The erasure sweep
// (`organizationErasureSweepService`) calls it once per attempt of its `gateway`
// step, so the gateway forgets a deleted organization: its keys are deleted, its
// consume-log rows lose the org, key id and key name, and its delivered and dead
// usage-outbox rows go.
//
// The contract is the gateway's (`controller/motir_org_erasure.go` there):
//
//   DELETE /api/motir/organizations/:coreOrganizationId/data
//     → 200 {coreOrganizationId, logRowsScrubbed, outboxRowsDeleted, keysDeleted}
//
// authorised by `Authorization: Bearer <MOTIR_ORG_ERASURE_SECRET>` and refusing with
// `{ error: { code, message } }`. It is IDEMPOTENT — a repeat answers 200 with zeros —
// and a 409 `org_usage_undelivered` means the org still has billing events motir-ai
// has not acknowledged: nothing changed, the sweep retries.
//
// ⚠️ `MOTIR_ORG_ERASURE_SECRET` IS READ HERE AND NOWHERE ELSE, AT CALL TIME, and it is
// not the run-key, app-key or self-serve secret: a leak of one must never open the
// others.
//
// ⚠️ A 503 IS CLASSIFIED BY SHAPE, NOT BY CODE NAME (as `selfServeKeyClient.ts`): a
// 503 whose body is the gateway's own JSON refusal is a definite REFUSAL; a 503
// without one (a load balancer's page) and every other 5xx are UNAVAILABLE.

export const MOTIR_ORG_ERASURE_SECRET_ENV_VAR = 'MOTIR_ORG_ERASURE_SECRET';

export interface GatewayOrgErasureResult {
  coreOrganizationId: string;
  logRowsScrubbed: number;
  outboxRowsDeleted: number;
  keysDeleted: number;
}

/**
 * Whether this deployment has a gateway at all. A deployment with no
 * `MOTIR_GATEWAY_URL` (self-hosted) holds no gateway rows, so its erasure step is
 * skipped; one WITH a URL but no secret is a misconfiguration and fails loudly.
 */
export function isGatewayConfigured(): boolean {
  return Boolean(process.env[MOTIR_GATEWAY_URL_ENV_VAR]?.trim());
}

function erasureTarget(): { url: string; secret: string } {
  let url: string;
  try {
    url = gatewayBaseUrl();
  } catch (err) {
    if (err instanceof GatewayRunKeyConfigError) {
      throw new GatewayOrgErasureConfigError(err.message);
    }
    throw err;
  }
  const secret = process.env[MOTIR_ORG_ERASURE_SECRET_ENV_VAR]?.trim();
  if (!secret) {
    throw new GatewayOrgErasureConfigError(`${MOTIR_ORG_ERASURE_SECRET_ENV_VAR} is not set`);
  }
  return { url, secret };
}

async function refusal(res: Response): Promise<Error> {
  let code: string | null = null;
  let message = res.statusText || `the gateway answered ${res.status}`;
  try {
    const body = (await res.json()) as { error?: { code?: unknown; message?: unknown } } | null;
    if (typeof body?.error?.code === 'string') code = body.error.code;
    if (typeof body?.error?.message === 'string') message = body.error.message;
  } catch {
    // not JSON — keep the status line
  }
  const gatewayRefused = res.status < 500 || (res.status === 503 && code !== null);
  if (!gatewayRefused) {
    return new GatewayOrgErasureUnavailableError(`${res.status} ${code ?? 'unknown'}: ${message}`);
  }
  return new GatewayOrgErasureRefusedError(res.status, code ?? 'unknown', message);
}

function count(body: Record<string, unknown>, field: string): number {
  const value = body[field];
  if (typeof value !== 'number') {
    throw new GatewayOrgErasureUnavailableError(`the gateway's answer has no numeric ${field}`);
  }
  return value;
}

/**
 * DELETE /api/motir/organizations/:coreOrganizationId/data. Throws the three typed
 * errors; an answer that is not the contract's shape is UNAVAILABLE, so the sweep
 * does not mark the step done on an answer it cannot read.
 */
export async function eraseGatewayOrganization(
  coreOrganizationId: string,
): Promise<GatewayOrgErasureResult> {
  if (!coreOrganizationId.trim()) {
    throw new GatewayOrgErasureRefusedError(400, 'invalid_org_erasure_request', 'a blank org id');
  }
  const { url, secret } = erasureTarget();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GATEWAY_RUN_KEY_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(
      `${url}/api/motir/organizations/${encodeURIComponent(coreOrganizationId)}/data`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${secret}` },
        signal: controller.signal,
      },
    );
  } catch (err) {
    if (controller.signal.aborted) {
      throw new GatewayOrgErasureUnavailableError(
        `the gateway did not respond within ${GATEWAY_RUN_KEY_TIMEOUT_MS}ms`,
      );
    }
    throw new GatewayOrgErasureUnavailableError(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw await refusal(res);
  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown> | null;
  } catch {
    // handled below
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new GatewayOrgErasureUnavailableError('the gateway answered with no JSON body');
  }
  return {
    coreOrganizationId,
    logRowsScrubbed: count(body, 'logRowsScrubbed'),
    outboxRowsDeleted: count(body, 'outboxRowsDeleted'),
    keysDeleted: count(body, 'keysDeleted'),
  };
}
