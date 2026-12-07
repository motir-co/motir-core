import 'server-only';

import type { TenantAppKeyDto, TenantAppKeyRevokeDto } from '@/lib/dto/tenantAppKey';
import {
  GatewayAppKeyConfigError,
  GatewayAppKeyInvalidInputError,
  GatewayAppKeyRefusedError,
  GatewayAppKeyUnavailableError,
} from '@/lib/gateway/errors';
import {
  appKeyLimitsProblem,
  mintGatewayAppKey,
  revokeGatewayAppKey,
  revokeGatewayAppKeysForProject,
} from '@/lib/gateway/appKeyClient';
import { ServiceStartingError } from '@/lib/serviceWake/errors';
import { wakeAndHold } from '@/lib/services/serviceWakeHoldService';
import {
  TenantAppKeyNotMintedError,
  TenantAppKeyNotRevokedError,
} from '@/lib/tenantAppKeys/errors';

// TENANT-APP KEYS (Story MOTIR-8339) — motir-core's side of the gateway key a
// hosted tenant app (first: a generated prototype on motir.site) calls models with.
// The key carries its project and its paying org INSIDE the credential row, so
// nothing the app sends can change who pays.
//
//   - `mintAppKey`    — for ONE motir-core project and the org that pays for it.
//   - `revokeAppKeys` — one key (rotation: mint the new one, revoke the old keyId)
//     or every live key of a project (teardown).
//
// ⚠️ THIS SERVICE READS NO DATABASE, LOGS NO KEY AND DECIDES NO POLICY. The caller
// resolves the paying organization and hands it in, as `hostedRunKeyService` does;
// WHEN a project gets a key, how it reaches the app and when it rotates belong to
// the caller (the prototype epic, MOTIR-4527). Both functions throw a typed error
// on every failure and leave what to do about it to that caller.
//
// THE GATEWAY MAY BE ASLEEP (MOTIR-12661, story MOTIR-12567). A mint creates a
// key, so it is never sent to a gateway that is still starting: `mintAppKey`
// wakes the gateway and WAITS for its health answer (`wakeAndHold`) after its own
// input refusals and before the one POST. A gateway that does not answer in the
// wake's bound is `TenantAppKeyNotMintedError` `unavailable` — nothing was sent.
// A revoke wakes nothing.

/** The wake label a mint writes on its `service_wake` log line. */
export const TENANT_APP_KEY_MINT_WAKE_TRIGGER = 'tenant-app-key-mint';

/**
 * Wake the gateway and wait for it. Its starting error becomes the mint's
 * `unavailable`; any other wake failure is swallowed, so the client
 * raises its own typed error (`not_configured` on an install with no gateway).
 */
async function wakeGatewayForMint(): Promise<void> {
  try {
    await wakeAndHold(TENANT_APP_KEY_MINT_WAKE_TRIGGER, ['gateway']);
  } catch (err) {
    if (err instanceof ServiceStartingError) {
      throw new TenantAppKeyNotMintedError(
        'unavailable',
        `the gateway is starting up and did not answer within ${err.waitedMs}ms; nothing was minted, try again`,
      );
    }
    // Any other failure is swallowed WITHOUT a log line: this file logs nothing
    // (pinned by its test). The wake service already reports an AWS failure as
    // an outcome rather than a throw, and the client below raises its own error.
  }
}

export interface TenantAppKeyMintInput {
  /** The motir-core project id — the key's `projectRef`. */
  projectId: string;
  /** The organization that pays — the key's `coreOrganizationId`. */
  payingOrganizationId: string;
  expiresAt: Date;
  /** Required: the key's spend ceiling, a positive safe integer in gateway quota
   *  units. The caller chooses it and converts the units; no default exists. */
  quota: number;
  /** Required and non-empty: the key's model allow-list, bare gateway ids. */
  models: string[];
}

/** What a revoke names: one key, or every live key of a project. */
export type TenantAppKeyRevokeTarget = { keyId: number } | { projectId: string };

type FailureClass = typeof TenantAppKeyNotMintedError | typeof TenantAppKeyNotRevokedError;

function failure<C extends FailureClass>(Failure: C, err: unknown): InstanceType<C> {
  if (err instanceof GatewayAppKeyInvalidInputError) {
    return new Failure('invalid_request', err.message) as InstanceType<C>;
  }
  if (err instanceof GatewayAppKeyConfigError) {
    return new Failure('not_configured', err.message) as InstanceType<C>;
  }
  if (err instanceof GatewayAppKeyRefusedError) {
    return new Failure(
      'refused',
      `the gateway refused (${err.status} ${err.code}): ${err.message}`,
      err.code,
    ) as InstanceType<C>;
  }
  if (err instanceof GatewayAppKeyUnavailableError) {
    return new Failure('unavailable', err.message) as InstanceType<C>;
  }
  return new Failure(
    'unavailable',
    err instanceof Error ? err.message : String(err),
  ) as InstanceType<C>;
}

export const tenantAppKeyService = {
  /**
   * Mint a gateway key bound to `projectId` and billed to `payingOrganizationId`
   * on the `app` lane, with the caller's `quota` and `models` unchanged. Throws
   * {@link TenantAppKeyNotMintedError} on every failure; an empty id, an expiry not
   * after `now`, or a quota or model list the gateway would refuse is refused with
   * NO request. Otherwise it wakes the gateway and waits for it before the one
   * request; a gateway still starting at the wake's bound is `unavailable`.
   */
  async mintAppKey(input: TenantAppKeyMintInput, now: Date = new Date()): Promise<TenantAppKeyDto> {
    if (input.projectId.trim() === '' || input.payingOrganizationId.trim() === '') {
      throw new TenantAppKeyNotMintedError(
        'invalid_request',
        'an app key needs a project id and a paying organization id',
      );
    }
    if (input.expiresAt.getTime() <= now.getTime()) {
      throw new TenantAppKeyNotMintedError(
        'invalid_request',
        'an app key must expire in the future',
      );
    }
    const limitsProblem = appKeyLimitsProblem(input.quota, input.models);
    if (limitsProblem !== null) {
      throw new TenantAppKeyNotMintedError('invalid_request', limitsProblem);
    }
    await wakeGatewayForMint();
    try {
      const minted = await mintGatewayAppKey({
        projectRef: input.projectId,
        coreOrganizationId: input.payingOrganizationId,
        expiresAt: input.expiresAt,
        quota: input.quota,
        models: input.models,
      });
      return {
        key: minted.key,
        keyId: minted.keyId,
        projectId: minted.projectRef,
        payingOrganizationId: minted.coreOrganizationId,
        expiresAt: minted.expiresAt,
        lane: minted.lane,
      };
    } catch (err) {
      throw failure(TenantAppKeyNotMintedError, err);
    }
  },

  /**
   * Revoke one key by its gateway id, or every live key of a project. A repeat
   * answers `revoked: 0`, not an error. Throws {@link TenantAppKeyNotRevokedError}
   * on every failure.
   */
  async revokeAppKeys(target: TenantAppKeyRevokeTarget): Promise<TenantAppKeyRevokeDto> {
    try {
      const result =
        'keyId' in target
          ? await revokeGatewayAppKey(target.keyId)
          : await revokeGatewayAppKeysForProject(target.projectId);
      return { revoked: result.revoked };
    } catch (err) {
      throw failure(TenantAppKeyNotRevokedError, err);
    }
  },
};
