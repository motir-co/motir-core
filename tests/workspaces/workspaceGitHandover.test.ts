// Bug MOTIR-13760 — deleting the workspace a GitHub account was connected FROM must not
// disconnect it from the organisation's other workspaces.
//
// `github_installation`, `github_installation_org_link` and `github_repo` each carry the
// workspace they were connected from, and each cascades with it. The connection belongs to
// the ORGANISATION, so the workspace delete hands those rows to a workspace that remains.
// Against a real Postgres, through the entries that ship; no table's RLS is bypassed by the
// code under test (`@/lib/db` is the restricted role), and the assertions read as the owner.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { OrganizationNotFoundError } from '@/lib/organizations/errors';
import {
  codeGraphIndexCatchUpService,
  INDEX_RETRY_LOST_DISPATCH_GRACE_MS,
  INDEX_RETRY_MAX_ATTEMPTS,
} from '@/lib/services/codeGraphIndexCatchUpService';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspaceGitHandoverService } from '@/lib/services/workspaceGitHandoverService';
import { workspacesService } from '@/lib/services/workspacesService';
import { enqueueCodeGraphIndex } from '@/lib/github/indexEnqueue';
import { claimIndexingRepo } from '@/lib/jobs/indexRepoRow';
import type { JobContext } from '@/lib/jobs/defineJob';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { linkProjectRepo } from '../helpers/projectRepoLink';

interface Place {
  workspaceId: string;
  projectId: string;
}
interface Org {
  ownerId: string;
  organizationId: string;
  /** The workspace the organisation was created with. */
  first: Place;
}

let seq = 0;

