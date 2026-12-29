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
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspaceGitHandoverService } from '@/lib/services/workspaceGitHandoverService';
import { workspacesService } from '@/lib/services/workspacesService';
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
