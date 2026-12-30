import type { GithubInstallation, GithubRepo, Prisma } from '@/generated/prisma/client';
import { assertWorkspaceOrgNotClosing } from '@/lib/organizations/closingGuard';
import { assertOrgAdmin } from '@/lib/services/organizationAccessService';
import { withSystemContext, withSystemReach, withWorkspaceContext } from '@/lib/workspaces/context';
import { githubInstallationRepository } from '@/lib/repositories/githubInstallationRepository';
import { resolveOrganizationId } from '@/lib/github/resolveOrganizationId';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { githubRepoRepository } from '@/lib/repositories/githubRepoRepository';
import { codeGraphOffboardingService } from '@/lib/services/codeGraphOffboardingService';
import { toGithubInstallationDTO } from '@/lib/mappers/githubMappers';
import { encryptToken, decryptToken } from '@/lib/gitlab/tokenCrypto';
import {
  buildAuthorizeUrl,
  exchangeCodeForToken,
  fetchGitlabUser,
  GITLAB_REFRESH_TIMEOUT_MS,
  refreshAccessToken,
} from '@/lib/gitlab/gitlabOAuth';
import { getGitProvider } from '@/lib/git';
import { enqueueCodeGraphIndex } from '@/lib/github/indexEnqueue';
import { GitlabConnectionNotFoundError, GitlabProjectNotFoundError } from '@/lib/gitlab/errors';
import { ensureProjectWebhook, removeProjectWebhook } from '@/lib/gitlab/projectWebhook';
import type { GithubInstallationDTO } from '@/lib/dto/github';
import type { GitlabSelectableProjectDTO } from '@/lib/dto/gitlab';
import type { CodeGraphOffboardReason } from '@/lib/codeGraph/offboarding';
import type { InstallationToken } from '@/lib/git/types';
import type { ReleasedGitlabProjects } from '@/lib/services/workspaceGitHandoverService';

// GitLab connection service (Story 7.23 · MOTIR-1474) — the GitLab half of the
// GitProvider seam's connect + token layer. Owns the OAuth orchestration (build
// authorize URL, code→token exchange, the `GET /user` bind), token encryption,
// and the transactional token store + refresh. GitLab connections are the SHARED
// `GithubInstallation` entity under `provider: 'gitlab'` (the card's "no new
// parallel model"); the routes are HTTP-only.
//
// UNLIKE GitHub (which mints installation tokens on demand from an App key and
// stores nothing), GitLab's OAuth grant issues an access + refresh token per
// connection that we PERSIST (encrypted) and refresh. GitLab ROTATES the refresh
// token on every refresh, so a refresh MUST be serialized against concurrent
// mints — `getAccessToken` holds a FOR UPDATE row lock across the refresh so two
// callers can't both spend the same (single-use) refresh token.

// Re-mint this many ms BEFORE the reported expiry so an in-flight call never
// races the boundary (GitLab access tokens last ~2h; a 60s skew is ample).
const EXPIRY_SKEW_MS = 60_000;

/** The synthetic, stable id of an organisation's connection to one GitLab account. GitLab has
 *  no host "installation id", so it is made from the two things a connection is between: the
 *  organisation that owns it and the account that authorized it (MOTIR-13764). A connection
 *  made before that carries `gitlab-ws-<workspaceId>` and keeps it: the id is opaque, and jobs
 *  already queued name it. */
function connectionId(organizationId: string, gitlabUserId: number): string {
  return `gitlab-org-${organizationId}-${gitlabUserId}`;
}

/**
 * The organisation's existing connection to the GitLab account that just authorized, or null
 * when the account is new to it. An older id does not carry the GitLab user, so those rows are
 * matched by login; when several workspaces had each connected the same account, the one made
 * from the acting workspace comes first.
 */