beforeEach(async () => {
  await truncateAuthTables();
  await adminDb.githubInstallation.deleteMany({});
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const makeUser = (tag: string) =>
  usersService.createUser({
    email: `${tag}-${(seq += 1)}@example.com`,
    password: 'hunter2hunter2',
    name: tag,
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
    identifier: `PRJ${n}`,
  });
  return { workspace, place: { workspaceId: workspace.id, projectId: project.id } };
}

async function makeOrg(tag: string): Promise<Org> {
  const owner = await makeUser(tag);
  const { workspace, place } = await makeWorkspace(owner.id);
  return { ownerId: owner.id, organizationId: workspace.organizationId, first: place };
}

const addWorkspace = async (org: Org): Promise<Place> =>
  (await makeWorkspace(org.ownerId, org.organizationId)).place;

/** A customer's own GitHub account, connected by `org` from `workspaceId`. */
async function connect(org: Org, workspaceId: string, account = 'acme') {
  const installation = await adminDb.githubInstallation.create({
    data: {
      installationId: `inst-${(seq += 1)}`,
      workspaceId,
      organizationId: org.organizationId,
      accountLogin: account,
      accountType: 'Organization',
    },
  });
  await linkOrg(installation.id, org, workspaceId);
  return installation;
}

const linkOrg = (installationId: string, org: Org, workspaceId: string) =>
  adminDb.githubInstallationOrgLink.create({
    data: { installationId, organizationId: org.organizationId, workspaceId },
  });

const mirror = (
  installationId: string,
  org: Org,
  workspaceId: string,
  name: string,
  extra: { retiredAt?: Date } = {},
) =>
  adminDb.githubRepo.create({
    data: {
      installationId,
      workspaceId,
      organizationId: org.organizationId,
      repoId: String((seq += 1)),
      owner: 'acme',
      name,
      defaultBranch: 'main',
      ...extra,
    },
  });

const use = (place: Place, repo: { id: string; name: string }) =>
  linkProjectRepo({ ...place, githubRepoId: repo.id, name: repo.name });

const remove = (org: Org, workspaceId: string) =>
  workspacesService.removeWorkspaceAsOrgAdmin({
    workspaceId,
    actorUserId: org.ownerId,
    organizationId: org.organizationId,
  });

const repoHome = async (id: string) =>
  (await adminDb.githubRepo.findUnique({ where: { id } }))?.workspaceId ?? null;
const installationHome = async (id: string) =>
  adminDb.githubInstallation.findUnique({
    where: { id },
    select: { workspaceId: true, organizationId: true },
  });
const linkHomes = async (installationId: string) =>
  (
    await adminDb.githubInstallationOrgLink.findMany({
      where: { installationId },
      orderBy: { createdAt: 'asc' },
    })
  ).map((link) => link.workspaceId);

describe('deleting the workspace a GitHub account was connected from', () => {
  it('leaves the connection, its repository, pull request and project link for the other workspace', async () => {
    const org = await makeOrg('card');
    const b = await addWorkspace(org);
    const installation = await connect(org, org.first.workspaceId);
    const repo = await mirror(installation.id, org, org.first.workspaceId, 'product');
    const link = await use(b, repo);
    const pull = await adminDb.githubPullRequest.create({
      data: {
        repoId: repo.id,
        number: 7,
        title: 'Add search',
        state: 'open',
        headRef: 'search',
        baseRef: 'main',
      },
    });

    await remove(org, org.first.workspaceId);

    expect(await adminDb.workspace.count({ where: { id: org.first.workspaceId } })).toBe(0);
    expect(await installationHome(installation.id)).toEqual({
      workspaceId: b.workspaceId,
      organizationId: org.organizationId,
    });
    expect(await linkHomes(installation.id)).toEqual([b.workspaceId]);
    expect(await repoHome(repo.id)).toBe(b.workspaceId);
    expect(await adminDb.githubPullRequest.count({ where: { id: pull.id } })).toBe(1);
    expect(await adminDb.projectRepo.findUniqueOrThrow({ where: { id: link.id } })).toMatchObject({
      githubRepoId: repo.id,
      state: 'connected',
    });
  });

  it('gives a repository to the workspace that used it first, and an unused one to the oldest', async () => {
    const org = await makeOrg('heir');
    const b = await addWorkspace(org);
    const c = await addWorkspace(org);
    const d = await addWorkspace(org);
    const from = org.first.workspaceId;
    const installation = await connect(org, from);
    const used = await mirror(installation.id, org, from, 'used');
    const unused = await mirror(installation.id, org, from, 'unused');
    const retired = await mirror(installation.id, org, from, 'retired', { retiredAt: new Date() });
    const elsewhere = await mirror(installation.id, org, c.workspaceId, 'elsewhere');
    await use(org.first, used); // the leaving workspace is never the heir
    await use(d, used);
    await use(c, used);

    await remove(org, from);

    expect(await repoHome(used.id)).toBe(d.workspaceId);
    expect(await repoHome(unused.id)).toBe(b.workspaceId);
    expect(await repoHome(retired.id)).toBe(b.workspaceId);
    expect(await repoHome(elsewhere.id)).toBe(c.workspaceId);
  });

  it('keeps it when the account erasure deletes the workspace', async () => {
    const org = await makeOrg('erased');
    const b = await addWorkspace(org);
    const installation = await connect(org, org.first.workspaceId);
    const repo = await mirror(installation.id, org, org.first.workspaceId, 'product');

    await workspacesService.deleteWorkspaceForErasure({
      workspaceId: org.first.workspaceId,
      userId: org.ownerId,
    });

    expect((await installationHome(installation.id))?.workspaceId).toBe(b.workspaceId);
    expect(await repoHome(repo.id)).toBe(b.workspaceId);
  });

  it('moves the connection on again when the workspace that took it over is deleted too', async () => {
    const org = await makeOrg('chain');
    const b = await addWorkspace(org);
    const c = await addWorkspace(org);
    const installation = await connect(org, org.first.workspaceId);
    const repo = await mirror(installation.id, org, org.first.workspaceId, 'product');

    await remove(org, org.first.workspaceId);
    await remove(org, b.workspaceId);

    expect((await installationHome(installation.id))?.workspaceId).toBe(c.workspaceId);
    expect(await linkHomes(installation.id)).toEqual([c.workspaceId]);
    expect(await repoHome(repo.id)).toBe(c.workspaceId);
  });

  it('leaves one workspace holding it when two are deleted at the same moment', async () => {
    const org = await makeOrg('race');
    const b = await addWorkspace(org);
    const c = await addWorkspace(org);
    const installation = await connect(org, org.first.workspaceId);
    const repo = await mirror(installation.id, org, org.first.workspaceId, 'product');

    await Promise.all([remove(org, org.first.workspaceId), remove(org, b.workspaceId)]);

    expect((await installationHome(installation.id))?.workspaceId).toBe(c.workspaceId);
    expect(await linkHomes(installation.id)).toEqual([c.workspaceId]);
    expect(await repoHome(repo.id)).toBe(c.workspaceId);
  });

  it('leaves another workspace’s connection as it was', async () => {
    const org = await makeOrg('bystander');
    const b = await addWorkspace(org);
    const c = await addWorkspace(org);
    const installation = await connect(org, c.workspaceId);
    const repo = await mirror(installation.id, org, c.workspaceId, 'product');

    await remove(org, b.workspaceId);

    expect((await installationHome(installation.id))?.workspaceId).toBe(c.workspaceId);
    expect(await linkHomes(installation.id)).toEqual([c.workspaceId]);
    expect(await repoHome(repo.id)).toBe(c.workspaceId);
  });
});

describe('an organisation losing its LAST workspace', () => {
  it('loses the connection with it', async () => {
    const org = await makeOrg('last');
    const installation = await connect(org, org.first.workspaceId);
    const repo = await mirror(installation.id, org, org.first.workspaceId, 'product');

    await remove(org, org.first.workspaceId);

    expect(await adminDb.organization.count({ where: { id: org.organizationId } })).toBe(1);
    expect(await installationHome(installation.id)).toBeNull();
    expect(await repoHome(repo.id)).toBeNull();
  });

  it('keeps a GitHub account it shared connected to the other organisation', async () => {
    const org = await makeOrg('leaving');
    const staying = await makeOrg('staying');
    const installation = await connect(org, org.first.workspaceId);
    await linkOrg(installation.id, staying, staying.first.workspaceId);
    const mine = await mirror(installation.id, org, org.first.workspaceId, 'mine');
    const theirs = await mirror(installation.id, staying, staying.first.workspaceId, 'theirs');

    await remove(org, org.first.workspaceId);

    expect(await installationHome(installation.id)).toEqual({
      workspaceId: staying.first.workspaceId,
      organizationId: staying.organizationId,
    });
    expect(await linkHomes(installation.id)).toEqual([staying.first.workspaceId]);
    expect(await repoHome(theirs.id)).toBe(staying.first.workspaceId);
    expect(await repoHome(mine.id)).toBeNull();
  });
});

describe('a connection already stamped with another organisation', () => {
  // `organizationGitOffboardingService` hands a shared installation to the organisation that
  // stays by its organisation column alone, so the workspace column still names a workspace
  // of the one being erased.
  it.each([
    ['through its link', true],
    ['through its oldest workspace when no link was recorded', false],
  ])('goes to that organisation %s', async (_case, linked) => {
    const org = await makeOrg('erasing');
    await addWorkspace(org);
    const staying = await makeOrg('owner');
    const later = await addWorkspace(staying);
    const installation = await connect(org, org.first.workspaceId);
    if (linked) await linkOrg(installation.id, staying, later.workspaceId);
    await adminDb.githubInstallation.update({
      where: { id: installation.id },
      data: { organizationId: staying.organizationId },
    });

    await remove(org, org.first.workspaceId);

    expect(await installationHome(installation.id)).toEqual({
      workspaceId: linked ? later.workspaceId : staying.first.workspaceId,
      organizationId: staying.organizationId,
    });
  });
});

describe('a repository Motir hosts', () => {
  // Motir's shared installation belongs to no tenant, so "connected by the organisation"
  // says nothing about its repositories; only a project using one does.
  it('goes to the workspace using it, and leaves with its own workspace when nobody does', async () => {
    const org = await makeOrg('hosted');
    const b = await addWorkspace(org);
    const shared = await adminDb.githubInstallation.create({
      data: {
        installationId: `inst-${(seq += 1)}`,
        accountLogin: 'motir-hosted',
        accountType: 'Organization',
      },
    });
    const used = await mirror(shared.id, org, org.first.workspaceId, 'used');
    const own = await mirror(shared.id, org, org.first.workspaceId, 'own');
    await use(b, used);
    await use(org.first, own);

    await remove(org, org.first.workspaceId);

    expect(await repoHome(used.id)).toBe(b.workspaceId);
    expect(await repoHome(own.id)).toBeNull();
    expect(await installationHome(shared.id)).toEqual({ workspaceId: null, organizationId: null });
  });
});

const HOUR = 3_600_000;
const HEAD = 'a'.repeat(40);

async function claimedRun(workspaceId: string, repoId: string, status: 'failed' | 'running') {
  const startedAt = new Date(Date.now() - 24 * HOUR);
  const run = await adminDb.jobRun.create({
    data: {
      workspaceId,
      functionId: 'system.code-graph-index',
      eventName: 'system.code-graph-index',
      eventId: `evt-${repoId}`,
      lane: 'engine',
      attempt: 5,
      status,
      startedAt,
      finishedAt: status === 'failed' ? startedAt : null,
    },
  });
  await adminDb.githubRepo.update({ where: { id: repoId }, data: { indexingRunId: run.id } });
  return run;
}

const queuedIndex = (workspaceId: string, state: 'pending' | 'running') =>
  adminDb.jobQueueRun.create({
    data: {
      jobId: 'system.code-graph-index',
      eventName: 'system.code-graph-index',
      workspaceId,
      runAt: new Date(),
      maxAttempts: 5,
      state,
    },
  });

/** What the catch-up sweep sends `afterMs` from now. */
async function sweep(afterMs: number) {
  const sent: { kind: string; workspaceId: string; repo: string }[] = [];
  const record = (kind: string) => async (data: { workspaceId: string; repoName: string }) => {
    sent.push({ kind, workspaceId: data.workspaceId, repo: data.repoName });
  };
  await codeGraphIndexCatchUpService.retryFailed({
    now: new Date(Date.now() + afterMs),
    deps: { enqueueIndex: record('index'), enqueueRefresh: record('refresh') },
  });
  return sent;
}

const GRACE = INDEX_RETRY_LOST_DISPATCH_GRACE_MS + HOUR;

describe('an index the leaving workspace still owed', () => {
  // `job_run` and `job_queue` cascade with the workspace, so the handover itself has to leave
  // the record the catch-up sweep sends the index again from.
  async function handedOverSetup() {
    const org = await makeOrg('indexing');
    const b = await addWorkspace(org);
    const from = org.first.workspaceId;
    const installation = await connect(org, from);
    const repo = await mirror(installation.id, org, from, 'product');
    return { org, b, from, repo };
  }

  it.each(['failed', 'running'] as const)(
    'is sent again from the new workspace when its run had %s',
    async (status) => {
      const { org, b, from, repo } = await handedOverSetup();
      await claimedRun(from, repo.id, status);

      await remove(org, from);

      const row = await adminDb.githubRepo.findUniqueOrThrow({ where: { id: repo.id } });
      expect(row.indexingRunId).toBeNull();
      // Not at once: a run that was still working when the workspace went may yet finish.
      expect(await sweep(HOUR)).toEqual([]);
      expect(await sweep(GRACE)).toEqual([
        { kind: 'index', workspaceId: b.workspaceId, repo: 'product' },
      ]);
    },
  );

  it.each([
    ['still queued', 'pending'],
    ['claimed by its queue row', 'running'],
  ] as const)('is sent again when it was %s', async (_case, state) => {
    const { org, b, from, repo } = await handedOverSetup();
    const job = await queuedIndex(from, state);
    if (state === 'running') {
      await adminDb.githubRepo.update({ where: { id: repo.id }, data: { indexingRunId: job.id } });
    }

    await remove(org, from);

    expect(await sweep(GRACE)).toEqual([
      { kind: 'index', workspaceId: b.workspaceId, repo: 'product' },
    ]);
  });

  it('is sent again as a refresh when the graph is behind, even past the retry cap', async () => {
    const { org, b, from, repo } = await handedOverSetup();
    await claimedRun(from, repo.id, 'failed');
    await adminDb.githubRepo.update({
      where: { id: repo.id },
      data: {
        indexedAt: new Date(),
        indexedHeadSha: 'b'.repeat(40),
        defaultBranchHeadSha: HEAD,
        indexRetryAttempts: INDEX_RETRY_MAX_ATTEMPTS,
      },
    });

    await remove(org, from);

    expect(await sweep(48 * HOUR)).toEqual([
      { kind: 'refresh', workspaceId: b.workspaceId, repo: 'product' },
    ]);
  });

  it('is not recorded for a repository whose graph is current', async () => {
    const { org, from, repo } = await handedOverSetup();
    await claimedRun(from, repo.id, 'running');
    await adminDb.githubRepo.update({
      where: { id: repo.id },
      data: { indexedAt: new Date(), indexedHeadSha: HEAD, defaultBranchHeadSha: HEAD },
    });

    await remove(org, from);

    expect(await adminDb.githubRepo.findUniqueOrThrow({ where: { id: repo.id } })).toMatchObject({
      indexingRunId: null,
      indexRetryDispatchedAt: null,
    });
  });

  it('leaves a claim another workspace’s run holds', async () => {
    const { org, b, from, repo } = await handedOverSetup();
    const run = await claimedRun(b.workspaceId, repo.id, 'running');

    await remove(org, from);

    expect(await adminDb.githubRepo.findUniqueOrThrow({ where: { id: repo.id } })).toMatchObject({
      indexingRunId: run.id,
      indexRetryDispatchedAt: null,
    });
  });
});

describe('an index the leaving workspace ran on a repository connected from another', () => {
  // MOTIR-13772: the migrate wizard indexes every repository of the organisation from the
  // workspace it runs in, so the claim can name a run of a workspace the row does not.
  async function indexedElsewhere() {
    const org = await makeOrg('elsewhere');
    const b = await addWorkspace(org);
    const home = org.first.workspaceId;
    const installation = await connect(org, home);
    const repo = await mirror(installation.id, org, home, 'product');
    return { org, home, leaving: b.workspaceId, installation, repo };
  }

  const row = (id: string) => adminDb.githubRepo.findUniqueOrThrow({ where: { id } });

  it.each(['failed', 'running'] as const)(
    'is sent again from the repository’s own workspace when its run had %s',
    async (status) => {
      const { org, home, leaving, repo } = await indexedElsewhere();
      await claimedRun(leaving, repo.id, status);

      await remove(org, leaving);

      expect(await row(repo.id)).toMatchObject({ workspaceId: home, indexingRunId: null });
      expect(await sweep(HOUR)).toEqual([]);
      expect(await sweep(GRACE)).toEqual([{ kind: 'index', workspaceId: home, repo: 'product' }]);
    },
  );

  it('is sent again when its queue row held the claim', async () => {
    const { org, home, leaving, repo } = await indexedElsewhere();
    const job = await queuedIndex(leaving, 'running');
    await adminDb.githubRepo.update({ where: { id: repo.id }, data: { indexingRunId: job.id } });

    await remove(org, leaving);

    expect(await sweep(GRACE)).toEqual([{ kind: 'index', workspaceId: home, repo: 'product' }]);
  });

  it('is sent again when it was still queued, and no other repository is', async () => {
    const { org, home, leaving, installation, repo } = await indexedElsewhere();
    await mirror(installation.id, org, home, 'never-asked');
    await enqueueCodeGraphIndex({
      installationId: installation.installationId,
      workspaceId: leaving,
      repoOwner: repo.owner,
      repoName: repo.name,
      defaultBranch: 'main',
    });
    expect(await adminDb.jobQueueRun.count({ where: { workspaceId: leaving } })).toBe(1);

    await remove(org, leaving);

    expect(await sweep(GRACE)).toEqual([{ kind: 'index', workspaceId: home, repo: 'product' }]);
  });

  it('only releases the claim when the graph is current', async () => {
    const { org, leaving, repo } = await indexedElsewhere();
    await claimedRun(leaving, repo.id, 'failed');
    await adminDb.githubRepo.update({
      where: { id: repo.id },
      data: { indexedAt: new Date(), indexedHeadSha: HEAD, defaultBranchHeadSha: HEAD },
    });

    await remove(org, leaving);

    expect(await row(repo.id)).toMatchObject({ indexingRunId: null, indexRetryDispatchedAt: null });
  });

  it('leaves a claim a remaining workspace’s run holds', async () => {
    const { org, home, leaving, repo } = await indexedElsewhere();
    const run = await claimedRun(home, repo.id, 'running');

    await remove(org, leaving);

    expect(await row(repo.id)).toMatchObject({
      indexingRunId: run.id,
      indexRetryDispatchedAt: null,
    });
  });

  describe('when its run claims the repository around the delete', () => {
    const claimFor = (org: Org, workspaceId: string, repo: { owner: string; name: string }) =>
      claimIndexingRepo(
        { runId: 'queue-row' } as JobContext,
        `${repo.owner}/${repo.name}`,
        { organizationId: org.organizationId, workspaceId },
        { functionId: 'system.code-graph-index', eventId: 'evt-late' },
      );

    it('claims nothing once the workspace is gone', async () => {
      const { org, leaving, repo } = await indexedElsewhere();
      await remove(org, leaving);

      expect(await claimFor(org, leaving, repo)).toBeNull();
      expect((await row(repo.id)).indexingRunId).toBeNull();
    });

    it('claims nothing for a reference that names no repository', async () => {
      const { org, home, repo } = await indexedElsewhere();

      expect(await claimFor(org, home, { owner: repo.owner, name: '' })).toBeNull();
      expect((await row(repo.id)).indexingRunId).toBeNull();
    });

    it('waits for a delete in progress, then claims nothing', async () => {
      const { org, leaving, repo } = await indexedElsewhere();
      const deleteRow = workspaceRepository.delete.bind(workspaceRepository);
      let claim: Promise<string | null> | undefined;
      const during = vi
        .spyOn(workspaceRepository, 'delete')
        .mockImplementationOnce(async (id, tx) => {
          claim = claimFor(org, leaving, repo);
          await vi.waitFor(async () => {
            const [{ waiting }] = await adminDb.$queryRaw<[{ waiting: bigint }]>`
              SELECT count(*) AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND query LIKE '%default_branch_head_sha%'`;
            expect(Number(waiting)).toBe(1);
          });
          return deleteRow(id, tx);
        });

      await remove(org, leaving);
      during.mockRestore();

      expect(claim).toBeDefined();
      expect(await claim).toBeNull();
      expect((await row(repo.id)).indexingRunId).toBeNull();
    });
  });
});

describe('the handover is one step with the delete', () => {
  it('moves nothing when the person may not delete the workspace', async () => {
    const org = await makeOrg('refused');
    await addWorkspace(org);
    const stranger = await makeUser('stranger');
    const installation = await connect(org, org.first.workspaceId);

    await expect(
      workspacesService.removeWorkspaceAsOrgAdmin({
        workspaceId: org.first.workspaceId,
        actorUserId: stranger.id,
        organizationId: org.organizationId,
      }),
    ).rejects.toBeInstanceOf(OrganizationNotFoundError);
    expect((await installationHome(installation.id))?.workspaceId).toBe(org.first.workspaceId);
  });

  it('takes the handover back when the delete fails', async () => {
    const org = await makeOrg('rollback');
    await addWorkspace(org);
    const installation = await connect(org, org.first.workspaceId);
    const repo = await mirror(installation.id, org, org.first.workspaceId, 'product');
    const failing = vi
      .spyOn(workspaceRepository, 'delete')
      .mockRejectedValueOnce(new Error('the delete failed'));

    await expect(remove(org, org.first.workspaceId)).rejects.toThrow('the delete failed');
    failing.mockRestore();

    expect((await installationHome(installation.id))?.workspaceId).toBe(org.first.workspaceId);
    expect(await linkHomes(installation.id)).toEqual([org.first.workspaceId]);
    expect(await repoHome(repo.id)).toBe(org.first.workspaceId);
  });

  it('does nothing for a workspace that is already gone', async () => {
    const org = await makeOrg('gone');
    await expect(
      withWorkspaceContext({ userId: org.ownerId, workspaceId: 'no-such-workspace' }, (tx) =>
        workspaceGitHandoverService.handOverInTx('no-such-workspace', tx),
      ),
    ).resolves.toBeUndefined();
  });
});
