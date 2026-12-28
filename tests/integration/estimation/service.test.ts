import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { adminDb } from '../../helpers/adminDb';
import { estimationService } from '@/lib/services/estimationService';
import { workItemsService } from '@/lib/services/workItemsService';
import { sprintsService } from '@/lib/services/sprintsService';
import { backlogService } from '@/lib/services/backlogService';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import { WorkItemNotFoundError } from '@/lib/workItems/errors';
import { PermissionDeniedError, ProjectNotFoundError } from '@/lib/projects/errors';
import { SprintNotFoundError } from '@/lib/sprints/errors';
import { InvalidEstimateError, InvalidScaleConfigError } from '@/lib/estimation/errors';
import { makeWorkItemFixture } from '../../fixtures';
import type { WorkItemFixture } from '../../fixtures/workItemFixtures';
import { truncateAuthTables } from '../../helpers/db';
import type { WorkItemDto } from '@/lib/dto/workItems';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { setWorkspaceRoleFor } from '../../helpers/workspaceRoleFixtures';

// Integration tests for the Story-4.3 estimationService (Subtask 4.3.3): the
// per-issue story-point WRITE, the project estimation-config CRUD, and the
// BOUNDED sprint/epic roll-up aggregates (the reusable `rollupForSprint` Story
// 4.5.2 consumes). Real Postgres (no mocks), per CLAUDE.md. The component +
// at-SCALE (`db:seed:large`) + E2E coverage is Story 4.3.7; here we prove the
// estimate/config/roll-up BEHAVIOUR + the finding-#26 tenancy gate + the
// finding-#21 done-category predicate + the statistic switch.

async function revisionCount(workItemId: string): Promise<number> {
  return adminDb.workItemRevision.count({ where: { workItemId } });
}

/** Stamp a `done`-category status on an issue (the test-direct status set the
 *  work-item suites use), so the sprint `completed` predicate counts it. */
async function markDone(id: string): Promise<void> {
  await adminDb.workItem.update({ where: { id }, data: { status: 'done' } });
}

async function createTask(fx: WorkItemFixture, title: string): Promise<WorkItemDto> {
  return workItemsService.createWorkItem({ projectId: fx.projectId, kind: 'task', title }, fx.ctx);
}

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('estimationService.setEstimate', () => {
  it('writes storyPoints in one transaction, records a 1.4.6 revision, and maps the DTO', async () => {
    const fx = await makeWorkItemFixture({ name: 'Estimate' });
    const item = await createTask(fx, 'A');
    const before = await revisionCount(item.id);

    const updated = await estimationService.setEstimate(item.id, 5, fx.ctx);

    expect(updated.storyPoints).toBe(5);
    expect(await revisionCount(item.id)).toBe(before + 1);
    const reread = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      workItemRepository.findById(item.id, tx),
    );
    expect(reread?.storyPoints?.toString()).toBe('5');
  });

  it('records the prior value as the revision `from` (re-read under the FOR UPDATE lock)', async () => {
    const fx = await makeWorkItemFixture({ name: 'Diff' });
    const item = await createTask(fx, 'A');
    await estimationService.setEstimate(item.id, 5, fx.ctx);
    await estimationService.setEstimate(item.id, 8, fx.ctx);

    const revs = await adminDb.workItemRevision.findMany({ where: { workItemId: item.id } });
    const diffs = revs.map((r) => r.diff);
    expect(diffs).toContainEqual(expect.objectContaining({ storyPoints: { from: 5, to: 8 } }));
  });

  it('accepts a decimal (Jira-faithful 0.5 increments)', async () => {
    const fx = await makeWorkItemFixture({ name: 'Half' });
    const item = await createTask(fx, 'A');
    const updated = await estimationService.setEstimate(item.id, 0.5, fx.ctx);
    expect(updated.storyPoints).toBe(0.5);
  });

  it('accepts a two-decimal value whose product with 100 is inexact (MOTIR-13691)', async () => {
    const fx = await makeWorkItemFixture({ name: 'Inexact' });
    const item = await createTask(fx, 'A');
    for (const points of [1.1, 0.07, 2.01]) {
      const updated = await estimationService.setEstimate(item.id, points, fx.ctx);
      expect(updated.storyPoints).toBe(points);
    }
  });

  it('clears the estimate when points is null', async () => {
    const fx = await makeWorkItemFixture({ name: 'Clear' });
    const item = await createTask(fx, 'A');
    await estimationService.setEstimate(item.id, 8, fx.ctx);
    const cleared = await estimationService.setEstimate(item.id, null, fx.ctx);
    expect(cleared.storyPoints).toBeNull();
  });

  it('rejects a negative, out-of-range, or over-precise value with InvalidEstimateError', async () => {
    const fx = await makeWorkItemFixture({ name: 'Bad' });
    const item = await createTask(fx, 'A');
    await expect(estimationService.setEstimate(item.id, -1, fx.ctx)).rejects.toBeInstanceOf(
      InvalidEstimateError,
    );
    await expect(estimationService.setEstimate(item.id, 100000, fx.ctx)).rejects.toBeInstanceOf(
      InvalidEstimateError,
    );
    await expect(estimationService.setEstimate(item.id, 1.234, fx.ctx)).rejects.toBeInstanceOf(
      InvalidEstimateError,
    );
    await expect(estimationService.setEstimate(item.id, Number.NaN, fx.ctx)).rejects.toBeInstanceOf(
      InvalidEstimateError,
    );
  });

  it('is denied cross-workspace (finding #26) with WorkItemNotFoundError', async () => {
    const fx = await makeWorkItemFixture({ name: 'Owner' });
    const other = await makeWorkItemFixture({ name: 'Other', identifier: 'OTHR' });
    const item = await createTask(fx, 'A');
    await expect(estimationService.setEstimate(item.id, 3, other.ctx)).rejects.toBeInstanceOf(
      WorkItemNotFoundError,
    );
  });
});

