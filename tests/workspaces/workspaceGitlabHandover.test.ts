// Bug MOTIR-13764 — the ORGANISATION owns its GitLab connections. Every workspace sees and
// manages the same ones, and deleting the workspace one was connected FROM disconnects nothing.
//
// Real Postgres through the entries that ship; only the GitLab host is replaced, by a stateful
// fake of its hooks and token endpoints.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { encryptToken } from '@/lib/gitlab/tokenCrypto';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { gitlabConnectionService } from '@/lib/services/gitlabConnectionService';
import { organizationGitOffboardingService } from '@/lib/services/organizationGitOffboardingService';
import { organizationRepoService } from '@/lib/services/organizationRepoService';
import { GitlabConnectionNotFoundError } from '@/lib/gitlab/errors';
import { gitlabWebhookService } from '@/lib/services/gitlabWebhookService';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { linkProjectRepo } from '../helpers/projectRepoLink';

const BASE = 'https://motir.test';
const HOOK_URL = `${BASE}/api/gitlab/webhook`;
const HOUR = 3_600_000;

interface Place {
  workspaceId: string;
  projectId: string;
}
interface Org {
  ownerId: string;
  organizationId: string;
  a: Place;
}

let seq = 0;

beforeEach(async () => {
  await truncateAuthTables();
  await adminDb.githubInstallation.deleteMany({});
  await adminDb.codeGraphOffboarding.deleteMany({});
  vi.stubEnv('GITLAB_APP_CLIENT_ID', 'client-id');
  vi.stubEnv('GITLAB_APP_CLIENT_SECRET', 'client-secret');
  vi.stubEnv('GITLAB_TOKEN_ENCRYPTION_KEY', 'a'.repeat(64));
  vi.stubEnv('GITLAB_WEBHOOK_SECRET', 'webhook-secret');
  vi.stubEnv('MOTIR_BASE_URL', BASE);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function makeWorkspace(ownerId: string, organizationId?: string) {
  const n = (seq += 1);
  const { workspace } = await workspacesService.createWorkspace({
    name: `W${n}`,
    ownerUserId: ownerId,
    ...(organizationId ? { organizationId } : {}),
  });
  const project = await projectsService.createProject({
    workspaceId: workspace.id,
    actorUserId: ownerId,
    name: `P${n}`,
    identifier: `GLP${n}`,
  });
  return { workspace, place: { workspaceId: workspace.id, projectId: project.id } };
}

async function makeOrg(): Promise<Org> {
  const owner = await usersService.createUser({
    email: `gitlab-${(seq += 1)}@example.com`,
    password: 'hunter2hunter2',
    name: 'Owner',
  });
  const { workspace, place } = await makeWorkspace(owner.id);
  return { ownerId: owner.id, organizationId: workspace.organizationId, a: place };
}

const addWorkspace = async (org: Org): Promise<Place> =>
  (await makeWorkspace(org.ownerId, org.organizationId)).place;

/** `account`'s GitLab authorization, made from `workspaceId`; its access token is `account`. */
const connect = (org: Org, workspaceId: string, account: string, expiresIn = HOUR) =>
  adminDb.githubInstallation.create({
    data: {
      provider: 'gitlab',
      installationId: `gitlab-ws-${workspaceId}`,
      workspaceId,
      organizationId: org.organizationId,
      accountLogin: account,
      accountType: 'User',
      accessTokenEncrypted: encryptToken(account),
      refreshTokenEncrypted: encryptToken(`${account}-refresh`),
      tokenExpiresAt: new Date(Date.now() + expiresIn),
    },
  });

const mirror = (connectionId: string, org: Org, workspaceId: string, repoId: string) =>
  adminDb.githubRepo.create({
    data: {
      provider: 'gitlab',
      installationId: connectionId,
      workspaceId,
      organizationId: org.organizationId,
      repoId,
      owner: 'acme',
      name: `project-${repoId}`,
      defaultBranch: 'main',
    },
  });

const linkToProject = (place: Place, repo: { id: string; name: string }) =>
  linkProjectRepo({ ...place, githubRepoId: repo.id, name: repo.name });

const remove = (org: Org, place: Place) =>
  workspacesService.removeWorkspaceAsOrgAdmin({
    workspaceId: place.workspaceId,
    actorUserId: org.ownerId,
    organizationId: org.organizationId,
  });

const repoHome = async (id: string) =>
  (await adminDb.githubRepo.findUnique({ where: { id } }))?.workspaceId ?? null;
const connectionHome = async (id: string) =>
  (await adminDb.githubInstallation.findUnique({ where: { id } }))?.workspaceId ?? null;
const shown = (org: Org, place: Place) =>
  gitlabConnectionService.listConnections({
    userId: org.ownerId,
    workspaceId: place.workspaceId,
  });

/** A GitLab whose named projects each carry Motir's webhook. */
function fakeGitlab(
  projectIds: string[],
  opts: { onHooks?: () => Response | Promise<Response>; refusesRefresh?: boolean } = {},
) {
  const hooks = new Map(projectIds.map((id, i) => [id, [{ id: i + 1, url: HOOK_URL }]]));
  const tokens: string[] = [];
  const revoked: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes('/oauth/revoke')) {
        revoked.push(JSON.parse(String(init?.body)).token);
        return Response.json({});
      }
      if (url.includes('/oauth/token')) {
        if (opts.refusesRefresh) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        return Response.json({
          access_token: 'refreshed',
          refresh_token: 'refreshed-refresh',
          expires_in: 7200,
        });
      }
      if (url.endsWith('/api/v4/user')) return Response.json({ id: 9, username: 'newcomer' });
      if (url.includes('/api/v4/projects?')) {
        return Response.json(
          projectIds.map((id) => ({
            id: Number(id),
            path: `project-${id}`,
            path_with_namespace: `acme/project-${id}`,
            default_branch: 'main',
          })),
        );
      }
      const path = url.match(/\/projects\/([^/]+)\/hooks(?:\/(\d+))?$/);
      if (!path) throw new Error(`unexpected GitLab call ${url}`);
      if (opts.onHooks) return opts.onHooks();
      tokens.push(new Headers(init?.headers).get('authorization')!.replace('Bearer ', ''));
      const list = hooks.get(path[1]!)!;
      if (init?.method === 'DELETE') {
        hooks.set(
          path[1]!,
          list.filter((hook) => hook.id !== Number(path[2])),
        );
        return new Response(null, { status: 204 });
      }
      return Response.json(list);
    }),
  );
  return {
    tokens,
    revoked,
    hooked: () => [...hooks].filter(([, list]) => list.length > 0).map(([id]) => id),
  };
}

