import { motirAiBaseUrl } from '@/lib/ai/motirAiClient';
import { terminalRelayUrl } from '@/lib/agentTerminal/protocol';
import { gatewayBaseUrl, gatewayRunUrl } from '@/lib/gateway/runKeyClient';
import type { WakeServiceName } from '@/lib/services/serviceWakeService';

// HOW EACH WOKEN SERVICE SAYS IT ANSWERS (MOTIR-12658), as data the wake hold
// reads. Three kinds:
// - `http`: GET `<origin><path>` with no credential; a status `answers` accepts
//   means a live process answered. The origin comes from the accessor core
//   already uses to reach that service — ONLY the accessor, never a function
//   that calls through `aiFetch`, because that seam itself wakes conversation
//   and a probe through it would wake from inside the wait. An accessor that
//   throws (its variable unset on this install) means the service cannot be
//   waited on here.
// - `ecs`: core holds no origin for the code-graph API, so it is read from ECS:
//   a RUNNING task that passed its health check.
// - `none`: raised and not waited on — the queue workers and planning (whose
//   work is picked up when they arrive) and gateway-app (core holds no origin).
//
// Each path is the one motir-infra's load balancer or Service Connect checks.

export interface HttpHealthTarget {
  readonly kind: 'http';
  /** The full probe URL, resolved at call time; throws when the origin is unset. */
  readonly url: () => string;
  /** Whether a status counts as the service answering. */
  readonly answers: (status: number) => boolean;
}

export type HealthTarget = HttpHealthTarget | { readonly kind: 'ecs' } | { readonly kind: 'none' };

const ok = (status: number) => status >= 200 && status < 300;

/**
 * The gateway's status path may want a credential (not verified), so a 401 or
 * 403 also answers: a live process refusing one is awake, and a sleeping service
 * never answers at all.
 */
const okOrRefused = (status: number) => ok(status) || status === 401 || status === 403;

/** The relay's HTTP origin: its WebSocket URL with wss read as https and ws as http, path dropped. */
export function relayHealthUrl(): string {
  const relay = new URL(terminalRelayUrl());
  const protocol =
    relay.protocol === 'wss:' ? 'https:' : relay.protocol === 'ws:' ? 'http:' : relay.protocol;
  return `${protocol}//${relay.host}/healthz`;
}

export const HEALTH_TARGETS: Readonly<Record<WakeServiceName, HealthTarget>> = {
  // motir-infra AI_HEALTH_CHECK_PATH; motir-ai's static `/health` route.
  conversation: { kind: 'http', url: () => `${motirAiBaseUrl()}/health`, answers: ok },
  // motir-infra GATEWAY_HEALTH_CHECK_PATH.
  gateway: { kind: 'http', url: () => `${gatewayBaseUrl()}/api/status`, answers: okOrRefused },
  // The run edge answers `/healthz` itself (motir-gateway edge/lanes/run.conf).
  'gateway-run': { kind: 'http', url: () => `${gatewayRunUrl()}/healthz`, answers: ok },
  // motir-infra RELAY_HEALTH_CHECK_PATH; the relay's own server answers it.
  relay: { kind: 'http', url: relayHealthUrl, answers: ok },
  'codegraph-api': { kind: 'ecs' },
  planning: { kind: 'none' },
  'codegraph-worker': { kind: 'none' },
  'precise-worker': { kind: 'none' },
  'gateway-app': { kind: 'none' },
};