async function findAccountConnection(
  args: { organizationId: string; workspaceId: string; id: number; username: string },
  tx: Prisma.TransactionClient,
): Promise<GithubInstallation | null> {
  const owned = await githubInstallationRepository.listGitlabByOrganization(
    args.organizationId,
    tx,
  );
  const current = connectionId(args.organizationId, args.id);
  const exact = owned.find((row) => row.installationId === current);
  if (exact) return exact;
  const legacy = owned.filter(
    (row) => row.installationId.startsWith('gitlab-ws-') && row.accountLogin === args.username,
  );
  return legacy.find((row) => row.workspaceId === args.workspaceId) ?? legacy[0] ?? null;
}

/** One of the GitLab connections the acting workspace's organisation owns, by row id. The id
 *  comes from the request, so a connection of another organisation reads as absent. */
async function findOwnedConnection(
  ctx: { workspaceId: string },
  id: string,
  tx: Prisma.TransactionClient,
): Promise<GithubInstallation | null> {
  const organizationId = await resolveOrganizationId(ctx.workspaceId, tx);
  const owned = await githubInstallationRepository.listGitlabByOrganization(organizationId, tx);
  return owned.find((row) => row.id === id) ?? null;
}

/** The organisation's connected GitLab projects, whichever connection they came through. */
async function listOwnedProjects(
  ctx: { workspaceId: string },
  tx: Prisma.TransactionClient,
): Promise<GithubRepo[]> {
  const organizationId = await resolveOrganizationId(ctx.workspaceId, tx);
  const repos = await githubRepoRepository.listByOrganization(organizationId, tx);
  return repos.filter((repo) => repo.provider === 'gitlab');
}

/** The `owner/name` of every repository the organisation still has connected. A code graph is
 *  keyed by that name whichever connection, or host, the repository came through. */
async function listConnectedRefs(workspaceId: string): Promise<Set<string>> {
  return withSystemContext(async (tx) => {
    const organizationId = await resolveOrganizationId(workspaceId, tx);
    const repos = await githubRepoRepository.listByOrganization(organizationId, tx);
    return new Set(repos.map((repo) => `${repo.owner}/${repo.name}`));
  });
}

/** Every workspace of the acting workspace's organisation: a code graph is stored per project,
 *  and any of the organisation's projects may use a connected repository. */
async function listOrganizationWorkspaceIds(workspaceId: string): Promise<string[]> {
  return withSystemContext(async (tx) => {
    const organizationId = await resolveOrganizationId(workspaceId, tx);
    const workspaces = await workspaceRepository.listByOrganization(organizationId, tx);
    return workspaces.map((workspace) => workspace.id);
  });
}

/**
 * WHO MAY MANAGE THE ORGANISATION'S GITLAB CONNECTIONS — an Owner or Admin of the
 * organisation that owns it, the same `manageOrgSettings` capability the GitHub
 * arm's disconnect asserts (`organizationRepoService.disconnectFromOrganisation`)
 * and the Git page renders its controls from (MOTIR-6320).
 *
 * ⚠️ THE CONNECTION'S WRITES CHECKED NOTHING BUT RLS BEFORE THIS, and RLS answers
 * a different question: whether the actor is IN the workspace, not what they may
 * do there. So any member could delete the organisation's GitLab credential, register
 * a webhook and start indexing, or schedule a project's code graph for removal —
 * while the page said these were owner/admin controls.
 *
 * Takes the caller's `tx`, for the reason `assertOrgAdmin` gives: the role read
 * runs in the transaction whose write it gates. A non-member of the org raises
 * `OrganizationNotFoundError`, a plain member `OrgForbiddenError`.
 */
async function assertMayManageGitlab(
  ctx: { userId: string; workspaceId: string },
  tx: Prisma.TransactionClient,
): Promise<void> {
  await assertOrgAdmin(ctx.userId, await resolveOrganizationId(ctx.workspaceId, tx), tx);
}

/**
 * Remove Motir's webhook from each project, BEST-EFFORT (MOTIR-5349). A disconnect
 * is the user saying "stop"; a revoked authorization, a project deleted in GitLab
 * or a role the user no longer holds must not keep the project connected in Motir.
 * A hook left behind only posts deliveries the webhook route answers for a project
 * it no longer knows, so a failure is logged, never thrown.
 */