describe('estimationService getEstimationConfig / updateEstimationConfig', () => {
  it('defaults to Story Points + Fibonacci on a fresh project', async () => {
    const fx = await makeWorkItemFixture({ name: 'Config' });
    const config = await estimationService.getEstimationConfig(fx.projectId, fx.ctx);
    expect(config).toEqual({
      estimationStatistic: 'story_points',
      pointScale: 'fibonacci',
      customScaleValues: [],
    });
  });

  it('round-trips the statistic + scale + custom values (admin)', async () => {
    const fx = await makeWorkItemFixture({ name: 'RT' });
    const updated = await estimationService.updateEstimationConfig(
      fx.projectId,
      { estimationStatistic: 'time_estimate', pointScale: 'custom', customScaleValues: [1, 2, 4] },
      fx.ctx,
    );
    expect(updated).toEqual({
      estimationStatistic: 'time_estimate',
      pointScale: 'custom',
      customScaleValues: [1, 2, 4],
    });
    const reread = await estimationService.getEstimationConfig(fx.projectId, fx.ctx);
    expect(reread.pointScale).toBe('custom');
  });

  it('rejects an empty custom-scale deck (the empty-input guard) and bad enums with InvalidScaleConfigError', async () => {
    const fx = await makeWorkItemFixture({ name: 'BadCfg' });
    await expect(
      estimationService.updateEstimationConfig(
        fx.projectId,
        { pointScale: 'custom', customScaleValues: [] },
        fx.ctx,
      ),
    ).rejects.toBeInstanceOf(InvalidScaleConfigError);
    await expect(
      estimationService.updateEstimationConfig(fx.projectId, { customScaleValues: [-3] }, fx.ctx),
    ).rejects.toBeInstanceOf(InvalidScaleConfigError);
    await expect(
      estimationService.updateEstimationConfig(
        fx.projectId,
        { estimationStatistic: 'bogus' as never },
        fx.ctx,
      ),
    ).rejects.toBeInstanceOf(InvalidScaleConfigError);
    await expect(
      estimationService.updateEstimationConfig(
        fx.projectId,
        { pointScale: 'bogus' as never },
        fx.ctx,
      ),
    ).rejects.toBeInstanceOf(InvalidScaleConfigError);
  });

  it('a NON-MEMBER gets 404, not a permission error', async () => {
    // MOTIR-2298. The gate is now the shared `assertPermission`, whose refusal
    // ORDER checks BROWSE first — a stranger must not learn the project is real.
    // It threw `EstimationConfigForbiddenError` (403) here before.
    const fx = await makeWorkItemFixture({ name: 'Gate' });
    const stranger = { userId: 'not-a-member', workspaceId: fx.workspaceId };
    await expect(
      estimationService.updateEstimationConfig(fx.projectId, { pointScale: 'linear' }, stranger),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
  });

  describe('the MOTIR-2298 WIDENING — who may change the estimation scheme', () => {
    // The estimation scheme was the odd one out among the four vocabularies:
    // fields, components and labels were already gated at project-admin level,
    // while THIS one asked `isOwnerRole(...)` — the workspace OWNER alone. So a
    // project admin could define a custom field but not change what the
    // story-point scale is. `estimation:manage` fixes that, and stating it as a
    // test is what keeps the grant from reading as a refactor.

    async function actor(
      fx: WorkItemFixture,
      label: string,
      roles: { workspaceRole?: 'admin' | 'member'; projectRole?: 'admin' | 'member' | 'viewer' },
    ) {
      const user = await adminDb.user.create({
        data: { email: `est-${label}@example.com`, name: label, emailVerified: true },
      });
      await adminDb.workspaceMembership.create({
        data: {
          userId: user.id,
          workspaceId: fx.workspaceId,
          workspaceRole: roles.workspaceRole === 'admin' ? 'manager' : 'member',
        },
      });
      if (roles.projectRole) {
        // The tier lives on the WORKSPACE role since Story MOTIR-6168: the project
        // role maps to it (a workspace admin already is the Manager).
        if (roles.workspaceRole !== 'admin') {
          await setWorkspaceRoleFor(user.id, fx.workspaceId, roles.projectRole);
        }
        await adminDb.projectMembership.create({
          data: {
            userId: user.id,
            projectId: fx.projectId,
            workspaceId: fx.workspaceId,
          },
        });
      }
      return { userId: user.id, workspaceId: fx.workspaceId };
    }

    it('a PROJECT ADMIN can now change the scheme — the capability this card grants', async () => {
      const fx = await makeWorkItemFixture({ name: 'Widen admin' });
      const ctx = await actor(fx, 'proj-admin', { projectRole: 'admin' });
      const updated = await estimationService.updateEstimationConfig(
        fx.projectId,
        { pointScale: 'linear' },
        ctx,
      );
      expect(updated.pointScale).toBe('linear');
    });

    it('a WORKSPACE ADMIN can too', async () => {
      const fx = await makeWorkItemFixture({ name: 'Widen ws' });
      const ctx = await actor(fx, 'ws-admin', { workspaceRole: 'admin' });
      const updated = await estimationService.updateEstimationConfig(
        fx.projectId,
        { pointScale: 'linear' },
        ctx,
      );
      expect(updated.pointScale).toBe('linear');
    });

    it('a project MEMBER is still refused, and told which key is missing', async () => {
      const fx = await makeWorkItemFixture({ name: 'Widen denied' });
      const ctx = await actor(fx, 'proj-member', { projectRole: 'member' });
      const err = await estimationService
        .updateEstimationConfig(fx.projectId, { pointScale: 'linear' }, ctx)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PermissionDeniedError);
      expect((err as PermissionDeniedError).permission).toBe('estimation:manage');
    });

    it('a project member can still READ the config — the reads stay browse-gated', async () => {
      const fx = await makeWorkItemFixture({ name: 'Widen read' });
      const ctx = await actor(fx, 'proj-reader', { projectRole: 'member' });
      const config = await estimationService.getEstimationConfig(fx.projectId, ctx);
      expect(config.pointScale).toBeTruthy();
    });
  });

  it('404s an unknown / cross-workspace project', async () => {
    const fx = await makeWorkItemFixture({ name: 'CfgWS' });
    const other = await makeWorkItemFixture({ name: 'CfgOther', identifier: 'OTH2' });
    await expect(
      estimationService.getEstimationConfig(fx.projectId, other.ctx),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
  });
});

describe('estimationService.rollupForSprint (bounded — finding #57)', () => {
  it('returns committed / completed / remaining, counting only done-category issues as completed', async () => {
    const fx = await makeWorkItemFixture({ name: 'Sprint' });
    const sprint = await sprintsService.createSprint(fx.projectId, {}, fx.ctx);
    const a = await createTask(fx, 'A');
    const b = await createTask(fx, 'B');
    const c = await createTask(fx, 'C');
    await estimationService.setEstimate(a.id, 3, fx.ctx);
    await estimationService.setEstimate(b.id, 5, fx.ctx);
    await estimationService.setEstimate(c.id, 2, fx.ctx);
    for (const i of [a, b, c])
      await backlogService.assignToSprint(i.id, sprint.id, undefined, fx.ctx);
    await markDone(a.id); // only A is done → completed = 3

    const roll = await estimationService.rollupForSprint(sprint.id, fx.ctx);
    expect(roll).toEqual({ committed: 10, completed: 3, remaining: 7 });
  });

  it('returns {0,0,0} for a wholly unestimated sprint (no NaN)', async () => {
    const fx = await makeWorkItemFixture({ name: 'EmptySprint' });
    const sprint = await sprintsService.createSprint(fx.projectId, {}, fx.ctx);
    const a = await createTask(fx, 'A');
    await backlogService.assignToSprint(a.id, sprint.id, undefined, fx.ctx);
    expect(await estimationService.rollupForSprint(sprint.id, fx.ctx)).toEqual({
      committed: 0,
      completed: 0,
      remaining: 0,
    });
  });

  it('handles a sprint with no issues at all (the empty-aggregate guard)', async () => {
    const fx = await makeWorkItemFixture({ name: 'ZeroSprint' });
    const sprint = await sprintsService.createSprint(fx.projectId, {}, fx.ctx);
    expect(await estimationService.rollupForSprint(sprint.id, fx.ctx)).toEqual({
      committed: 0,
      completed: 0,
      remaining: 0,
    });
  });

  it('sums the TIME estimate when the statistic is switched to time_estimate', async () => {
    const fx = await makeWorkItemFixture({ name: 'TimeStat' });
    await estimationService.updateEstimationConfig(
      fx.projectId,
      { estimationStatistic: 'time_estimate' },
      fx.ctx,
    );
    const sprint = await sprintsService.createSprint(fx.projectId, {}, fx.ctx);
    const a = await createTask(fx, 'A');
    const b = await createTask(fx, 'B');
    await adminDb.workItem.update({ where: { id: a.id }, data: { estimateMinutes: 60 } });
    await adminDb.workItem.update({ where: { id: b.id }, data: { estimateMinutes: 30 } });
    await estimationService.setEstimate(a.id, 99, fx.ctx); // story points ignored under time stat
    for (const i of [a, b]) await backlogService.assignToSprint(i.id, sprint.id, undefined, fx.ctx);
    await markDone(b.id);

    expect(await estimationService.rollupForSprint(sprint.id, fx.ctx)).toEqual({
      committed: 90,
      completed: 30,
      remaining: 60,
    });
  });

  it('counts issues when the statistic is switched to issue_count', async () => {
    const fx = await makeWorkItemFixture({ name: 'CountStat' });
    await estimationService.updateEstimationConfig(
      fx.projectId,
      { estimationStatistic: 'issue_count' },
      fx.ctx,
    );
    const sprint = await sprintsService.createSprint(fx.projectId, {}, fx.ctx);
    const a = await createTask(fx, 'A');
    const b = await createTask(fx, 'B');
    for (const i of [a, b]) await backlogService.assignToSprint(i.id, sprint.id, undefined, fx.ctx);
    await markDone(a.id);
    expect(await estimationService.rollupForSprint(sprint.id, fx.ctx)).toEqual({
      committed: 2,
      completed: 1,
      remaining: 1,
    });
  });

  it('404s an unknown / cross-workspace sprint', async () => {
    const fx = await makeWorkItemFixture({ name: 'SprintWS' });
    const other = await makeWorkItemFixture({ name: 'SprintOther', identifier: 'OTH3' });
    const sprint = await sprintsService.createSprint(fx.projectId, {}, fx.ctx);
    await expect(estimationService.rollupForSprint(sprint.id, other.ctx)).rejects.toBeInstanceOf(
      SprintNotFoundError,
    );
  });
});

describe('estimationService.rollupForParent (recursive subtree — finding #57)', () => {
  it('sums story points over the whole subtree (a grandchild rolls into the epic)', async () => {
    const fx = await makeWorkItemFixture({ name: 'Tree' });
    const epic = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'epic', title: 'Epic' },
      fx.ctx,
    );
    const story = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'story', title: 'Story', parentId: epic.id },
      fx.ctx,
    );
    const task = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'task', title: 'Task', parentId: story.id },
      fx.ctx,
    );
    await estimationService.setEstimate(story.id, 5, fx.ctx);
    await estimationService.setEstimate(task.id, 3, fx.ctx); // a grandchild of the epic
    await estimationService.setEstimate(epic.id, 99, fx.ctx); // the epic's OWN estimate is excluded

    expect(await estimationService.rollupForParent(epic.id, fx.ctx)).toEqual({ total: 8 });
  });

  it('returns {total:0} for a parent with no children (the empty-subtree guard)', async () => {
    const fx = await makeWorkItemFixture({ name: 'Leaf' });
    const epic = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'epic', title: 'Epic' },
      fx.ctx,
    );
    expect(await estimationService.rollupForParent(epic.id, fx.ctx)).toEqual({ total: 0 });
  });

  it('counts subtree issues when the statistic is issue_count', async () => {
    const fx = await makeWorkItemFixture({ name: 'TreeCount' });
    await estimationService.updateEstimationConfig(
      fx.projectId,
      { estimationStatistic: 'issue_count' },
      fx.ctx,
    );
    const epic = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'epic', title: 'Epic' },
      fx.ctx,
    );
    const story = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'story', title: 'Story', parentId: epic.id },
      fx.ctx,
    );
    await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'task', title: 'Task', parentId: story.id },
      fx.ctx,
    );
    expect(await estimationService.rollupForParent(epic.id, fx.ctx)).toEqual({ total: 2 });
  });

  it('404s an unknown / cross-workspace parent', async () => {
    const fx = await makeWorkItemFixture({ name: 'ParentWS' });
    const other = await makeWorkItemFixture({ name: 'ParentOther', identifier: 'OTH4' });
    const epic = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'epic', title: 'Epic' },
      fx.ctx,
    );
    await expect(estimationService.rollupForParent(epic.id, other.ctx)).rejects.toBeInstanceOf(
      WorkItemNotFoundError,
    );
  });
});