describe('deleting the workspace a GitLab account was connected from', () => {
  it('leaves the project, its merge requests and the project link for the workspace using it', async () => {
    const org = await makeOrg();
    const b = await addWorkspace(org);
    const connection = await connect(org, org.a.workspaceId, 'al');
    const repo = await mirror(connection.id, org, org.a.workspaceId, '12');
    const link = await linkToProject(b, repo);
    const merge = await adminDb.githubPullRequest.create({
      data: {
        provider: 'gitlab',
        repoId: repo.id,
        number: 7,
        title: 'Add search',
        state: 'open',
        headRef: 'search',
        baseRef: 'main',
      },
    });
    const gitlab = fakeGitlab(['12']);

    await remove(org, org.a);

    expect(await adminDb.workspace.count({ where: { id: org.a.workspaceId } })).toBe(0);
    expect(await connectionHome(connection.id)).toBe(b.workspaceId);
    expect(await repoHome(repo.id)).toBe(b.workspaceId);
    expect(await adminDb.projectRepo.findUniqueOrThrow({ where: { id: link.id } })).toMatchObject({
      githubRepoId: repo.id,
      state: 'connected',
    });
    // The webhook is still there, and a delivery through it still updates the record.
    expect(gitlab.hooked()).toEqual(['12']);
    await gitlabWebhookService.handleEvent('Merge Request Hook', {
      object_kind: 'merge_request',
      project: { id: 12, path_with_namespace: 'acme/project-12' },
      user: { username: 'al' },
      object_attributes: {
        iid: 7,
        action: 'merge',
        state: 'merged',
        title: 'Add search',
        source_branch: 'search',
        target_branch: 'main',
        url: 'https://gitlab.com/acme/project-12/-/merge_requests/7',
      },
    });
    expect(
      await adminDb.githubPullRequest.findUniqueOrThrow({ where: { id: merge.id } }),
    ).toMatchObject({ merged: true });
    // The stored tokens still serve it.
    expect(await gitlabConnectionService.getAccessToken(connection.installationId)).toMatchObject({
      token: 'al',
    });
  });

  it('keeps the projects nobody else uses, with their webhooks and stored tokens', async () => {
    const org = await makeOrg();
    const b = await addWorkspace(org);
    await addWorkspace(org);
    const connection = await connect(org, org.a.workspaceId, 'al', -HOUR);
    const unused = await mirror(connection.id, org, org.a.workspaceId, '34');
    await linkToProject(org.a, unused);
    const gitlab = fakeGitlab(['34']);

    await remove(org, org.a);

    // The oldest remaining workspace, as for GitHub.
    expect(await connectionHome(connection.id)).toBe(b.workspaceId);
    expect(await repoHome(unused.id)).toBe(b.workspaceId);
    expect(gitlab.hooked()).toEqual(['34']);
    // Nothing leaves GitLab, so the delete never spends the refresh token.
    expect(
      await adminDb.githubInstallation.findUniqueOrThrow({ where: { id: connection.id } }),
    ).toMatchObject({ accessTokenEncrypted: connection.accessTokenEncrypted });
  });

  it('gives each project to the workspace using it, whichever holds the connection', async () => {
    const org = await makeOrg();
    const b = await addWorkspace(org);
    const c = await addWorkspace(org);
    const connection = await connect(org, org.a.workspaceId, 'al');
    const repo = await mirror(connection.id, org, org.a.workspaceId, '12');
    await linkToProject(c, repo);
    fakeGitlab(['12']);

    await remove(org, org.a);
    expect(await connectionHome(connection.id)).toBe(b.workspaceId);
    expect(await repoHome(repo.id)).toBe(c.workspaceId);

    // And again, when the workspace holding the connection is the one that goes.
    await remove(org, b);
    expect(await connectionHome(connection.id)).toBe(c.workspaceId);
    expect(await repoHome(repo.id)).toBe(c.workspaceId);
  });

  it('keeps every account when the receiving workspace had connected its own', async () => {
    const org = await makeOrg();
    const b = await addWorkspace(org);
    const als = await connect(org, org.a.workspaceId, 'al');
    await mirror(als.id, org, org.a.workspaceId, '12');
    const beas = await connect(org, b.workspaceId, 'bea');
    await mirror(beas.id, org, b.workspaceId, '34');
    fakeGitlab(['12', '34']);

    await remove(org, org.a);

    expect(await shown(org, b)).toMatchObject([
      { accountLogin: 'al', repos: [{ repoId: '12' }] },
      { accountLogin: 'bea', repos: [{ repoId: '34' }] },
    ]);
  });

  it('disconnects them with the LAST workspace, using a token made current first', async () => {
    const org = await makeOrg();
    const connection = await connect(org, org.a.workspaceId, 'al', -HOUR);
    await mirror(connection.id, org, org.a.workspaceId, '12');
    const gitlab = fakeGitlab(['12']);

    await remove(org, org.a);

    expect(await connectionHome(connection.id)).toBeNull();
    expect(gitlab.hooked()).toEqual([]);
    expect(new Set(gitlab.tokens)).toEqual(new Set(['refreshed']));
  });

  it('leaves the webhook of a project another organisation also connected', async () => {
    const org = await makeOrg();
    const other = await makeOrg();
    const mine = await connect(org, org.a.workspaceId, 'al');
    await mirror(mine.id, org, org.a.workspaceId, '12');
    const theirs = await connect(other, other.a.workspaceId, 'bea');
    const kept = await mirror(theirs.id, other, other.a.workspaceId, '12');
    const gitlab = fakeGitlab(['12']);

    await remove(org, org.a);

    expect(await connectionHome(mine.id)).toBeNull();
    expect(await repoHome(kept.id)).toBe(other.a.workspaceId);
    expect(gitlab.hooked()).toEqual(['12']);
  });
});

