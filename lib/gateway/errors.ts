// The typed failures of motir-core's calls to motir-gateway's per-run key API
// (MOTIR-689). Three, because a caller does something different for each:
//
//   - `GatewayRunKeyConfigError` — THIS deployment is missing `MOTIR_GATEWAY_URL`
//     or `MOTIR_RUN_KEY_MINT_SECRET`. Nothing was sent. An operator fixes it.
//   - `GatewayRunKeyRefusedError` — the gateway ANSWERED and said no (a 4xx, or
//     its own `503 run_keys_not_configured`). Its `code` is the gateway's own.
//   - `GatewayRunKeyUnavailableError` — the gateway could not be reached, did not
//     answer within the deadline, or failed (5xx). Retrying may help.

export abstract class GatewayRunKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class GatewayRunKeyConfigError extends GatewayRunKeyError {}

export class GatewayRunKeyRefusedError extends GatewayRunKeyError {
  constructor(
    readonly status: number,
    /** The gateway's own error code, e.g. `run_key_unauthorized`, or `unknown`. */
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class GatewayRunKeyUnavailableError extends GatewayRunKeyError {}

// --- The tenant-app key API (MOTIR-8339) ---
//
// Distinct classes from the run-key three ON PURPOSE: a caller must be able to
// tell an app-key refusal from a run-key one. The meanings are the same:
//
//   - `GatewayAppKeyConfigError` — THIS deployment is missing `MOTIR_GATEWAY_URL`
//     or `MOTIR_APP_KEY_MINT_SECRET`. Nothing was sent.
//   - `GatewayAppKeyRefusedError` — the gateway ANSWERED and said no: a 4xx, or a
//     503 carrying its own JSON refusal (`app_keys_not_configured`). `code` is its own.
//   - `GatewayAppKeyUnavailableError` — unreachable, timed out, any other 5xx, or
//     an answer that is not the contract's shape. Retrying may help.
//   - `GatewayAppKeyInvalidInputError` — the input was refused before anything was
//     sent: a mint whose quota or model list the gateway would refuse (MOTIR-8341).

export abstract class GatewayAppKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class GatewayAppKeyConfigError extends GatewayAppKeyError {}

export class GatewayAppKeyRefusedError extends GatewayAppKeyError {
  constructor(
    readonly status: number,
    /** The gateway's own error code, e.g. `app_key_not_minted`, or `unknown`. */
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class GatewayAppKeyUnavailableError extends GatewayAppKeyError {}

/** The input was refused before anything was sent (MOTIR-8341). */
export class GatewayAppKeyInvalidInputError extends GatewayAppKeyError {}

// --- The self-serve key API (MOTIR-12937) ---
//
// A fourth family, distinct from the run-key and app-key ones ON PURPOSE: a
// caller must be able to tell a self-serve refusal from an app-key one, and the
// self-serve secret is its own credential. The meanings are the same:
//
//   - `GatewaySelfServeKeyConfigError` — THIS deployment is missing
//     `MOTIR_GATEWAY_URL` or `MOTIR_SELFSERVE_KEY_MINT_SECRET`. Nothing was sent.
//   - `GatewaySelfServeKeyRefusedError` — the gateway ANSWERED and said no: a 4xx
//     (the cap refusal `selfserve_key_cap_reached` included), or a 503 carrying
//     its own JSON refusal (`selfserve_keys_not_configured`). `code` is its own.
//   - `GatewaySelfServeKeyUnavailableError` — unreachable, timed out, any other
//     5xx, or an answer that is not the contract's shape. Retrying may help.
//   - `GatewaySelfServeKeyInvalidInputError` — the input was refused before
//     anything was sent: a value the gateway's own validation would refuse.

export abstract class GatewaySelfServeKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class GatewaySelfServeKeyConfigError extends GatewaySelfServeKeyError {}

export class GatewaySelfServeKeyRefusedError extends GatewaySelfServeKeyError {
  constructor(
    readonly status: number,
    /** The gateway's own error code, e.g. `selfserve_key_cap_reached`, or `unknown`. */
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class GatewaySelfServeKeyUnavailableError extends GatewaySelfServeKeyError {}

/** The input was refused before anything was sent. */
export class GatewaySelfServeKeyInvalidInputError extends GatewaySelfServeKeyError {}

// --- The organization erasure API (MOTIR-13062) ---
//
// A fifth family, distinct from the key ones ON PURPOSE: erasure has its own
// secret and its own refusals (`org_usage_undelivered` above all, which means
// "retry, nothing changed"). The meanings are the same:
//
//   - `GatewayOrgErasureConfigError` — THIS deployment has `MOTIR_GATEWAY_URL` but
//     no `MOTIR_ORG_ERASURE_SECRET`. Nothing was sent.
//   - `GatewayOrgErasureRefusedError` — the gateway ANSWERED and said no: a 4xx
//     (`org_usage_undelivered` is a 409), or a 503 carrying its own JSON refusal.
//   - `GatewayOrgErasureUnavailableError` — unreachable, timed out, any other 5xx,
//     or an answer that is not the contract's shape. Retrying may help.

export abstract class GatewayOrgErasureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class GatewayOrgErasureConfigError extends GatewayOrgErasureError {}

export class GatewayOrgErasureRefusedError extends GatewayOrgErasureError {
  constructor(
    readonly status: number,
    /** The gateway's own error code, e.g. `org_usage_undelivered`, or `unknown`. */
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class GatewayOrgErasureUnavailableError extends GatewayOrgErasureError {}
