import { projectMembershipRepository } from '@/lib/repositories/projectMembershipRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { isPaidAiSubscriptionStatus } from '@/lib/services/aiPlanGateService';
import { readOrgPlan } from '@/lib/services/orgPlanReader';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// How long an app built directly lives, how many a builder may have live at once and what
// each may spend (Story MOTIR-8365 · MOTIR-13389).
//
// ⚠️ THE LIMITS FOLLOW WHO BUILT THE APP, NEVER WHAT WAS BUILT. An app built on a free
// account is in scope; one built on a paying account, or by a member of a project in the
// workspace, is not. Nothing here reads a use case, a project's kind or the entrance the
// build came from.
//
// ⚠️ EVERY IN-SCOPE FIGURE LIVES IN `BUILD_DIRECTLY_LIMITS` AND NOWHERE ELSE. Editing a
// field of the row changes the lifetime, the cap or the budget with no other edit. They are
// starting values, revisited from the credits-per-run measurement.

const DAY_MS = 24 * 60 * 60 * 1000;

export interface BuildDirectlyLimitsRow {
  /** How long the app is kept, from its launch. */
  readonly lifetimeMs: number;
  /** How many live apps one builder may have at once. */
  readonly liveAppCap: number;
  /** The quota the app's gateway key is minted with. */
  readonly perAppCreditBudget: number;
}

export const BUILD_DIRECTLY_LIMITS: Readonly<Record<'free', Readonly<BuildDirectlyLimitsRow>>> =
  Object.freeze({
    free: Object.freeze({
      lifetimeMs: 30 * DAY_MS,
      liveAppCap: 3,
      perAppCreditBudget: 1_500_000,
    }),
  });

/** The quota of an app outside the limits. */
export const ORDINARY_APP_CREDIT_BUDGET = 2_500_000;

/**
 * How far ahead a gateway key's own expiry is set. A mint needs a future expiry even for an
 * app that never expires, so this is a duration each caller counts from its own launch.
 */
export const KEY_ROTATION_HORIZON_MS = 30 * DAY_MS;

/** Who is building: the signed-in account and the workspace it builds in. */
export interface BuildDirectlyBuilderIdentity {
  readonly userId: string;
  readonly workspaceId: string;
}

export type BuildDirectlyStanding = 'free' | 'paying' | 'member' | 'unknown';

export interface BuildDirectlyLimits {
  readonly standing: BuildDirectlyStanding;
  /** Whether the app expires and counts against the live-app cap. */
  readonly inScope: boolean;
  /** Null when the app does not expire. */
  readonly lifetimeMs: number | null;
  /** Null when no cap applies. */
  readonly liveAppCap: number | null;
  readonly perAppCreditBudget: number;
  readonly keyExpiryHorizonMs: number;
  /** The standing could not be read, so the free row was applied. */
  readonly standingUnreadable: boolean;
}

function inScope(standing: 'free' | 'unknown'): BuildDirectlyLimits {
  return {
    standing,
    inScope: true,
    ...BUILD_DIRECTLY_LIMITS.free,
    keyExpiryHorizonMs: KEY_ROTATION_HORIZON_MS,
    standingUnreadable: standing === 'unknown',
  };
}

function outOfScope(standing: 'paying' | 'member'): BuildDirectlyLimits {
  return {
    standing,
    inScope: false,
    lifetimeMs: null,
    liveAppCap: null,
    perAppCreditBudget: ORDINARY_APP_CREDIT_BUDGET,
    keyExpiryHorizonMs: KEY_ROTATION_HORIZON_MS,
    standingUnreadable: false,
  };
}

async function readStanding(
  identity: BuildDirectlyBuilderIdentity,
): Promise<BuildDirectlyStanding> {
  const { userId, workspaceId } = identity;
  const { isMember, organizationId } = await withWorkspaceServiceContext(
    workspaceId,
    async (tx) => {
      const projects = await projectMembershipRepository.findProjectsByUserInWorkspace(
        userId,
        workspaceId,
        tx,
      );
      return {
        isMember: projects.length > 0,
        organizationId: await workspaceRepository.findOrganizationId(workspaceId, tx),
      };
    },
  );
  if (isMember) return 'member';
  if (!organizationId) return 'unknown';

  const plan = await readOrgPlan(organizationId);
  if (plan.kind === 'unknown') return 'unknown';
  if (plan.kind === 'exempt') return 'paying';
  return isPaidAiSubscriptionStatus(plan.subscription.status) ? 'paying' : 'free';
}

/**
 * The limits a builder's app gets, read from the builder's standing now. It takes the
 * identity as an argument and reads no session, so a launch and a background pass ask the
 * same question. Never throws: a standing that cannot be read fails closed to the free row,
 * so it can never grant an app a longer life or a larger budget.
 */
export async function limitsFor(
  identity: BuildDirectlyBuilderIdentity,
): Promise<BuildDirectlyLimits> {
  let standing: BuildDirectlyStanding;
  try {
    standing = await readStanding(identity);
  } catch (err) {
    console.error('[buildDirectlyLimits] the builder standing could not be read (fail-closed)', {
      workspaceId: identity.workspaceId,
      detail: err instanceof Error ? err.name : 'unknown',
    });
    standing = 'unknown';
  }
  return standing === 'free' || standing === 'unknown' ? inScope(standing) : outOfScope(standing);
}