describe('deleting the organisation', () => {
  it('leaves the webhook of a project another organisation also connected, and only that one', async () => {
    const org = await makeOrg();
    const other = await makeOrg();
    const mine = await connect(org, org.a.workspaceId, 'al');
    await mirror(mine.id, org, org.a.workspaceId, '12');
    await mirror(mine.id, org, org.a.workspaceId, '34');
    const theirs = await connect(other, other.a.workspaceId, 'bea');
    const kept = await mirror(theirs.id, other, other.a.workspaceId, '12');
    const gitlab = fakeGitlab(['12', '34']);

    await organizationGitOffboardingService.offboardGit(org.organizationId);

    expect(await connectionHome(mine.id)).toBeNull();
    expect(await repoHome(kept.id)).toBe(other.a.workspaceId);
    expect(gitlab.hooked()).toEqual(['12']);
  });

  it('takes the webhook off with the last of its own connections, using current tokens', async () => {
    const org = await makeOrg();
    const b = await addWorkspace(org);
    for (const [place, account] of [
      [org.a, 'al'],
      [b, 'bea'],
    ] as const) {
      const connection = await connect(org, place.workspaceId, account, -HOUR);
      await mirror(connection.id, org, place.workspaceId, '12');
    }
    const gitlab = fakeGitlab(['12']);

    await organizationGitOffboardingService.offboardGit(org.organizationId);

    expect(gitlab.hooked()).toEqual([]);
    expect(new Set(gitlab.tokens)).toEqual(new Set(['refreshed']));
    expect(new Set(gitlab.revoked)).toEqual(new Set(['refreshed', 'refreshed-refresh']));
  });

  it('goes on when GitLab refuses the refresh', async () => {
    const org = await makeOrg();
    const connection = await connect(org, org.a.workspaceId, 'al', -HOUR);
    await mirror(connection.id, org, org.a.workspaceId, '12');
    fakeGitlab(['12'], {
      refusesRefresh: true,
      onHooks: () => new Response('{}', { status: 401 }),
    });

    await organizationGitOffboardingService.offboardGit(org.organizationId);

    expect(await connectionHome(connection.id)).toBeNull();
  });
});

