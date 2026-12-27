import { APP_AUTH_PATH, mintAppAdmission, verifyAppAdmission } from '@/lib/hosting/appGate';
import { PreviewHostingNotConfiguredError } from '@/lib/preview/errors';
import {
  gateSigningKey,
  mintGatePass,
  verifyGatePass,
  type GatePass,
  type GateRefusal,
} from '@/lib/preview/gate';
import { normaliseHost } from '@/lib/publicAddresses/normaliseHost';
import { appGateAdmissionRepository } from '@/lib/repositories/appGateAdmissionRepository';
import { workspaceMembershipRepository } from '@/lib/repositories/workspaceMembershipRepository';
import { tenantHostService } from '@/lib/services/tenantHostService';
import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';

// THE APP GATE's database half (Story MOTIR-9817 · Subtask MOTIR-13613): who is let in to
// a members-only application at its motir.site address. `lib/hosting/appGate.ts` holds the
// admission itself.
//
// Two callers:
//   * `app/(auth)/app-access/page.tsx` on app.motir.co — `admit`, for a signed-in person.
//   * the host contract, asked by the edge — `consumeAdmission` once, then `verifyPass` on
//     every request. The app host carries no Motir session.
//
// Nothing here reads whether the application is members only: the host contract decides
// that, and its refusal is what sends a visitor to the door.

export type AppAdmitResult =
  | { readonly admitted: true; readonly url: string }
  | { readonly admitted: false };

export type ConsumeAppAdmissionResult =
  | { readonly ok: true; readonly cookie: string; readonly returnPath: string }
  | { readonly ok: false; readonly refusal: GateRefusal | 'consumed' };

/** The signing key, or null when this deployment has none: the gate then stays shut. */
function signingKeyOrNull(): string | null {
  try {
    return gateSigningKey();
  } catch (error) {
    if (error instanceof PreviewHostingNotConfiguredError) return null;
    throw error;
  }
}

export const appGateService = {
  /**
   * The door's decision for a signed-in person: let in when they belong to the workspace
   * that owns the application the host names, whatever the project's access mode and
   * whether or not they were added to it. Every other person, and every host that names no
   * application, is refused the SAME way, so the refusal says nothing about what exists.
   */
  async admit(input: {
    userId: string;
    host: string;
    returnPath: string;
  }): Promise<AppAdmitResult> {
    const host = normaliseHost(input.host);
    const named = host ? await tenantHostService.resolve(host) : null;
    const application = named?.application;
    // As the host contract does, never take the host's workspace and the application's on trust.
    if (!host || !application || application.workspaceId !== named.workspace.id) {
      return { admitted: false };
    }

    // ⚠️ UNDER THE WORKSPACE BINDING, not the system context: `workspace_membership`'s read
    // policy has no system arm, so the same read there answers no row for every member and
    // raises nothing. The id is the application row's, never the request's.
    const { workspaceId } = application;
    const membership = await withWorkspaceServiceContext(workspaceId, (tx) =>
      workspaceMembershipRepository.findByUserAndWorkspaceWithRoleDefinition(
        input.userId,
        workspaceId,
        tx,
      ),
    );
    if (!membership) return { admitted: false };

    const { token } = mintAppAdmission(
      { host, sub: input.userId, returnPath: input.returnPath },
      gateSigningKey(),
    );
    const url = new URL(APP_AUTH_PATH, `https://${host}`);
    url.searchParams.set('token', token);
    return { admitted: true, url: url.toString() };
  },

  /**
   * Verify an admission FOR THIS HOST and record it consumed: the gate cookie's value and
   * the path to go on to, or why it was refused — `consumed` for a replay. Expired records
   * are deleted in the same transaction. With no signing key nothing can vouch for the
   * signature, so every admission is refused as `tampered`.
   */
  async consumeAdmission(
    token: string | null | undefined,
    host: string,
    now: Date = new Date(),
  ): Promise<ConsumeAppAdmissionResult> {
    const key = signingKeyOrNull();
    if (key === null) return { ok: false, refusal: 'tampered' };
    const verified = verifyAppAdmission(token, host, key, now);
    if (!verified.ok) return verified;
    const { admission } = verified;
    const fresh = await withSystemContext(async (tx) => {
      await appGateAdmissionRepository.deleteExpired(now, tx);
      return appGateAdmissionRepository.consume(
        { jti: admission.jti, host, expiresAt: new Date(admission.exp) },
        tx,
      );
    });
    if (!fresh) return { ok: false, refusal: 'consumed' };
    return {
      ok: true,
      cookie: mintGatePass(admission, key, now),
      returnPath: admission.returnPath,
    };
  },

  /** The pass a gate cookie carries for THIS host, or null: no cookie, another host's, an
   *  altered or expired one, or a deployment with no signing key. */
  verifyPass(
    value: string | null | undefined,
    host: string,
    now: Date = new Date(),
  ): GatePass | null {
    const key = signingKeyOrNull();
    return key === null ? null : verifyGatePass(value, host, key, now);
  },
};
