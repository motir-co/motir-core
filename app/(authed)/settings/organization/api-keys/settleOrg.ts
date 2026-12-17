import 'server-only';

import { getSession } from '@/lib/auth';
import { isCloudBilling } from '@/lib/billing/availability';
import { orgCan } from '@/lib/organizations/capabilities';
import { OrganizationNotFoundError, OrganizationSuspendedError } from '@/lib/organizations/errors';
import {
  SelfServeApiForbiddenError,
  SelfServeApiUnavailableError,
} from '@/lib/selfServeApi/errors';
import { resolveActiveOrganizationForPane } from '@/lib/workspaces/tierDisclosure.server';

// The two things every server action of the API keys page does first (MOTIR-12940,
// MOTIR-12941): settle WHICH org and WHO from the session on the server — never from
// anything the browser sent — and translate the shared service's typed refusals into
// the codes an island words. One module so the buying actions and the keys actions
// cannot settle differently.

/** The org and the actor, settled from the session — or why there is none. */
export type SettledOrg =
  | { ok: true; organizationId: string; actorUserId: string }
  | { ok: false; reason: 'forbidden' | 'unavailable' };

export async function settleOrg(): Promise<SettledOrg> {
  // The route is cloud-only, and a server action is callable on its own.
  if (!isCloudBilling()) return { ok: false, reason: 'unavailable' };
  const session = await getSession();
  if (!session) return { ok: false, reason: 'forbidden' };
  const current = await resolveActiveOrganizationForPane(session.user.id);
  if (!current || !orgCan(current.role, 'manageBilling')) return { ok: false, reason: 'forbidden' };
  return { ok: true, organizationId: current.organization.id, actorUserId: session.user.id };
}

/** The refusals every action of the page can meet, whatever it was doing. */
export type CommonRefusal = 'forbidden' | 'suspended' | 'not_available' | 'unavailable';

/**
 * The refusal a typed error stands for, or `null` when it is none of the shared
 * ones (the caller then words its own, or logs a fault).
 */
export function commonRefusalOf(err: unknown): CommonRefusal | null {
  if (err instanceof OrganizationSuspendedError) return 'suspended';
  if (err instanceof SelfServeApiForbiddenError || err instanceof OrganizationNotFoundError) {
    return 'forbidden';
  }
  if (err instanceof SelfServeApiUnavailableError) {
    // An unset mint secret is a deployment fact, not an outage a retry would clear.
    return err.part === 'gateway' && err.kind === 'not_configured'
      ? 'not_available'
      : 'unavailable';
  }
  return null;
}

/** A fault nobody named: logged by its class only, never its message (it may hold a secret). */
export function logFault(scope: string, action: string, err: unknown): void {
  console.error(`${scope} ${action} failed`, {
    error: err instanceof Error ? err.name : 'UnknownError',
  });
}