describe('any workspace of the organisation acts on the same GitLab connections', () => {
  /** `al`'s connection and project 12, made from workspace A, seen from workspace B. */
  async function fromB() {
    const org = await makeOrg();
    const b = await addWorkspace(org);
    const connection = await connect(org, org.a.workspaceId, 'al');
    const repo = await mirror(connection.id, org, org.a.workspaceId, '12');
    return { org, b, connection, repo, ctx: { userId: org.ownerId, workspaceId: b.workspaceId } };
  }

  it('shows the connection and its projects', async () => {
    const { org, b } = await fromB();
    expect(await shown(org, b)).toMatchObject([{ accountLogin: 'al', repos: [{ repoId: '12' }] }]);
    expect(await shown(org, b)).toEqual(await shown(org, org.a));
  });

  it('connects a project, and connecting one again leaves it where it was', async () => {
    const { connection, repo, b, org, ctx } = await fromB();
    fakeGitlab(['12', '34']);

    await gitlabConnectionService.connectProject(ctx, connection.id, '34');
    await gitlabConnectionService.connectProject(ctx, connection.id, '12');

    const added = await adminDb.githubRepo.findFirstOrThrow({ where: { repoId: '34' } });
    expect(added).toMatchObject({ workspaceId: b.workspaceId, installationId: connection.id });
    expect(await repoHome(repo.id)).toBe(org.a.workspaceId);
  });

  it('disconnects a project, and queues its code graph in every workspace', async () => {
    const { org, b, repo, connection, ctx } = await fromB();
    const gitlab = fakeGitlab(['12']);

    await gitlabConnectionService.disconnectProject(ctx, '12');

    expect(await repoHome(repo.id)).toBeNull();
    expect(await connectionHome(connection.id)).toBe(org.a.workspaceId);
    expect(gitlab.hooked()).toEqual([]);
    const queued = await adminDb.codeGraphOffboarding.findMany({
      where: { reason: 'repo_disconnected' },
    });
    expect(queued.map((row) => row.coreWorkspaceId).sort()).toEqual(
      [org.a.workspaceId, b.workspaceId].sort(),
    );
  });

  it('disconnects the whole connection', async () => {
    const { repo, connection, ctx } = await fromB();
    const gitlab = fakeGitlab(['12']);

    await gitlabConnectionService.disconnect(ctx, connection.id);

    expect(await connectionHome(connection.id)).toBeNull();
    expect(await repoHome(repo.id)).toBeNull();
    expect(gitlab.hooked()).toEqual([]);
  });

  it('refreshes an account another workspace connected, in place', async () => {
    const { org, connection, repo, ctx } = await fromB();
    await adminDb.githubInstallation.update({
      where: { id: connection.id },
      data: { accountLogin: 'newcomer' },
    });
    fakeGitlab(['12']);

    await gitlabConnectionService.completeOAuthCallback({ code: 'code', ...ctx });

    const rows = await adminDb.githubInstallation.findMany({ where: { provider: 'gitlab' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: connection.id, workspaceId: org.a.workspaceId });
    expect(rows[0]!.accessTokenEncrypted).not.toBe(connection.accessTokenEncrypted);
    expect(await repoHome(repo.id)).toBe(org.a.workspaceId);
  });

  it('adds a different account, and authorizing that one again refreshes it', async () => {
    const { org, b, ctx } = await fromB();
    fakeGitlab(['12']);

    await gitlabConnectionService.completeOAuthCallback({ code: 'code', ...ctx });
    await gitlabConnectionService.completeOAuthCallback({ code: 'code', ...ctx });

    expect((await shown(org, b)).map((row) => row.accountLogin)).toEqual(['al', 'newcomer']);
  });

  it('connects a project once, however many accounts can reach it', async () => {
    const { org, ctx } = await fromB();
    const beas = await connect(org, ctx.workspaceId, 'bea');
    fakeGitlab(['12']);

    expect(await gitlabConnectionService.listSelectableProjects(ctx, beas.id)).toMatchObject([
      { repoId: '12', connected: true },
    ]);
    await gitlabConnectionService.connectProject(ctx, beas.id, '12');

    expect(await adminDb.githubRepo.count({ where: { repoId: '12' } })).toBe(1);
  });

  it('disconnects a project two workspaces had each connected', async () => {
    const { org, ctx } = await fromB();
    const beas = await connect(org, ctx.workspaceId, 'bea');
    await mirror(beas.id, org, ctx.workspaceId, '12');
    const gitlab = fakeGitlab(['12']);

    await gitlabConnectionService.disconnectProject(ctx, '12');

    expect(await adminDb.githubRepo.count({ where: { repoId: '12' } })).toBe(0);
    expect(gitlab.hooked()).toEqual([]);
  });

  it('keeps a project’s index and webhook while another connection of the organisation holds it', async () => {
    const { org, repo, ctx } = await fromB();
    const beas = await connect(org, ctx.workspaceId, 'bea');
    await mirror(beas.id, org, ctx.workspaceId, '12');
    await mirror(beas.id, org, ctx.workspaceId, '34');
    const gitlab = fakeGitlab(['12', '34']);

    await gitlabConnectionService.disconnect(ctx, beas.id);

    expect(await repoHome(repo.id)).toBe(org.a.workspaceId);
    expect(gitlab.hooked()).toEqual(['12']);
    const queued = await adminDb.codeGraphOffboarding.findMany({});
    expect(new Set(queued.map((row) => row.repoRef))).toEqual(new Set(['acme/project-34']));
  });

  it('takes the webhook off when the repository list disconnects the project', async () => {
    const { repo, ctx } = await fromB();
    const gitlab = fakeGitlab(['12']);

    await organizationRepoService.disconnectFromOrganisation(repo.id, ctx);

    expect(await repoHome(repo.id)).toBeNull();
    expect(gitlab.hooked()).toEqual([]);
  });

  it('answers another organisation’s connection as absent, and changes nothing', async () => {
    const { connection, repo } = await fromB();
    const other = await makeOrg();
    const ctx = { userId: other.ownerId, workspaceId: other.a.workspaceId };
    const gitlab = fakeGitlab(['12']);

    expect(await shown(other, other.a)).toEqual([]);
    await expect(
      gitlabConnectionService.connectProject(ctx, connection.id, '12'),
    ).rejects.toBeInstanceOf(GitlabConnectionNotFoundError);
    await expect(
      gitlabConnectionService.listSelectableProjects(ctx, connection.id),
    ).rejects.toBeInstanceOf(GitlabConnectionNotFoundError);
    await gitlabConnectionService.disconnectProject(ctx, '12');
    await gitlabConnectionService.disconnect(ctx, connection.id);

    expect(await connectionHome(connection.id)).not.toBeNull();
    expect(await repoHome(repo.id)).not.toBeNull();
    expect(gitlab.hooked()).toEqual(['12']);
  });
});

describe('an index the leaving workspace still owed on a GitLab project', () => {
  // The catch-up sweep re-sends an index only from this record: the leaving workspace's own
  // runs and queued jobs cascade with it.
  it.each(['claimed by its run', 'never dispatched'])(
    'is recorded for the workspace taking the project over when it was %s',
    async (state) => {
      const org = await makeOrg();
      const b = await addWorkspace(org);
      const connection = await connect(org, org.a.workspaceId, 'token-a');
      const repo = await mirror(connection.id, org, org.a.workspaceId, '101');
      await linkToProject(b, repo);
      fakeGitlab(['101']);
      if (state === 'claimed by its run') {
        const run = await adminDb.jobRun.create({
          data: {
            functionId: 'system.code-graph-index',
            eventName: 'system.code-graph-index',
            eventId: `evt-${repo.id}`,
            lane: 'engine',
            attempt: 1,
            status: 'running',
            workspaceId: org.a.workspaceId,
          },
        });
        await adminDb.githubRepo.update({
          where: { id: repo.id },
          data: { indexingRunId: run.id },
        });
      }

      await remove(org, org.a);

      const row = await adminDb.githubRepo.findUniqueOrThrow({ where: { id: repo.id } });
      expect(row.workspaceId).toBe(b.workspaceId);
      expect(row.indexingRunId).toBeNull();
      expect(row.indexRetryDispatchedAt).not.toBeNull();
    },
  );
});

describe('GitLab and the delete fail apart', () => {
  it('deletes the workspace when GitLab refuses', async () => {
    const org = await makeOrg();
    const connection = await connect(org, org.a.workspaceId, 'al', -HOUR);
    await mirror(connection.id, org, org.a.workspaceId, '12');
    fakeGitlab(['12'], {
      refusesRefresh: true,
      onHooks: () => new Response('{}', { status: 401 }),
    });

    await remove(org, org.a);

    expect(await adminDb.workspace.count({ where: { id: org.a.workspaceId } })).toBe(0);
    expect(await connectionHome(connection.id)).toBeNull();
  });

  it('queues the code graphs for removal before it waits for GitLab', async () => {
    const org = await makeOrg();
    const connection = await connect(org, org.a.workspaceId, 'al');
    await mirror(connection.id, org, org.a.workspaceId, '12');
    const queuedAtCall: number[] = [];
    fakeGitlab(['12'], {
      onHooks: async () => {
        queuedAtCall.push(
          await adminDb.codeGraphOffboarding.count({ where: { reason: 'workspace_deleted' } }),
        );
        return Response.json([]);
      },
    });

    await remove(org, org.a);

    expect(queuedAtCall).toEqual([1]);
  });

  it.each([
    ['is missing', null],
    ['cannot be read', 'not-a-token'],
  ])('deletes the workspace when the stored token %s', async (_case, accessTokenEncrypted) => {
    const org = await makeOrg();
    const connection = await connect(org, org.a.workspaceId, 'al');
    await adminDb.githubInstallation.update({
      where: { id: connection.id },
      data: { accessTokenEncrypted },
    });
    await mirror(connection.id, org, org.a.workspaceId, '12');
    const gitlab = fakeGitlab(['12']);

    await remove(org, org.a);

    expect(await connectionHome(connection.id)).toBeNull();
    expect(gitlab.tokens).toEqual([]);
  });

  it('keeps the projects and their webhooks when the delete fails', async () => {
    const org = await makeOrg();
    await addWorkspace(org);
    const connection = await connect(org, org.a.workspaceId, 'al');
    const repo = await mirror(connection.id, org, org.a.workspaceId, '12');
    const gitlab = fakeGitlab(['12']);
    vi.spyOn(workspaceRepository, 'delete').mockRejectedValueOnce(new Error('the delete failed'));

    await expect(remove(org, org.a)).rejects.toThrow('the delete failed');

    expect(await connectionHome(connection.id)).toBe(org.a.workspaceId);
    expect(await repoHome(repo.id)).toBe(org.a.workspaceId);
    expect(gitlab.hooked()).toEqual(['12']);
  });
});
