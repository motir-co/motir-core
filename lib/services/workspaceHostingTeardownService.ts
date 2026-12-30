import type { Prisma } from '@/generated/prisma/client';
import { isMotirHostedOwner } from '@/lib/git/hostOwnership';
import { motirOwnedOrgLogins } from '@/lib/ciMetering/ownedOrgs';
import { isTenantAccountHandoverState } from '@/lib/ciFleet/hostingTenantAccounts';
import { ReleaseInProgressError } from '@/lib/hosting/errors';
import {
  hostedApplicationRepository,
  type HostedApplicationTeardown,
} from '@/lib/repositories/hostedApplicationRepository';
import { hostingTenantAccountRepository } from '@/lib/repositories/hostingTenantAccountRepository';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { hostedReleaseLeaseService } from '@/lib/services/hostedReleaseLeaseService';
import { previewEnablementService } from '@/lib/services/previewEnablementService';
import { previewLifecycleService } from '@/lib/services/previewLifecycleService';
import {
  hasProductionApp,
  productionTeardownService,
} from '@/lib/services/productionTeardownService';
import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';
import {
  WorkspaceHostingBusyError,
  WorkspaceHostingTeardownError,
  type WorkspaceHostingTeardownStep,
} from '@/lib/workspaces/errors';

// WHAT A WORKSPACE RUNS AT A HOSTING PROVIDER, REMOVED BEFORE THE WORKSPACE IS
// (bug MOTIR-13739). Every row that names a provider resource cascades with its
// workspace, so a workspace deleted first leaves its apps and databases running
// with nothing left to find them by.
//
//   1. refuse while a delete would cut across something: an AWS account on its
//      way to the customer, or a release in flight;
//   2. previews, per repository — the push credential withdrawn, every preview
//      closed and destroyed, the image app and the preview database deleted;
//   3. production, per application — usage settled and charged, the app
//      destroyed, then its database.
//
// The provider work is the two shared services' (`previewLifecycleService`,
// `productionTeardownService`), the same ones a hosted repository's delete uses.
// Each records what it destroyed as it goes, so a retry repeats nothing that
// succeeded, and no provider call runs inside a transaction.
//
// ⚠️ AN APPLICATION ALREADY HANDED OVER IS THE CUSTOMER'S. It runs in an AWS
// account that left Motir, so it is never called. A Fly or serverless application
// never leaves Motir's provider, so its `grace` and `handing_over` states are torn
// down like a live one. An AWS account part-way out is REFUSED: Motir's reach is
// being withdrawn, and the AWS adapter answers "nothing there" for an account it
// may no longer use, which would read as destroyed.

type PreviewHolder = Awaited<
  ReturnType<typeof projectRepoRepository.listHoldingPreviewsByWorkspace>
>[number];

/** What is left to tear down, and where the organisation's AWS account stands. */
interface Holdings {
  apps: HostedApplicationTeardown[];
  previews: PreviewHolder[];
}

/** Whether the application still has an app or a database at a provider. */
function isAtProvider(app: HostedApplicationTeardown): boolean {
  return hasProductionApp(app) || app.databaseProjectId !== null;
}

function detailOf(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown';
}

/** Run one part of the teardown, naming it when it fails. */
async function step(
  workspaceId: string,
  name: WorkspaceHostingTeardownStep,
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await run();
  } catch (err) {
    console.error('[workspaceHostingTeardown] a step failed; the workspace is kept', {
      workspaceId,
      step: name,
      err,
    });
    throw new WorkspaceHostingTeardownError(workspaceId, name, detailOf(err));
  }
}

/** The organisation's AWS account state; the table admits the system context only. */
async function tenantAccountStateOf(workspaceId: string): Promise<string | null> {
  return withSystemContext(async (tx) => {
    const organizationId = await workspaceRepository.findOrganizationId(workspaceId, tx);
    if (!organizationId) return null;
    const account = await hostingTenantAccountRepository.findByOrganizationId(organizationId, tx);
    return account?.state ?? null;
  });
}

/**
 * What the workspace holds that is still Motir's to remove. `accountState` is the
 * organisation's AWS account's: once it is `handed_over`, everything on AWS left
 * with it.
 */
async function readHoldings(
  workspaceId: string,
  accountState: string | null,
  tx: Prisma.TransactionClient,
): Promise<Holdings> {
  const left = (target: string | null) => target === 'aws' && accountState === 'handed_over';
  const apps = await hostedApplicationRepository.listTeardownsByWorkspace(workspaceId, tx);
  const previews = await projectRepoRepository.listHoldingPreviewsByWorkspace(workspaceId, tx);
  return {
    apps: apps.filter((app) => app.state !== 'handed_over' && !left(app.target)),
    previews: previews.filter((row) => !left(row.hostingTarget)),
  };
}