async function removeProjectWebhooksBestEffort(
  installationId: string,
  projectIds: string[],
): Promise<void> {
  if (projectIds.length === 0) return;
  let token: string;
  try {
    ({ token } = await gitlabConnectionService.getAccessToken(installationId));
  } catch (err) {
    console.error('[gitlab] webhook removal skipped: no usable token', err);
    return;
  }
  await removeProjectWebhooks(token, installationId, projectIds);
}

/** Take Motir's webhook off each project, except one that ANOTHER connection still holds: a
 *  project carries a single Motir webhook, shared by every connection to it (MOTIR-13764).
 *  Best-effort, one project at a time. */
async function removeProjectWebhooks(
  token: string,
  installationId: string,
  projectIds: string[],
): Promise<void> {
  const stillNeeded = new Set(
    await withSystemContext((tx) =>
      githubRepoRepository.listGitlabProjectIdsConnectedElsewhere(projectIds, installationId, tx),
    ),
  );
  for (const projectId of projectIds) {
    if (stillNeeded.has(projectId)) continue;
    try {
      await removeProjectWebhook(token, projectId);
    } catch (err) {
      console.error(`[gitlab] webhook removal failed for project ${projectId}`, err);
    }
  }
}

/** Queue the disconnected repositories' code graphs for removal in every workspace of the
 *  organisation. Call it after the delete: a repository another connection of the organisation
 *  still holds is connected, so its graph stays. */
async function enqueueOffboarding(
  workspaceId: string,
  repos: GithubRepo[],
  reason: CodeGraphOffboardReason,
): Promise<void> {
  if (repos.length === 0) return;
  const connected = await listConnectedRefs(workspaceId);
  const refs = repos
    .map((repo) => `${repo.owner}/${repo.name}`)
    .filter((ref) => !connected.has(ref));
  if (refs.length === 0) return;
  for (const id of await listOrganizationWorkspaceIds(workspaceId)) {
    await codeGraphOffboardingService.enqueueForRepos(id, refs, reason);
  }
}

/**
 * How long the token-mint TRANSACTION may run, in ms — derived from the refresh
 * call's deadline, never left at Prisma's 5-second default. The lock is held
 * ACROSS the refresh (below), and GitLab rotates the refresh token: a transaction
 * that expires mid-refresh rolls back the write storing the rotated set and
 * leaves a refresh token GitLab has already invalidated (MOTIR-5988, met first on
 * the Sentry path). Two calls' worth, because a caller blocked on the lock waits
 * out the holder's whole refresh before it runs; the margin covers the queries.
 */
export const GITLAB_REFRESH_TRANSACTION_TIMEOUT_MS = 2 * GITLAB_REFRESH_TIMEOUT_MS + 10_000;

