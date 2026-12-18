'use server';

import { selfServeApiService } from '@/lib/services/selfServeApiService';
import {
  SelfServeApiInvalidInputError,
  SelfServeApiKeyNotInOrgError,
  SelfServeApiKeyRefusedError,
} from '@/lib/selfServeApi/errors';
import { commonRefusalOf, logFault, settleOrg } from './settleOrg';

// The keys section's two mutation seams (MOTIR-12941 · Story MOTIR-12472): mint a
// self-serve key and revoke one. Transport only, like the buying actions beside
// them: settle the org and the person from the session (no organization id, project
// id or lane is read from the request — the input type has no such member), call
// ONE method of the shared service, and translate its typed refusals into codes the
// islands word from the catalogue.
//
// ⚠️ THE SECRET LEAVES THIS MODULE ONCE: the mint answer carries the `sk-` secret to
// the island that shows it, and it is in no log line, no error and no refusal.

const LOG = '[settings/organization/api-keys/keys]';

/** The gateway's own refusal code for a mint past the per-org cap. */
const CAP_REACHED_CODE = 'selfserve_key_cap_reached';

/** What the mint form sends: the key's name and its three optional limits, nothing else. */
export interface MintSelfServeKeyInput {
  name: string;
  /** A calendar date, `YYYY-MM-DD`: the key works through the end of that UTC day. */
  expiresOn?: string | null;
  /** US dollars; at most six decimals. */
  quotaUsd?: number | null;
  models?: string[] | null;
}

export type MintSelfServeKeyResult =
  | { ok: true; secret: string; keyId: number; prefix: string; name: string }
  | {
      ok: false;
      code: 'forbidden' | 'suspended' | 'not_available' | 'unavailable' | 'failed';
    }
  | {
      ok: false;
      code: 'cap_reached';
      /** The gateway's own refusal code and message, shown to the person as its reason. */
      reason: { code: string; message: string };
    }
  | { ok: false; code: 'invalid'; field: 'name' | 'expiresAt' | 'quotaUsd' | 'models' | 'request' };

export type RevokeSelfServeKeyResult =
  | { ok: true; revoked: boolean }
  | {
      ok: false;
      code: 'forbidden' | 'suspended' | 'not_available' | 'unavailable' | 'not_found' | 'failed';
    };

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The end of a UTC calendar day, or `null` when `value` is not a real date. */
function endOfUtcDay(value: string): Date | null {
  const m = DATE_ONLY.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d, 23, 59, 59, 999));
  // `Date.UTC` rolls 2026-02-31 over to March: a rolled date is not the one typed.
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d
    ? date
    : null;
}

function invalidField(field: string): 'name' | 'expiresAt' | 'quotaUsd' | 'models' | 'request' {
  return field === 'name' || field === 'expiresAt' || field === 'quotaUsd' || field === 'models'
    ? field
    : 'request';
}

export async function mintSelfServeKeyAction(
  input: MintSelfServeKeyInput,
): Promise<MintSelfServeKeyResult> {
  const settled = await settleOrg();
  if (!settled.ok) return { ok: false, code: settled.reason };

  // Only the four fields of the form are read from the request — and each is taken
  // apart here, so nothing the browser adds can ride along.
  const expiresAt = input.expiresOn ? endOfUtcDay(input.expiresOn) : null;
  if (input.expiresOn && expiresAt === null) {
    return { ok: false, code: 'invalid', field: 'expiresAt' };
  }

  try {
    const minted = await selfServeApiService.mintKey({
      organizationId: settled.organizationId,
      actorUserId: settled.actorUserId,
      name: typeof input.name === 'string' ? input.name : '',
      expiresAt,
      quotaUsd: input.quotaUsd ?? null,
      models: input.models && input.models.length > 0 ? input.models : null,
    });
    return {
      ok: true,
      secret: minted.secret,
      keyId: minted.keyId,
      prefix: minted.prefix,
      name: minted.name,
    };
  } catch (err) {
    if (err instanceof SelfServeApiKeyRefusedError) {
      if (err.gatewayCode === CAP_REACHED_CODE) {
        return {
          ok: false,
          code: 'cap_reached',
          reason: { code: err.gatewayCode, message: err.gatewayMessage },
        };
      }
      logFault(LOG, 'mint', err);
      return { ok: false, code: 'failed' };
    }
    if (err instanceof SelfServeApiInvalidInputError) {
      return { ok: false, code: 'invalid', field: invalidField(err.field) };
    }
    const common = commonRefusalOf(err);
    if (common !== null) return { ok: false, code: common };
    logFault(LOG, 'mint', err);
    return { ok: false, code: 'failed' };
  }
}

export async function revokeSelfServeKeyAction(keyId: number): Promise<RevokeSelfServeKeyResult> {
  const settled = await settleOrg();
  if (!settled.ok) return { ok: false, code: settled.reason };
  if (!Number.isSafeInteger(keyId)) return { ok: false, code: 'not_found' };

  try {
    const revoked = await selfServeApiService.revokeKey({
      organizationId: settled.organizationId,
      actorUserId: settled.actorUserId,
      keyId,
    });
    return { ok: true, revoked: revoked.revoked };
  } catch (err) {
    if (err instanceof SelfServeApiKeyNotInOrgError) return { ok: false, code: 'not_found' };
    if (err instanceof SelfServeApiKeyRefusedError) {
      logFault(LOG, 'revoke', err);
      return { ok: false, code: 'failed' };
    }
    const common = commonRefusalOf(err);
    if (common !== null) return { ok: false, code: common };
    logFault(LOG, 'revoke', err);
    return { ok: false, code: 'failed' };
  }
}
