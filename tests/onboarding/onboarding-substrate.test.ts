import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ONBOARDING_SUBSTRATE_ITEM_CAP,
  readOnboardingSubstrate,
} from '@/lib/services/onboardingSubstrateService';
import { createTestWorkItem, makeWorkItemFixture, type WorkItemFixture } from '../fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../helpers/db';
import { randomInt, randomToken } from '../helpers/random';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectsService } from '@/lib/services/projectsService';
import { linkProjectRepo } from '../helpers/projectRepoLink';

// THE ONBOARDING SUBSTRATE READ (Story MOTIR-4753 · MOTIR-4756), against a REAL
// Postgres (the motir-core convention) — every signal it composes is a genuine
// committed one:
//
//   items      → real work-item rows, read through the repository
//   connected  → a repo in the GitHub grant mirror (`resolveCodeContext`)
//   indexed    → a SUCCEEDED `system.code-graph-index` job_run
//
// ⚠️ THE TRUNCATION FLAG IS THE POINT OF THE SUITE, NOT A DETAIL OF IT. The
// consumer downstream is asked whether the substrate ANSWERS a question, and a
// capped count that presents as exact is the one input that turns a careful
// judgement into a confident wrong one. So the BOUNDARY is asserted in both
// directions — at the cap and one over it — and the flag is asserted to change
// the reported count as well as its own value.

/** Seed a connected GitHub repo so `resolveCodeContext` resolves it. */
async function seedConnectedRepo(fx: WorkItemFixture, owner = 'acme', name = 'widgets') {
  const rand = randomToken(6);
  const inst = await adminDb.githubInstallation.create({
    data: {
      installationId: `inst-${rand}`,
      workspaceId: fx.workspaceId,
      accountLogin: owner,
      accountType: 'Organization',
    },
  });
  await adminDb.githubRepo.create({
    data: {
      installationId: inst.id,
      workspaceId: fx.workspaceId,
      organizationId: fx.workspace.organizationId,
      repoId: `repo-${rand}`,
      owner,
      name,
      defaultBranch: 'main',
      archived: false,
    },
  });
  return `${owner}/${name}`;
}

/** Seed a SUCCEEDED code-graph-index job_run for a repo. */
async function seedSucceededIndexJob(fx: WorkItemFixture, repoRef: string) {
  await adminDb.jobRun.create({
    data: {
      workspaceId: fx.workspaceId,
      functionId: 'system.code-graph-index',
      eventName: 'system.code-graph-index',
      eventId: `evt-${randomToken()}`,
      lane: 'engine',
      attempt: 0,
      status: 'succeeded',
      finishedAt: new Date(),
      output: { indexed: true, repoRef, projectsIndexed: 1 },
    },
  });
}

async function seedItems(fx: WorkItemFixture, n: number) {
  for (let i = 0; i < n; i += 1) {
    await createTestWorkItem(fx, { kind: 'story', title: `Imported story ${i + 1}` });
  }
}

/** An IMPORT RUN on the project — the one thing that makes the organisation's
 *  repositories count for a project with none of its own (MOTIR-12964). */
async function seedImportRun(
  workspaceId: string,
  projectId: string,
  status: 'active' | 'completed' | 'failed' = 'active',
) {
  await adminDb.migrateOnboarding.create({ data: { workspaceId, projectId, status } });
}

const read = (fx: WorkItemFixture, options?: { itemCap?: number }) =>
  readOnboardingSubstrate(
    fx.projectId,
    { userId: fx.ownerId, workspaceId: fx.workspaceId },
    options ?? {},
  );