export const gitlabConnectionService = {
  /**
   * Build the GitLab authorize URL for the connect grant. `state` is the caller-
   * minted signed CSRF state the callback re-checks. Throws
   * GitlabOAuthNotConfiguredError when the app isn't wired.
   */
  buildAuthorizeUrl(state: string): string {
    return buildAuthorizeUrl(state);
  },

  /**
   * Refuse, before the member is sent to GitLab, anyone who may not establish a
   * GitLab connection (MOTIR-6765) — the start route's early answer.
   * It is a courtesy, not the gate: `completeOAuthCallback` asserts the same
   * predicate itself, because the callback is reachable without passing through
   * here. Throws what `assertMayManageGitlab` throws.
   */
  async assertMayConnect(ctx: { userId: string; workspaceId: string }): Promise<void> {
    await withWorkspaceContext(ctx, (tx) => assertMayManageGitlab(ctx, tx));
  },

  /**
   * Complete the connect grant: exchange `code` for the access + refresh token
   * set, read the GitLab user, encrypt both tokens, and upsert the
   * organisation's connection to that GitLab account (MOTIR-13764): an account already
   * connected is refreshed in place, from whichever workspace it was connected, and a
   * different one is added beside it. Returns the token-free DTO. Throws GitlabOAuthNotConfiguredError
   * (unwired) or GitlabOAuthExchangeError (exchange / user read failed), and —
   * before any GitLab call — OrgForbiddenError / OrganizationNotFoundError for an
   * actor who may not manage the connection (MOTIR-6765).
   */
  async completeOAuthCallback(args: {
    code: string;
    workspaceId: string;
    userId: string;
  }): Promise<GithubInstallationDTO> {
    // Refused before the code is spent (MOTIR-6396): no new connection in an org
    // scheduled for deletion.
    //
    // ⚠️ AND NONE FROM ANYONE BUT AN ORG OWNER OR ADMIN (MOTIR-6765). The grant becomes the
    // ORGANISATION's credential, or replaces the one it has for this account. Asserted
    // here rather than only in the start route, because the callback is reachable
    // by URL without passing through it.
    await withWorkspaceContext(
      { userId: args.userId, workspaceId: args.workspaceId },
      async (tx) => {
        await assertMayManageGitlab(args, tx);
        await assertWorkspaceOrgNotClosing(args.workspaceId, tx);
      },
    );
    const tokens = await exchangeCodeForToken(args.code);
    const gitlabUser = await fetchGitlabUser(tokens.accessToken);

    const row = await withWorkspaceContext(
      { userId: args.userId, workspaceId: args.workspaceId },
      async (tx) => {
        await assertMayManageGitlab(args, tx);
        const organizationId = await resolveOrganizationId(args.workspaceId, tx);
        const existing = await findAccountConnection(
          { ...gitlabUser, organizationId, workspaceId: args.workspaceId },
          tx,
        );
        // A connection found may have been made from another workspace, which this one's
        // binding cannot write.
        return withSystemReach(tx, () =>
          githubInstallationRepository.upsertGitlabConnection(
            {
              installationId:
                existing?.installationId ?? connectionId(organizationId, gitlabUser.id),
              workspaceId: existing?.workspaceId ?? args.workspaceId,
              organizationId,
              accountLogin: gitlabUser.username,
              accountType: 'User',
              accessTokenEncrypted: encryptToken(tokens.accessToken),
              refreshTokenEncrypted: encryptToken(tokens.refreshToken),
              tokenExpiresAt: tokens.expiresAt,
            },
            tx,
          ),
        );
      },
    );

    return toGithubInstallationDTO(row, []);
  },

  /**
   * Return a valid access token for a GitLab connection, refreshing (and
   * persisting the ROTATED token set) when the stored one is at/near expiry. The
   * GitProvider seam's `mintInstallationToken` for GitLab. System context (a
   * token mint is a trusted, cross-workspace operation, like the GitHub webhook
   * writer). The FOR UPDATE lock is held ACROSS the refresh HTTP call on purpose:
   * GitLab invalidates the old refresh token on rotation, so a concurrent caller
   * must block until we persist the new set, then re-read the fresh token — never
   * spend the same refresh token twice. A degraded GitLab surfaces as a clean
   * transaction abort, never a corrupted/half-rotated token.
   */
  async getAccessToken(installationId: string): Promise<InstallationToken> {
    return withSystemContext(
      async (tx) => {
        await githubInstallationRepository.lockByInstallationId(installationId, tx);
        const conn = await githubInstallationRepository.findByInstallationId(installationId, tx);
        if (
          !conn ||
          conn.provider !== 'gitlab' ||
          !conn.accessTokenEncrypted ||
          !conn.refreshTokenEncrypted
        ) {
          throw new GitlabConnectionNotFoundError();
        }

        // Still-valid stored token → return it (the common path; no refresh).
        if (conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() - EXPIRY_SKEW_MS > Date.now()) {
          return { token: decryptToken(conn.accessTokenEncrypted), expiresAt: conn.tokenExpiresAt };
        }

        // Expired/near-expiry → refresh under the lock and persist the rotated set.
        const refreshed = await refreshAccessToken(decryptToken(conn.refreshTokenEncrypted));
        const updated = await githubInstallationRepository.updateTokens(
          conn.id,
          {
            accessTokenEncrypted: encryptToken(refreshed.accessToken),
            refreshTokenEncrypted: encryptToken(refreshed.refreshToken),
            tokenExpiresAt: refreshed.expiresAt,
          },
          tx,
        );
        return {
          token: refreshed.accessToken,
          expiresAt: updated.tokenExpiresAt ?? refreshed.expiresAt,
        };
      },
      { timeout: GITLAB_REFRESH_TRANSACTION_TIMEOUT_MS },
    );
  },

  /**
   * Make current the tokens of the GitLab connections that will go with an organisation's LAST
   * workspace (MOTIR-13764), so {@link removeReleasedWebhooks} has a usable one after the rows
   * are gone. Any other workspace's delete keeps the connections, so it refreshes nothing.
   * Best-effort: an authorization GitLab has revoked must not hold a workspace.
   */
  async refreshTokensBeforeWorkspaceDelete(workspaceId: string): Promise<void> {
    const connections = await withSystemContext(async (tx) => {
      const organizationId = await workspaceRepository.findOrganizationId(workspaceId, tx);
      if (organizationId === null) return [];
      const workspaces = await workspaceRepository.listByOrganization(organizationId, tx);
      if (workspaces.length > 1) return [];
      return githubInstallationRepository.listGitlabByOrganization(organizationId, tx);
    });
    for (const { installationId } of connections) {
      try {
        await gitlabConnectionService.getAccessToken(installationId);
      } catch (err) {
        console.error('[gitlab] token refresh before a workspace delete failed', err);
      }
    }
  },

  /**
   * Take Motir's webhook off the GitLab projects an organisation's last workspace took with it
   * (MOTIR-13764). Call it after the delete has committed. Never throws.
   */
  async removeReleasedWebhooks(released: ReleasedGitlabProjects[]): Promise<void> {
    for (const { installationId, accessTokenEncrypted, projectIds } of released) {
      if (accessTokenEncrypted === null) continue;
      try {
        await removeProjectWebhooks(decryptToken(accessTokenEncrypted), installationId, projectIds);
      } catch (err) {
        console.error('[gitlab] webhook removal after a workspace delete failed', err);
      }
    }
  },

  /**
   * The organisation's GitLab connections (token-free DTOs) WITH their connected projects, oldest
   * first — the read the settings surface renders, the same from every workspace (MOTIR-13764).
   * One transaction, so the page shows a consistent snapshot; the organisation read policies
   * answer for rows another workspace holds.
   */
  async listConnections(ctx: {
    userId: string;
    workspaceId: string;
  }): Promise<GithubInstallationDTO[]> {
    return withWorkspaceContext(
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      async (tx) => {
        const organizationId = await resolveOrganizationId(ctx.workspaceId, tx);
        const rows = await githubInstallationRepository.listGitlabByOrganization(
          organizationId,
          tx,
        );
        const connections: GithubInstallationDTO[] = [];
        for (const row of rows) {
          const repos = await githubRepoRepository.listByInstallation(row.id, tx);
          connections.push(toGithubInstallationDTO(row, repos));
        }
        return connections;
      },
    );
  },

  /**
   * List the authenticated user's GitLab projects for the in-app picker (Panel 2b,
   * MOTIR-1478) — the honest inverse of GitHub's out-of-app install screen. Reads
   * the connection + the project ids the organisation already has connected, then
   * live-enumerates the user's projects through the GitProvider seam (the stored
   * token, refreshed as needed) and marks which are already connected. Throws
   * GitlabConnectionNotFoundError when the organisation has no such connection; a
   * live-enumeration failure (a revoked authorization) propagates as the seam's
   * error for the caller to surface as "reconnect".
   */
  async listSelectableProjects(
    ctx: { userId: string; workspaceId: string },
    connectionRowId: string,
  ): Promise<GitlabSelectableProjectDTO[]> {
    const conn = await withWorkspaceContext(
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      async (tx) => {
        // The list only feeds Connect, so it is gated like Connect (MOTIR-6320).
        await assertMayManageGitlab(ctx, tx);
        const row = await findOwnedConnection(ctx, connectionRowId, tx);
        if (!row) throw new GitlabConnectionNotFoundError();
        const repos = await listOwnedProjects(ctx, tx);
        return {
          installationId: row.installationId,
          connectedIds: new Set(repos.map((r) => r.repoId)),
        };
      },
    );

    const projects = await getGitProvider('gitlab').fetchInstallationRepos(conn.installationId);
    return projects.map((p) => ({
      repoId: p.providerRepoId,
      owner: p.owner,
      name: p.name,
      defaultBranch: p.defaultBranch,
      connected: conn.connectedIds.has(p.providerRepoId),
    }));
  },

  /**
   * Connect a GitLab project to the organisation (MOTIR-1478) — persist the selection
   * as a `github_repo` row under the GitLab connection. The project's owner / name
   * / default branch are resolved from GitLab's AUTHORITATIVE membership list (not
   * the client's payload), so a stale picker row or an id the user has no access
   * to is rejected (GitlabProjectNotFoundError) rather than stored as an
   * unreachable row. Idempotent (upsert). Throws GitlabConnectionNotFoundError
   * when the organisation has no such connection. A project another of the organisation's
   * connections already holds is connected, so this does nothing.
   *
   * PROJECT WEBHOOK (MOTIR-5349): the hook that makes the project's merge-request,
   * pipeline, push and deployment events reach `/api/gitlab/webhook` is registered
   * HERE, through `ensureProjectWebhook` (MOTIR-1475 built only the receiving
   * route). It runs BEFORE the row is written and its failure FAILS the connect
   * (GitlabWebhookNotConfiguredError / GitlabWebhookRegistrationError): a project
   * persisted without a hook is exactly the silently-dead connection the connect
   * screen promises it is not. It is idempotent on GitLab's side — a re-connect
   * updates the one hook at Motir's URL rather than adding another.
   *
   * CODE-GRAPH FEED — "full on first connect" (MOTIR-1476): a NEWLY-connected
   * project (no `github_repo` row existed yet) kicks a full `system.code-graph-index`
   * job — the GitLab analogue of GitHub's `enqueueNewlyAddedRepos`, driving the SAME
   * provider-agnostic indexer (`codeGraphIndexService` fetches via the stored
   * `provider`). Enqueued POST-COMMIT + best-effort (the enqueue swallows + logs a
   * transport failure), so a GitLab/queue blip can never fail or roll back the
   * selection write (the side-effects-outside-tx rule); the index job is idempotent,
   * so a dropped enqueue self-heals on the next connect / manual replay. A
   * RE-connect of an already-connected project does NOT re-index (only the newly
   * added one), exactly as the GitHub reconcile diffs against the existing set.
   */
  async connectProject(
    ctx: { userId: string; workspaceId: string },
    connectionRowId: string,
    repoId: string,
  ): Promise<void> {
    const conn = await withWorkspaceContext(
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      async (tx) => {
        await assertMayManageGitlab(ctx, tx);
        await assertWorkspaceOrgNotClosing(ctx.workspaceId, tx);
        const found = await findOwnedConnection(ctx, connectionRowId, tx);
        if (!found) throw new GitlabConnectionNotFoundError();
        // A project is connected ONCE to the organisation. One that another of its connections
        // already holds is connected, and a second row would sync it twice.
        const held = await listOwnedProjects(ctx, tx);
        return held.some((repo) => repo.repoId === repoId && repo.installationId !== found.id)
          ? null
          : found;
      },
    );
    if (!conn) return;

    const projects = await getGitProvider('gitlab').fetchInstallationRepos(conn.installationId);
    const match = projects.find((p) => p.providerRepoId === repoId);
    if (!match) throw new GitlabProjectNotFoundError();

    // Register (or refresh) the project webhook FIRST — see the header. No DB
    // transaction is open, so a GitLab refusal leaves nothing half-written.
    const { token } = await gitlabConnectionService.getAccessToken(conn.installationId);
    await ensureProjectWebhook(token, match.providerRepoId);

    // Persist the selection, reporting whether this was a NEWLY-added repo (no row
    // before) so only a first connect — not a re-connect — triggers a full index.
    const { isNewlyConnected, homeWorkspaceId } = await withWorkspaceContext(
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      async (tx) => {
        await assertMayManageGitlab(ctx, tx);
        const organizationId = await resolveOrganizationId(ctx.workspaceId, tx);
        const existing = await githubRepoRepository.findByInstallationAndRepoId(
          conn.id,
          match.providerRepoId,
          tx,
        );
        // The workspace a row names is where the project was connected from, and its deliveries
        // are attributed to it (MOTIR-1931). Connecting it again from another workspace leaves
        // that alone, and the write needs the reach for the same reason.
        const home = existing?.workspaceId ?? ctx.workspaceId;
        await withSystemReach(tx, () =>
          githubRepoRepository.upsert(
            {
              installationId: conn.id,
              workspaceId: home,
              organizationId,
              repoId: match.providerRepoId,
              owner: match.owner,
              name: match.name,
              defaultBranch: match.defaultBranch,
              // The project's own liveness at connect time (MOTIR-1959). An
              // archived GitLab project is read-only exactly as an archived GitHub
              // repo is, so the same column answers for both providers.
              archived: match.archived,
              provider: 'gitlab',
            },
            tx,
          ),
        );
        return { isNewlyConnected: existing === null, homeWorkspaceId: home };
      },
    );

    // POST-COMMIT, best-effort full code-graph index for a first-time connect
    // (MOTIR-1476). `conn.installationId` is the synthetic GitLab connection id the
    // index job resolves back to this connection (provider `gitlab`) to mint the
    // token + fetch the repo through the provider seam.
    if (isNewlyConnected) {
      await enqueueCodeGraphIndex({
        installationId: conn.installationId,
        workspaceId: homeWorkspaceId,
        repoOwner: match.owner,
        repoName: match.name,
        defaultBranch: match.defaultBranch,
      });
    }

    // CANCEL any pending offboarding for this repo (MOTIR-2166 ·
    // `docs/decisions/code-graph-index-fleet.md` §14.3). This is what makes the
    // 30-day window a GRACE PERIOD rather than a delay: without it, a user who
    // disconnects a repo by mistake and re-connects an hour later still loses
    // their index 30 days later, for no reason anyone could explain.
    //
    // ⚠️ OUTSIDE the `isNewlyConnected` branch, deliberately. A re-connect of a
    // repo whose row was never removed does not re-index — but it is exactly the
    // case where a pending removal must be called off, and gating the cancel on
    // "newly connected" would leave that user's graph queued for deletion by an
    // action that plainly reversed the deletion's cause.
    for (const workspaceId of await listOrganizationWorkspaceIds(ctx.workspaceId)) {
      await codeGraphOffboardingService.cancelForRepos(workspaceId, [
        `${match.owner}/${match.name}`,
      ]);
    }
  },

  /**
   * Disconnect a GitLab project from the ORGANISATION (MOTIR-1478 · MOTIR-13764), whichever
   * workspace it was connected from. Idempotent. Its `github_pull_request` rows cascade.
   * Two workspaces may each have connected the project before connections were the
   * organisation's; every such row goes, or the project would still sync.
   */
  async disconnectProject(
    ctx: { userId: string; workspaceId: string },
    repoId: string,
  ): Promise<void> {
    // The rows are read BEFORE the delete: `owner/name` is the `repoRef` the offboarding queue
    // is keyed by (MOTIR-2166 · `docs/decisions/code-graph-index-fleet.md` §14.3).
    const disconnected = await withWorkspaceContext(
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      async (tx) => {
        await assertMayManageGitlab(ctx, tx);
        await assertWorkspaceOrgNotClosing(ctx.workspaceId, tx);
        const repos = (await listOwnedProjects(ctx, tx)).filter((repo) => repo.repoId === repoId);
        const organizationId = await resolveOrganizationId(ctx.workspaceId, tx);
        const owned = await githubInstallationRepository.listGitlabByOrganization(
          organizationId,
          tx,
        );
        await withSystemReach(tx, async () => {
          for (const repo of repos) await githubRepoRepository.deleteById(repo.id, tx);
        });
        const holders = new Set(repos.map((repo) => repo.installationId));
        return { repos, connections: owned.filter((row) => holders.has(row.id)) };
      },
    );

    // POST-COMMIT, BEST-EFFORT — take Motir's webhook off the project (MOTIR-5349).
    // The connection (and so its token) survives a single-project disconnect.
    for (const { installationId } of disconnected.connections) {
      await gitlabConnectionService.removeWebhooks(installationId, [repoId]);
    }

    // POST-COMMIT, BEST-EFFORT — enqueue the project's derived code graphs for removal after
    // the retention window (§14.3, the per-repo arm). Windowed, and cancelled if the user
    // re-connects, so a misclick does not cost them a re-index.
    await enqueueOffboarding(ctx.workspaceId, disconnected.repos, 'repo_disconnected');
  },

  /** Take Motir's webhook off projects a connection no longer syncs. Never throws; a project
   *  another connection still holds keeps its webhook. */
  async removeWebhooks(installationId: string, projectIds: string[]): Promise<void> {
    await removeProjectWebhooksBestEffort(installationId, projectIds);
  },

  /**
   * Disconnect one of the organisation's GitLab connections, with every project behind it
   * (idempotent). The project and merge request rows go through the FK `onDelete: Cascade`.
   */
  async disconnect(
    ctx: { userId: string; workspaceId: string },
    connectionRowId: string,
  ): Promise<void> {
    // Take Motir's webhook off every connected project FIRST, best-effort
    // (MOTIR-5349): the delete below removes the connection's stored token, and
    // with it the only credential that can reach the hooks API.
    const before = await withWorkspaceContext(
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      async (tx) => {
        await assertMayManageGitlab(ctx, tx);
        await assertWorkspaceOrgNotClosing(ctx.workspaceId, tx);
        const conn = await findOwnedConnection(ctx, connectionRowId, tx);
        if (!conn) return null;
        const repos = await githubRepoRepository.listByInstallation(conn.id, tx);
        return { installationId: conn.installationId, projectIds: repos.map((r) => r.repoId) };
      },
    );
    if (!before) return;
    await gitlabConnectionService.removeWebhooks(before.installationId, before.projectIds);

    // Enumerate the connection's repos BEFORE the cascade removes them — the same
    // ordering trap as the workspace-delete arm (MOTIR-2166 · §14.3).
    const disconnected = await withWorkspaceContext(
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      async (tx) => {
        // Again, in the transaction that DELETES: the check above gated the
        // webhook removal, and a role change can land between the two.
        await assertMayManageGitlab(ctx, tx);
        const conn = await findOwnedConnection(ctx, connectionRowId, tx);
        if (!conn) return [];
        const repos = await githubRepoRepository.listByInstallation(conn.id, tx);
        await withSystemReach(tx, () =>
          githubInstallationRepository.deleteByInstallationId(conn.installationId, tx),
        );
        return repos;
      },
    );

    // POST-COMMIT, BEST-EFFORT — every repo on the connection, windowed (§14.3).
    await enqueueOffboarding(ctx.workspaceId, disconnected, 'connection_disconnected');
  },
};
