import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import {
  GITLAB_REFRESH_TRANSACTION_TIMEOUT_MS,
  gitlabConnectionService,
} from '@/lib/services/gitlabConnectionService';
import { GITLAB_REFRESH_TIMEOUT_MS } from '@/lib/gitlab/gitlabOAuth';
import { githubInstallationRepository } from '@/lib/repositories/githubInstallationRepository';
import { getGitProvider } from '@/lib/git';
import { encryptToken, decryptToken } from '@/lib/gitlab/tokenCrypto';
import { withSystemContext } from '@/lib/workspaces/context';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// Story 7.23 · MOTIR-1474 — the GitLab connect + token-store service, against a
// real Postgres (the motir-core convention). GitLab connections are the shared
// GithubInstallation entity under provider='gitlab'; the OAuth token set is stored
// encrypted and refreshed on expiry. Only `fetch` is stubbed (the GitLab host);
// every DB path is real.

const PASSWORD = 'hunter2hunter2';
const KEY = 'a'.repeat(64); // 64 hex chars → a valid 32-byte AES key
const gitlab = getGitProvider('gitlab');

async function makeWorkspace(email: string) {
  const user = await usersService.createUser({ email, password: PASSWORD, name: 'Owner' });
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Acme',
    ownerUserId: user.id,
  });
  return { user, workspace };
}

/** Seed a GitLab connection row directly (system context), with the given token
 *  set, so the token-store / provider paths have a real row to act on. */
async function seedConnection(args: {
  workspaceId: string;
  organizationId: string;
  installationId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
}) {
  return withSystemContext((tx) =>
    githubInstallationRepository.upsertGitlabConnection(
      {
        installationId: args.installationId,
        workspaceId: args.workspaceId,
        organizationId: args.organizationId,
        accountLogin: 'octocat',
        accountType: 'User',
        accessTokenEncrypted: encryptToken(args.accessToken),
        refreshTokenEncrypted: encryptToken(args.refreshToken),
        tokenExpiresAt: args.expiresAt,
      },
      tx,
    ),
  );
}