/** Refuse while an AWS holding sits in an account that is being handed over. */
function refuseHandover(workspaceId: string, held: Holdings, accountState: string | null): void {
  const accountLeaving = accountState !== null && isTenantAccountHandoverState(accountState);
  const leaving =
    held.apps.some(
      (app) =>
        app.target === 'aws' &&
        (app.state === 'handing_over' || (accountLeaving && isAtProvider(app))),
    ) ||
    (accountLeaving && held.previews.some((row) => row.hostingTarget === 'aws'));
  if (leaving) throw new WorkspaceHostingBusyError(workspaceId, 'handover');
}

/** Refuse while an application is releasing; a release whose process died is
 *  settled on the way, so it never blocks a delete for good. */
async function refuseReleasing(
  workspaceId: string,
  apps: readonly HostedApplicationTeardown[],
  tx: Prisma.TransactionClient,
): Promise<void> {
  try {
    for (const app of apps) await hostedReleaseLeaseService.refuseInFlight(app.id, tx);
  } catch (err) {
    if (err instanceof ReleaseInProgressError) {
      throw new WorkspaceHostingBusyError(workspaceId, 'release');
    }
    throw err;
  }
}

/** One repository's previews. The record is cleared last, so a run that failed
 *  before it still knows the image app and the preview database to delete. */
async function removePreviews(row: PreviewHolder, owners: readonly string[]): Promise<void> {
  // Only on a repository Motir hosts: a taken-over one is the person's, and Motir
  // does not touch its settings. The previews it runs still go.
  const enabled = row.previewPushNamespace !== null || row.previewEnabledAt !== null;
  if (
    enabled &&
    row.takeoverState !== 'done' &&
    row.githubRepo &&
    isMotirHostedOwner(row.githubRepo.owner, owners)
  ) {
    await previewEnablementService.disable(row.id, { keepPushNamespace: true });
  }
  await previewLifecycleService.teardownRepository(row.id, {
    pushNamespace: row.previewPushNamespace,
  });
  await withWorkspaceServiceContext(row.workspaceId, (tx) =>
    projectRepoRepository.setPreviewEnablement(
      row.id,
      { previewPushNamespace: null, previewEnabledAt: null, previewCredentialExpiresAt: null },
      tx,
    ),
  );
}

export const workspaceHostingTeardownService = {
  /**
   * Remove everything the workspace runs at a hosting provider, on every target.
   * The caller has authorised the delete. Idempotent: a workspace with nothing
   * hosted makes no provider call, and a retry finishes what an earlier run left.
   *
   * @throws WorkspaceHostingBusyError before any provider call, while an AWS
   *   handover or a release is under way.
   * @throws WorkspaceHostingTeardownError when a provider call fails; every row
   *   that names something still running is kept.
   */
  async tearDownWorkspace(workspaceId: string): Promise<void> {
    const accountState = await tenantAccountStateOf(workspaceId);
    const held = await withWorkspaceServiceContext(workspaceId, async (tx) => {
      await hostedApplicationRepository.lockByWorkspace(workspaceId, tx);
      const holdings = await readHoldings(workspaceId, accountState, tx);
      refuseHandover(workspaceId, holdings, accountState);
      await refuseReleasing(workspaceId, holdings.apps, tx);
      return holdings;
    });

    if (held.previews.length > 0) {
      const owners = await motirOwnedOrgLogins();
      for (const row of held.previews) {
        await step(workspaceId, 'previews', () => removePreviews(row, owners));
      }
    }
    for (const app of held.apps) {
      await step(workspaceId, 'production', () =>
        productionTeardownService.removeProductionApp(app, workspaceId),
      );
      await step(workspaceId, 'database', () =>
        productionTeardownService.deleteProductionDatabase(app, workspaceId),
      );
    }
  },

  /** {@link tearDownWorkspace} for every workspace of an organisation — the
   *  erasure sweep's first step, before its hosted repositories are deleted. */
  async tearDownOrganization(organizationId: string): Promise<void> {
    const workspaces = await withSystemContext((tx) =>
      workspaceRepository.listByOrganization(organizationId, tx),
    );
    for (const workspace of workspaces) await this.tearDownWorkspace(workspace.id);
  },

  /** Where the workspace's AWS account stands, read before the delete's own
   *  transaction opens: that one is workspace-bound and cannot read the table. */
  tenantAccountStateOf,

  /**
   * The last look, inside the transaction that deletes the workspace: with its
   * applications locked, nothing of Motir's may still be at a provider. This is
   * what holds when a release or a preview started after the teardown read.
   */
  async assertNothingRunning(
    workspaceId: string,
    accountState: string | null,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await hostedApplicationRepository.lockByWorkspace(workspaceId, tx);
    const held = await readHoldings(workspaceId, accountState, tx);
    await refuseReleasing(workspaceId, held.apps, tx);
    if (held.apps.some(isAtProvider) || held.previews.length > 0) {
      throw new WorkspaceHostingBusyError(workspaceId, 'restarted');
    }
  },
};