describe('readOnboardingSubstrate', () => {
  beforeEach(async () => {
    await truncateJobRuns();
    await truncateAuthTables();
  });

  it('THE FLOOR — an empty project with nothing connected reports all four negatives', async () => {
    const fx = await makeWorkItemFixture();
    expect(await read(fx)).toEqual({
      itemCount: 0,
      itemCountTruncated: false,
      // The NAMES, not just the booleans (MOTIR-4768) — empty here, and empty is
      // the honest floor answer rather than an absent key.
      repositories: [],
      repositoryConnected: false,
      repositoryIndexed: false,
    });
  });

  it('counts the committed work items', async () => {
    const fx = await makeWorkItemFixture();
    await seedItems(fx, 3);
    const substrate = await read(fx);
    expect(substrate.itemCount).toBe(3);
    expect(substrate.itemCountTruncated).toBe(false);
  });

  describe('the truncation flag, at the boundary in BOTH directions', () => {
    it('is FALSE at exactly the cap, and the count is exact', async () => {
      const fx = await makeWorkItemFixture();
      await seedItems(fx, 3);
      const substrate = await read(fx, { itemCap: 3 });
      expect(substrate.itemCountTruncated).toBe(false);
      expect(substrate.itemCount).toBe(3);
    });

    it('is TRUE one over the cap, and the count is the CAP — a floor, not a total', async () => {
      const fx = await makeWorkItemFixture();
      await seedItems(fx, 4);
      const substrate = await read(fx, { itemCap: 3 });
      expect(substrate.itemCountTruncated).toBe(true);
      // ⚠️ NOT 4. Reporting the over-read's length would leak the `+1` probe and
      // tell a consumer a number the read is not entitled to claim.
      expect(substrate.itemCount).toBe(3);
    });

    it('is FALSE below the cap', async () => {
      const fx = await makeWorkItemFixture();
      await seedItems(fx, 2);
      expect((await read(fx, { itemCap: 3 })).itemCountTruncated).toBe(false);
    });
  });

  it('the default cap is the one the discovery grounding already reads at', () => {
    // ⚠️ ASSERTED AGAINST THE OTHER SITE'S SOURCE, not against a number typed
    // twice. The whole reason this constant is named is that the two must not
    // drift — a substrate read capped somewhere the grounding is not would
    // report a truncation that never happens, or miss one that does.
    expect(ONBOARDING_SUBSTRATE_ITEM_CAP).toBe(200);
    const service = readFileSync(
      join(process.cwd(), 'lib/services/migrateOnboardingService.ts'),
      'utf8',
    );
    expect(service).toContain(`{ take: ${ONBOARDING_SUBSTRATE_ITEM_CAP} }`);
  });

  describe('the repositories are NAMED, and the booleans are derived from them (MOTIR-4768)', () => {
    // The reading state has to say *"reading acme/widgets and 214 work items"*,
    // and a boolean cannot be named. The call already resolved these refs and
    // threw them away; it now returns them. No new query, and no new question.
    it('returns the ref and the per-repo index state', async () => {
      const fx = await makeWorkItemFixture();
      await seedImportRun(fx.workspaceId, fx.projectId);
      const repoRef = await seedConnectedRepo(fx, 'acme', 'widgets');
      await seedSucceededIndexJob(fx, repoRef);
      expect((await read(fx)).repositories).toEqual([{ ref: 'acme/widgets', indexed: true }]);
    });

    it('a CONNECTED but unindexed repository is named, and says so', async () => {
      const fx = await makeWorkItemFixture();
      await seedImportRun(fx.workspaceId, fx.projectId);
      await seedConnectedRepo(fx, 'acme', 'widgets');
      const substrate = await read(fx);
      expect(substrate.repositories).toEqual([{ ref: 'acme/widgets', indexed: false }]);
      // The row is DRAWN either way — what changes is its sub-line. A repository
      // whose graph is still building is a thing Motir is reading, not a thing
      // it is missing.
      expect(substrate.repositoryConnected).toBe(true);
      expect(substrate.repositoryIndexed).toBe(false);
    });

    it('the two booleans are DERIVED, so they cannot disagree with the list', async () => {
      // Asserted as a property over both shapes rather than restated: a caller
      // reading the booleans and a caller reading the names are answering the
      // same question, and this is what stops them drifting.
      const fx = await makeWorkItemFixture();
      for (const seed of [
        async () => {},
        async () => void (await seedConnectedRepo(fx, 'acme', 'widgets')),
      ]) {
        await seed();
        const s = await read(fx);
        expect(s.repositoryConnected).toBe(s.repositories.length > 0);
        expect(s.repositoryIndexed).toBe(s.repositories.some((r) => r.indexed));
      }
    });
  });

  describe('the repository half', () => {
    it('reports CONNECTED with no index — the two are not interchangeable', async () => {
      const fx = await makeWorkItemFixture();
      await seedImportRun(fx.workspaceId, fx.projectId);
      await seedConnectedRepo(fx);
      const substrate = await read(fx);
      expect(substrate.repositoryConnected).toBe(true);
      expect(substrate.repositoryIndexed).toBe(false);
    });

    it('reports INDEXED once a succeeded code-graph run exists for that repo', async () => {
      const fx = await makeWorkItemFixture();
      await seedImportRun(fx.workspaceId, fx.projectId);
      const repoRef = await seedConnectedRepo(fx);
      await seedSucceededIndexJob(fx, repoRef);
      const substrate = await read(fx);
      expect(substrate.repositoryConnected).toBe(true);
      expect(substrate.repositoryIndexed).toBe(true);
    });

    it('an index of a DIFFERENT repo does not count', async () => {
      // The ledger is workspace-scoped, so a stale index of some other repository
      // is visible to the read and must not be mistaken for this one's.
      const fx = await makeWorkItemFixture();
      await seedConnectedRepo(fx, 'acme', 'widgets');
      await seedSucceededIndexJob(fx, 'acme/something-else');
      expect((await read(fx)).repositoryIndexed).toBe(false);
    });

    it('the ROW THIS STORY IS FOR — a repository connected and no work items yet', async () => {
      const fx = await makeWorkItemFixture();
      await seedImportRun(fx.workspaceId, fx.projectId);
      const repoRef = await seedConnectedRepo(fx);
      await seedSucceededIndexJob(fx, repoRef);
      expect(await read(fx)).toEqual({
        itemCount: 0,
        itemCountTruncated: false,
        repositories: [{ ref: repoRef, indexed: true }],
        repositoryConnected: true,
        repositoryIndexed: true,
      });
    });
  });

  describe('the ORGANISATION tier (MOTIR-8481) — the same set the migrate gate opens on', () => {
    beforeEach(async () => {
      // A provisioning installation has no workspace, so the cascade misses it.
      await adminDb.githubInstallation.deleteMany({});
    });

    /** An organisation whose repository was connected from a SIBLING workspace,
     *  and a project in the OTHER workspace — the run the gate lets through. */
    async function seedSiblingConnected(label: string) {
      const user = await usersService.createUser({
        email: `substrate-${label}-${randomInt(1000, 9999)}@example.com`,
        password: 'hunter2hunter2',
        name: label,
      });
      const { workspace: sibling } = await workspacesService.createWorkspace({
        name: `${label} sibling`,
        ownerUserId: user.id,
      });
      // The free tier caps an organisation at one workspace; a second needs a plan.
      await adminDb.organization.update({
        where: { id: sibling.organizationId },
        data: { scaledTrackerSubscription: { status: 'active', seats: 5 } },
      });
      const { workspace } = await workspacesService.createWorkspace({
        name: `${label} here`,
        ownerUserId: user.id,
        organizationId: sibling.organizationId,
      });
      const project = await projectsService.createProject({
        workspaceId: workspace.id,
        actorUserId: user.id,
        name: label,
        identifier: `Q${randomInt(100, 1000)}`,
      });
      const rand = randomToken(6);
      const installation = await adminDb.githubInstallation.create({
        data: {
          installationId: `inst-${rand}`,
          workspaceId: sibling.id,
          organizationId: sibling.organizationId,
          accountLogin: `${label}-account`,
          accountType: 'Organization',
        },
      });
      const name = `${label}-web`;
      await adminDb.githubRepo.create({
        data: {
          installationId: installation.id,
          workspaceId: sibling.id,
          organizationId: sibling.organizationId,
          repoId: `repo-${rand}`,
          owner: 'acme',
          name,
          defaultBranch: 'main',
          archived: false,
        },
      });
      await seedImportRun(workspace.id, project.id);
      return {
        ref: `acme/${name}`,
        projectId: project.id,
        ctx: { userId: user.id, workspaceId: workspace.id },
        siblingWorkspaceId: sibling.id,
      };
    }

    async function seedIndexIn(workspaceId: string, repoRef: string) {
      await adminDb.jobRun.create({
        data: {
          workspaceId,
          functionId: 'system.code-graph-index',
          eventName: 'system.code-graph-index',
          eventId: `evt-${randomToken()}`,
          lane: 'engine',
          attempt: 0,
          status: 'succeeded',
          finishedAt: new Date(),
          output: { indexed: true, repoRef, projectsIndexed: 1 },
        },
      });
    }

    it('names a repository connected from a SIBLING workspace, with THIS workspace’s index state', async () => {
      const world = await seedSiblingConnected('sib');
      const before = await readOnboardingSubstrate(world.projectId, world.ctx);
      expect(before.repositories).toEqual([{ ref: world.ref, indexed: false }]);
      expect(before.repositoryConnected).toBe(true);
      expect(before.repositoryIndexed).toBe(false);

      // The SIBLING's index is not this workspace's — the ledger is per workspace.
      await seedIndexIn(world.siblingWorkspaceId, world.ref);
      expect((await readOnboardingSubstrate(world.projectId, world.ctx)).repositoryIndexed).toBe(
        false,
      );
      await seedIndexIn(world.ctx.workspaceId, world.ref);
      const after = await readOnboardingSubstrate(world.projectId, world.ctx);
      expect(after.repositories).toEqual([{ ref: world.ref, indexed: true }]);
      expect(after.repositoryIndexed).toBe(true);
    });

    it('stays empty with nothing connected anywhere — and with only the provisioning row', async () => {
      const fx = await makeWorkItemFixture();
      await adminDb.githubInstallation.create({
        data: {
          installationId: `inst-${randomToken(6)}`,
          workspaceId: null,
          organizationId: null,
          accountLogin: 'motir-provisioning',
          accountType: 'Organization',
        },
      });
      const substrate = await read(fx);
      expect(substrate.repositories).toEqual([]);
      expect(substrate.repositoryConnected).toBe(false);
      expect(substrate.repositoryIndexed).toBe(false);
    });

    it('never lists another organisation’s repositories', async () => {
      const a = await seedSiblingConnected('alpha');
      const b = await seedSiblingConnected('bravo');
      expect(
        (await readOnboardingSubstrate(a.projectId, a.ctx)).repositories.map((r) => r.ref),
      ).toEqual([a.ref]);
      expect(
        (await readOnboardingSubstrate(b.projectId, b.ctx)).repositories.map((r) => r.ref),
      ).toEqual([b.ref]);
    });
  });
  // MOTIR-12922 — a project with established repositories reads ITS OWN set, the
  // one the planner is given; only a project with none keeps the organisation read.
  describe('the PROJECT tier (MOTIR-12922)', () => {
    beforeEach(async () => {
      await adminDb.githubInstallation.deleteMany({});
    });

    /** A mirrored repo in the fixture's workspace, optionally on the shared
     *  provisioning installation (workspaceId NULL) — a Motir-hosted repository. */
    async function seedMirror(fx: WorkItemFixture, name: string, hosted: boolean) {
      const rand = randomToken(6);
      const inst = await adminDb.githubInstallation.create({
        data: {
          installationId: `inst-${rand}`,
          workspaceId: hosted ? null : fx.workspaceId,
          organizationId: null,
          accountLogin: hosted ? 'motir-hosted' : 'acme',
          accountType: 'Organization',
        },
      });
      const repo = await adminDb.githubRepo.create({
        data: {
          installationId: inst.id,
          workspaceId: fx.workspaceId,
          organizationId: fx.workspace.organizationId,
          repoId: `repo-${rand}`,
          owner: hosted ? 'motir-hosted' : 'acme',
          name,
          defaultBranch: 'main',
          archived: false,
        },
      });
      return repo;
    }

    it('names only the project’s repositories, not the rest of the organisation’s (criteria 1, 4)', async () => {
      const fx = await makeWorkItemFixture();
      await seedConnectedRepo(fx, 'acme', 'unrelated-one');
      await seedConnectedRepo(fx, 'acme', 'unrelated-two');
      const mine = await seedMirror(fx, 'mine', false);
      await linkProjectRepo({
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        githubRepoId: mine.id,
        name: 'mine',
      });
      expect((await read(fx)).repositories).toEqual([{ ref: 'acme/mine', indexed: false }]);
    });

    it('a Motir-hosted repository behind the provisioning installation is seen, and its index ends the wait (criterion 2)', async () => {
      const fx = await makeWorkItemFixture();
      const hosted = await seedMirror(fx, 'zzz-support-tool', true);
      await linkProjectRepo({
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        githubRepoId: hosted.id,
        name: 'zzz-support-tool',
      });
      const before = await read(fx);
      expect(before.repositories).toEqual([
        { ref: 'motir-hosted/zzz-support-tool', indexed: false },
      ]);
      expect(before.repositoryIndexed).toBe(false);
      await seedSucceededIndexJob(fx, 'motir-hosted/zzz-support-tool');
      const after = await read(fx);
      expect(after.repositories).toEqual([{ ref: 'motir-hosted/zzz-support-tool', indexed: true }]);
      expect(after.repositoryIndexed).toBe(true);
    });

    it('an indexed organisation repository that is not the project’s does not end the wait (criterion 3)', async () => {
      const fx = await makeWorkItemFixture();
      const other = await seedConnectedRepo(fx, 'acme', 'unrelated');
      const mine = await seedMirror(fx, 'mine', false);
      await linkProjectRepo({
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        githubRepoId: mine.id,
        name: 'mine',
      });
      await seedSucceededIndexJob(fx, other);
      const substrate = await read(fx);
      expect(substrate.repositoryIndexed).toBe(false);
      expect(substrate.repositories.map((r) => r.ref)).toEqual(['acme/mine']);
    });

    it('a project with no repository and NO import run reads nothing, whatever the organisation has (MOTIR-12964 criterion 1)', async () => {
      const fx = await makeWorkItemFixture();
      await seedConnectedRepo(fx, 'acme', 'org-wide');
      const substrate = await read(fx);
      expect(substrate.repositories).toEqual([]);
      expect(substrate.repositoryConnected).toBe(false);
      expect(substrate.repositoryIndexed).toBe(false);
    });

    it('…and a completed or failed import run does not bring the organisation’s set back', async () => {
      const fx = await makeWorkItemFixture();
      await seedConnectedRepo(fx, 'acme', 'org-wide');
      await seedImportRun(fx.workspaceId, fx.projectId, 'completed');
      expect((await read(fx)).repositories).toEqual([]);
      await adminDb.migrateOnboarding.deleteMany({ where: { projectId: fx.projectId } });
      await seedImportRun(fx.workspaceId, fx.projectId, 'failed');
      expect((await read(fx)).repositories).toEqual([]);
    });

    it('during an ACTIVE import run the organisation’s repositories are seen (MOTIR-12964 criterion 5)', async () => {
      const fx = await makeWorkItemFixture();
      await seedConnectedRepo(fx, 'acme', 'org-wide');
      await seedImportRun(fx.workspaceId, fx.projectId);
      expect((await read(fx)).repositories).toEqual([{ ref: 'acme/org-wide', indexed: false }]);
    });

    it('a project with its own repository reads only that, run or no run (MOTIR-12964 criterion 6)', async () => {
      const fx = await makeWorkItemFixture();
      await seedConnectedRepo(fx, 'acme', 'other');
      const mine = await seedMirror(fx, 'mine', false);
      await linkProjectRepo({
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        githubRepoId: mine.id,
        name: 'mine',
      });
      await seedImportRun(fx.workspaceId, fx.projectId);
      expect((await read(fx)).repositories.map((r) => r.ref)).toEqual(['acme/mine']);
    });
  });
});