async function readRow(installationId: string) {
  return withSystemContext((tx) =>
    githubInstallationRepository.findByInstallationId(installationId, tx),
  );
}

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubEnv('GITLAB_APP_CLIENT_ID', 'client-id');
  vi.stubEnv('GITLAB_APP_CLIENT_SECRET', 'client-secret');
  vi.stubEnv('GITLAB_TOKEN_ENCRYPTION_KEY', KEY);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('gitlabConnectionService.completeOAuthCallback', () => {
  it('exchanges the code, stores the encrypted access+refresh token set, and reads back token-free', async () => {
    const { user, workspace } = await makeWorkspace('a@example.com');
    const createdAt = Math.floor(Date.now() / 1000);
    const fetchMock = vi.fn(async (url: string): Promise<Response> => {
      const u = String(url);
      if (u.includes('/oauth/token')) {
        return Response.json({
          access_token: 'gl-access-1',
          refresh_token: 'gl-refresh-1',
          expires_in: 7200,
          created_at: createdAt,
        });
      }
      if (u.includes('/api/v4/user')) {
        return Response.json({ id: 555, username: 'octocat' });
      }
      throw new Error(`unexpected fetch to ${u}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const dto = await gitlabConnectionService.completeOAuthCallback({
      code: 'the-code',
      workspaceId: workspace.id,
      userId: user.id,
    });

    expect(dto).toMatchObject({ provider: 'gitlab', accountLogin: 'octocat', accountType: 'User' });
    // The DTO NEVER carries a token in any form.
    expect(dto).not.toHaveProperty('token');
    expect(dto).not.toHaveProperty('accessToken');
    expect(dto).not.toHaveProperty('accessTokenEncrypted');

    // The stored row holds the ENCRYPTED tokens (not plaintext) that decrypt back.
    const row = await readRow(`gitlab-org-${workspace.organizationId}-555`);
    expect(row).not.toBeNull();
    expect(row!.accessTokenEncrypted).toBeTruthy();
    expect(row!.accessTokenEncrypted).not.toContain('gl-access-1');
    expect(decryptToken(row!.accessTokenEncrypted!)).toBe('gl-access-1');
    expect(decryptToken(row!.refreshTokenEncrypted!)).toBe('gl-refresh-1');
    expect(row!.tokenExpiresAt!.getTime()).toBe((createdAt + 7200) * 1000);
  });

  it('re-connecting the same GitLab account refreshes the SAME row (no duplicate connection)', async () => {
    const { user, workspace } = await makeWorkspace('b@example.com');
    const fetchMock = vi.fn(async (url: string): Promise<Response> => {
      if (String(url).includes('/oauth/token')) {
        return Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 7200 });
      }
      return Response.json({ id: 1, username: 'octocat' });
    });
    vi.stubGlobal('fetch', fetchMock);

    await gitlabConnectionService.completeOAuthCallback({
      code: 'c1',
      workspaceId: workspace.id,
      userId: user.id,
    });
    await gitlabConnectionService.completeOAuthCallback({
      code: 'c2',
      workspaceId: workspace.id,
      userId: user.id,
    });

    // A direct-DB ASSERTION runs as the OWNER (MOTIR-2887): a count that must see
    // every matching row should not be taken through a policy-filtered client.
    const count = await adminDb.githubInstallation.count({
      where: { workspaceId: workspace.id, provider: 'gitlab' },
    });
    expect(count).toBe(1);
  });
});

describe('gitlabConnectionService.getAccessToken', () => {
  it('returns the stored token WITHOUT a refresh while it is still valid', async () => {
    const { workspace } = await makeWorkspace('c@example.com');
    const installationId = `gitlab-ws-${workspace.id}`;
    await seedConnection({
      workspaceId: workspace.id,
      organizationId: workspace.organizationId,
      installationId,
      accessToken: 'still-good',
      refreshToken: 'refresh-x',
      expiresAt: new Date(Date.now() + 3_600_000), // 1h ahead
    });
    // If getAccessToken hit the network on the valid path, this throws.
    const fetchMock = vi.fn(async () => {
      throw new Error('no network expected on the valid-token path');
    });
    vi.stubGlobal('fetch', fetchMock);

    const token = await gitlabConnectionService.getAccessToken(installationId);
    expect(token.token).toBe('still-good');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refreshes an expired token, returns the new one, and persists the ROTATED set', async () => {
    const { workspace } = await makeWorkspace('d@example.com');
    const installationId = `gitlab-ws-${workspace.id}`;
    await seedConnection({
      workspaceId: workspace.id,
      organizationId: workspace.organizationId,
      installationId,
      accessToken: 'stale-access',
      refreshToken: 'old-refresh',
      expiresAt: new Date(Date.now() - 1000), // already expired
    });
    const createdAt = Math.floor(Date.now() / 1000);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      const u = String(url);
      if (u.includes('/oauth/token')) {
        // The refresh must present the OLD refresh token.
        expect(String((init as RequestInit).body)).toContain('old-refresh');
        return Response.json({
          access_token: 'fresh-access',
          refresh_token: 'rotated-refresh',
          expires_in: 7200,
          created_at: createdAt,
        });
      }
      throw new Error(`unexpected fetch to ${u}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const token = await gitlabConnectionService.getAccessToken(installationId);
    expect(token.token).toBe('fresh-access');

    const row = await readRow(installationId);
    expect(decryptToken(row!.accessTokenEncrypted!)).toBe('fresh-access');
    // The refresh token was ROTATED and persisted (GitLab single-use refresh).
    expect(decryptToken(row!.refreshTokenEncrypted!)).toBe('rotated-refresh');
    expect(row!.tokenExpiresAt!.getTime()).toBe((createdAt + 7200) * 1000);
  });

  // MOTIR-5988 — the lock is held across the refresh, and GitLab rotates the
  // refresh token. A refresh slower than Prisma's default 5 s transaction timeout
  // used to roll back the write storing the rotated set, leaving a refresh token
  // GitLab had already invalidated. Slowed past 5 s, asserted on the re-read row.
  it('persists the ROTATED set even when the refresh takes more than five seconds', async () => {
    const { workspace } = await makeWorkspace('slow@example.com');
    const installationId = `gitlab-ws-${workspace.id}`;
    await seedConnection({
      workspaceId: workspace.id,
      organizationId: workspace.organizationId,
      installationId,
      accessToken: 'stale-access',
      refreshToken: 'old-refresh',
      expiresAt: new Date(Date.now() - 1000),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string): Promise<Response> => {
        if (!String(url).includes('/oauth/token')) throw new Error(`unexpected fetch to ${url}`);
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        return Response.json({
          access_token: 'slow-access',
          refresh_token: 'slow-rotated-refresh',
          expires_in: 7200,
          created_at: Math.floor(Date.now() / 1000),
        });
      }),
    );

    const token = await gitlabConnectionService.getAccessToken(installationId);

    expect(token.token).toBe('slow-access');
    const row = await readRow(installationId);
    expect(decryptToken(row!.accessTokenEncrypted!)).toBe('slow-access');
    expect(decryptToken(row!.refreshTokenEncrypted!)).toBe('slow-rotated-refresh');
  }, 30_000);

  it('gives the token-mint transaction a budget that outlives the refresh AND a lock wait', () => {
    expect(GITLAB_REFRESH_TRANSACTION_TIMEOUT_MS).toBeGreaterThan(2 * GITLAB_REFRESH_TIMEOUT_MS);
  });

  it('throws when the connection does not exist', async () => {
    await expect(gitlabConnectionService.getAccessToken('gitlab-ws-missing')).rejects.toThrow(
      /connection not found/i,
    );
  });

  it('throws GitlabTokenRefreshError when the refresh endpoint returns 401 (token revoked)', async () => {
    const { workspace } = await makeWorkspace('revoked@example.com');
    const installationId = `gitlab-ws-${workspace.id}`;
    await seedConnection({
      workspaceId: workspace.id,
      organizationId: workspace.organizationId,
      installationId,
      accessToken: 'revoked-access',
      refreshToken: 'revoked-refresh',
      expiresAt: new Date(Date.now() - 1000),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response('{"error":"invalid_grant"}', { status: 401 });
      }),
    );

    await expect(gitlabConnectionService.getAccessToken(installationId)).rejects.toThrow(
      /token refresh failed/i,
    );
  });

  it('throws GitlabTokenRefreshError when the refresh request throws (network error)', async () => {
    const { workspace } = await makeWorkspace('network@example.com');
    const installationId = `gitlab-ws-${workspace.id}`;
    await seedConnection({
      workspaceId: workspace.id,
      organizationId: workspace.organizationId,
      installationId,
      accessToken: 'old-access',
      refreshToken: 'net-refresh',
      expiresAt: new Date(Date.now() - 1000),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );

    await expect(gitlabConnectionService.getAccessToken(installationId)).rejects.toThrow(
      /token refresh failed/i,
    );
  });

  it('throws on corrupted encrypted access token (decrypt failure)', async () => {
    const { workspace } = await makeWorkspace('corrupt@example.com');
    const installationId = `gitlab-ws-${workspace.id}`;
    // Seed a row whose accessTokenEncrypted is NOT a valid ciphertext writ by
    // encryptToken — raw garbage that decryptToken will reject.
    await withSystemContext((tx) =>
      githubInstallationRepository.upsertGitlabConnection(
        {
          installationId,
          workspaceId: workspace.id,
          organizationId: workspace.organizationId,
          accountLogin: 'octocat',
          accountType: 'User',
          accessTokenEncrypted: 'not-a-valid-token',
          refreshTokenEncrypted: encryptToken('still-good-refresh'),
          tokenExpiresAt: new Date(Date.now() - 1000), // expired → forces decrypt
        },
        tx,
      ),
    );

    await expect(gitlabConnectionService.getAccessToken(installationId)).rejects.toThrow();
  });
});

describe('gitlab provider fetch methods (through the seam, real connection)', () => {
  it('fetchInstallationRepos normalizes GitLab projects with the stored token', async () => {
    const { workspace } = await makeWorkspace('e@example.com');
    const installationId = `gitlab-ws-${workspace.id}`;
    await seedConnection({
      workspaceId: workspace.id,
      organizationId: workspace.organizationId,
      installationId,
      accessToken: 'good-token',
      refreshToken: 'r',
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      expect((init as RequestInit | undefined)?.headers).toMatchObject({
        authorization: 'Bearer good-token',
      });
      expect(String(url)).toContain('/api/v4/projects');
      return Response.json([
        {
          id: 12,
          path: 'motir-core',
          path_with_namespace: 'moooon/motir-core',
          default_branch: 'main',
        },
        { id: 34, path: 'app', path_with_namespace: 'moooon/group/app', default_branch: 'trunk' },
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const repos = await gitlab.fetchInstallationRepos(installationId);
    expect(repos).toEqual([
      {
        providerRepoId: '12',
        owner: 'moooon',
        name: 'motir-core',
        defaultBranch: 'main',
        archived: false,
      },
      {
        providerRepoId: '34',
        owner: 'moooon/group',
        name: 'app',
        defaultBranch: 'trunk',
        archived: false,
      },
    ]);
  });

  // ⚠️ `gitlab.fetchRepoTarball` HAD A TEST HERE UNTIL MOTIR-2124. It proved the
  // provider could pull a project's archive bytes with the connection's token —
  // which was true, had no production caller, and was precisely the reason the
  // real gap went unnoticed: implementing the byte method satisfied the required
  // interface, so `gitlabProvider` READ as complete while the capability the
  // shipped fleet path needs (`resolveRepoTarballUrl`) was missing. GitLab cannot
  // back that capability at all — its archive endpoint answers 200 with the bytes
  // and never redirects to a self-authorizing URL — so the method is gone and the
  // limitation is declared instead. The replacement coverage is the refusal:
  // `tests/github/codeGraphIndexService.test.ts` (a GitLab installation resolves
  // to `provider_cannot_index` and dispatches nothing) and
  // `tests/git/repoTarballUrl.test.ts` (the capability predicate).
});

describe('gitlabConnectionService.listConnections + disconnect', () => {
  it('returns none when the organisation has never connected GitLab', async () => {
    const { user, workspace } = await makeWorkspace('h@example.com');
    expect(
      await gitlabConnectionService.listConnections({
        userId: user.id,
        workspaceId: workspace.id,
      }),
    ).toEqual([]);
  });

  it('reads the connection, then removes it (idempotent)', async () => {
    const { user, workspace } = await makeWorkspace('g@example.com');
    await seedConnection({
      workspaceId: workspace.id,
      organizationId: workspace.organizationId,
      installationId: `gitlab-ws-${workspace.id}`,
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const ctx = { userId: user.id, workspaceId: workspace.id };

    const [read] = await gitlabConnectionService.listConnections(ctx);
    expect(read).toMatchObject({ provider: 'gitlab', accountLogin: 'octocat' });

    await gitlabConnectionService.disconnect(ctx, read!.id);
    expect(await gitlabConnectionService.listConnections(ctx)).toEqual([]);
    // Idempotent — a second disconnect is a no-op.
    await expect(gitlabConnectionService.disconnect(ctx, read!.id)).resolves.toBeUndefined();
  });
});
