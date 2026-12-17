import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { plansService } from '@/lib/services/plansService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import type { PlanItemProposedFields } from '@/lib/dto/plans';
import { makeWorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';

// MOTIR-12927 — the hosting target the planner chose rides the proposal, is written onto
// the init card at approve, and is saved on an existing repository by approve (and by
// nothing when the plan is declined). Real doors, real Postgres.

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const CHOICE = {
  repository: 'acme-web',
  target: 'fly',
  useCase: 'mvp',
  size: 'medium',
} as const;

const INIT: PlanItemProposedFields = {
  title: 'Create the acme-web repository',
  kind: 'task',
  subject: 'init',
  initRepositoryName: 'acme-web',
  hostingChoice: CHOICE,
};

const BUILD: PlanItemProposedFields = {
  title: 'Build the app',
  kind: 'task',
  hostingChoice: CHOICE,
};

const hosting = (id: string) =>
  adminDb.projectRepo.findUniqueOrThrow({
    where: { id },
    select: { hostingTarget: true, hostingUseCase: true, hostingSize: true, hostingShape: true },
  });

describe('hostingChoice on an init card', () => {
  it('is stored on the proposal and written onto the card at approve, with no repository yet', async () => {
    const fx = await makeWorkItemFixture();
    const plan = await plansService.createPlan(fx.projectId, { title: 'p' }, fx.ctx);
    await plansService.addProposals(plan.id, [{ op: 'add', proposedFields: INIT }], fx.ctx);
    await plansService.markPlanned(plan.id, fx.ctx);
    await plansService.approvePlan(plan.id, fx.ctx);

    const card = await adminDb.workItem.findFirstOrThrow({
      where: { projectId: fx.projectId, title: INIT.title },
    });
    expect(card.initHosting).toEqual({ target: 'fly', useCase: 'mvp', size: 'medium' });
  });

  it('a card with no choice stores none', async () => {
    const fx = await makeWorkItemFixture();
    const plan = await plansService.createPlan(fx.projectId, { title: 'p' }, fx.ctx);
    const { hostingChoice: _drop, ...bare } = INIT;
    void _drop;
    await plansService.addProposals(plan.id, [{ op: 'add', proposedFields: bare }], fx.ctx);
    await plansService.markPlanned(plan.id, fx.ctx);
    await plansService.approvePlan(plan.id, fx.ctx);
    const card = await adminDb.workItem.findFirstOrThrow({
      where: { projectId: fx.projectId, title: INIT.title },
    });
    expect(card.initHosting).toBeNull();
  });

  it('refuses a malformed choice at the append and stores nothing', async () => {
    const fx = await makeWorkItemFixture();
    const plan = await plansService.createPlan(fx.projectId, { title: 'p' }, fx.ctx);
    await expect(
      plansService.addProposals(
        plan.id,
        [
          {
            op: 'add',
            proposedFields: { ...INIT, hostingChoice: { ...CHOICE, target: 'heroku' } },
          },
        ],
        fx.ctx,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PROPOSAL' });
    expect(await adminDb.planItem.count({ where: { planId: plan.id } })).toBe(0);
  });
});

describe('hostingChoice on a repository that already exists with no target', () => {
  async function setup() {
    const fx = await makeWorkItemFixture();
    const row = await projectRepoSetService.addRow(
      fx.projectId,
      { role: 'web', name: 'acme-web' },
      fx.ctx,
    );
    const plan = await plansService.createPlan(fx.projectId, { title: 'p' }, fx.ctx);
    await plansService.addProposals(plan.id, [{ op: 'add', proposedFields: BUILD }], fx.ctx);
    await plansService.markPlanned(plan.id, fx.ctx);
    return { fx, row, plan };
  }

  it('approving the plan saves the chosen target, use case and size on it', async () => {
    const { fx, row, plan } = await setup();
    await plansService.approvePlan(plan.id, fx.ctx);
    expect(await hosting(row.id)).toEqual({
      hostingTarget: 'fly',
      hostingUseCase: 'mvp',
      hostingSize: 'medium',
      hostingShape: null,
    });
    // Not an init card: nothing is stored on the card.
    const card = await adminDb.workItem.findFirstOrThrow({
      where: { projectId: fx.projectId, title: BUILD.title },
    });
    expect(card.initHosting).toBeNull();
  });

  it('declining the plan saves nothing', async () => {
    const { fx, row, plan } = await setup();
    await plansService.declinePlan(plan.id, fx.ctx);
    expect((await hosting(row.id)).hostingTarget).toBeNull();
  });
});
