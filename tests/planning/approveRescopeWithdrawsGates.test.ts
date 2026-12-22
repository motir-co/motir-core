import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { buildScope } from '@/lib/planChange/scope';
import { openTestSession } from '../helpers/planSession';
import { shaFor } from '../helpers/commitShaFixtures';
import { ensureWorkWaitsOn } from '@/tests/helpers/designWaits';

// APPROVING A PLAN THAT RE-SCOPES A WORK ITEM WITHDRAWS ITS OPEN QUESTIONS
// (Bug MOTIR-13135). Real Postgres, the real plan doors.
//
// The production shape: MOTIR-9815 was In Review with an awaiting `design_result` gate;
// a plan rewrote its title and body and made it wait on a new design. The approve moved
// it to Blocked and left the gate asking about the replaced design, a question that could
// not be approved (no `blocked → done` edge) and, at In Progress, one that could close the
// card as Done on the old design.

const store = new Map<string, { contentType: string; size: number }>();

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/jobs/sendEvent', () => ({ sendEvent: async () => {} }));
vi.mock('@/lib/blob/uploader', () => ({
  putAttachment: vi.fn(),
  putPrivateAttachment: vi.fn(),
  signedDownloadUrl: vi.fn(),
  deleteAttachmentBlob: vi.fn(),
  headPrivateBlob: vi.fn(async (pathname: string) => store.get(pathname) ?? null),
  mintPrivateUploadToken: vi.fn(async (pathname: string) => `token-for:${pathname}`),
}));

const { designEvidenceService, designPrefix } =
  await import('@/lib/services/designEvidenceService');
const { approvalGatesService } = await import('@/lib/services/approvalGatesService');
const { workItemsService } = await import('@/lib/services/workItemsService');
const { plansService } = await import('@/lib/services/plansService');

const DB_TEST_TIMEOUT_MS = 30_000;

let fx: WorkItemFixture;
let seq = 0;

beforeEach(async () => {
  store.clear();
  await truncateAuthTables();
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "approval_gate" RESTART IDENTITY CASCADE');
  fx = await makeWorkItemFixture();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** A design card walked to In Review with a published design and its awaiting gate. */
async function designInReview() {
  const story = await workItemsService.createWorkItem(
    { projectId: fx.projectId, kind: 'story', title: `A design question ${++seq}` },
    fx.ctx,
  );
  const card = await workItemsService.createWorkItem(
    {
      projectId: fx.projectId,
      kind: 'subtask',
      parentId: story.id,
      title: `Draw the frame ${seq}`,
    },
    fx.ctx,
  );
  await workItemsService.updateStatus(card.id, 'in_progress', fx.ctx);
  await workItemsService.updateStatus(card.id, 'in_review', fx.ctx);
  const publish = async (label: string) => {
    const pathname = `${designPrefix(fx.workspaceId, card.id)}${label}.mock.html`;
    store.set(pathname, { contentType: 'text/html', size: 2048 });
    const note = `${designPrefix(fx.workspaceId, card.id)}${label}.design-notes.md`;
    store.set(note, { contentType: 'text/markdown', size: 512 });
    await ensureWorkWaitsOn(card.id, fx);
    return designEvidenceService.recordFromPathnames(
      {
        workItemId: card.id,
        assets: [
          { kind: 'mock', sourcePath: `design/work-items/${label}.mock.html`, pathname },
          { kind: 'note_file', sourcePath: 'design/work-items/design-notes.md', pathname: note },
        ],
        commitSha: shaFor(label),
      },
      fx.ctx,
    );
  };
  await publish('first');
  return { card, publish };
}

async function openBlocker() {
  const story = await workItemsService.createWorkItem(
    { projectId: fx.projectId, kind: 'story', title: `Other story ${++seq}` },
    fx.ctx,
  );
  return workItemsService.createWorkItem(
    { projectId: fx.projectId, kind: 'subtask', parentId: story.id, title: `New design ${seq}` },
    fx.ctx,
  );
}

/** A plan a planning CONVERSATION anchored at another card produced — it parks nothing,
 *  which is how MOTIR-9815 reached the approve still holding its question. */
async function plannedModify(workItemId: string, patch: Record<string, unknown>) {
  const anchor = await workItemsService.createWorkItem(
    { projectId: fx.projectId, kind: 'task', title: `Anchor ${++seq}` },
    fx.ctx,
  );
  const session = await openTestSession(
    {
      userId: fx.ownerId,
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      project: fx.project,
    },
    buildScope([anchor.identifier]),
  );
  const plan = await plansService.createPlan(
    fx.projectId,
    { title: 'Re-plan', session: { sessionId: session.id } },
    fx.ctx,
  );
  await plansService.addProposals(plan.id, [{ op: 'modify', workItemId, patch }], fx.ctx);
  await plansService.markPlanned(plan.id, fx.ctx);
  return plan.id;
}

const gatesOf = (workItemId: string, kind = 'design_result') =>
  adminDb.approvalGate.findMany({
    where: { workItemId, kind: kind as 'design_result' },
    orderBy: { createdAt: 'asc' },
  });
const statusOf = async (id: string) =>
  (await adminDb.workItem.findUniqueOrThrow({ where: { id } })).status;
const waitingOnYou = async () =>
  (await approvalGatesService.listAwaitingMe({ ...fx.ctx, projectId: fx.projectId })).items.map(
    (row) => row.workItem?.id ?? '',
  );

describe('a re-scope withdraws the design question', () => {
  it(
    'lands on Blocked: the gate is superseded `replanned` and leaves Waiting on you',
    { timeout: DB_TEST_TIMEOUT_MS },
    async () => {
      const { card } = await designInReview();
      const blocker = await openBlocker();
      expect(await waitingOnYou()).toContain(card.id);

      const planId = await plannedModify(card.id, {
        descriptionMd: 'Draw the app’s own surface instead.',
        blockedByAdd: [blocker.id],
      });
      await plansService.approvePlan(planId, fx.ctx);

      expect(await statusOf(card.id)).toBe('blocked');
      expect(await gatesOf(card.id)).toEqual([
        expect.objectContaining({ state: 'superseded', supersededCause: 'replanned' }),
      ]);
      expect(await waitingOnYou()).not.toContain(card.id);
    },
  );

  it(
    'lands on To Do: withdrawn too, and moving forward again does not re-ask the old design',
    { timeout: DB_TEST_TIMEOUT_MS },
    async () => {
      const { card } = await designInReview();

      const planId = await plannedModify(card.id, { title: 'Draw the other frame' });
      await plansService.approvePlan(planId, fx.ctx);

      expect(await statusOf(card.id)).toBe('todo');
      expect(await gatesOf(card.id)).toEqual([
        expect.objectContaining({ state: 'superseded', supersededCause: 'replanned' }),
      ]);

      // The old design is still the card's current result. Walking the card back to
      // review must not raise a question about it.
      await workItemsService.updateStatus(card.id, 'in_progress', fx.ctx);
      await workItemsService.updateStatus(card.id, 'in_review', fx.ctx);
      expect((await gatesOf(card.id)).filter((g) => g.state === 'awaiting')).toHaveLength(0);
    },
  );

  it(
    'a design published after the re-scope is asked as new',
    { timeout: DB_TEST_TIMEOUT_MS },
    async () => {
      const { card, publish } = await designInReview();
      const planId = await plannedModify(card.id, { title: 'Draw the other frame' });
      await plansService.approvePlan(planId, fx.ctx);
      await workItemsService.updateStatus(card.id, 'in_progress', fx.ctx);
      await workItemsService.updateStatus(card.id, 'in_review', fx.ctx);

      await publish('second');

      const gates = await gatesOf(card.id);
      expect(gates.filter((g) => g.state === 'awaiting')).toHaveLength(1);
      expect(gates.filter((g) => g.state === 'superseded')).toHaveLength(1);
    },
  );

  it('a gate already decided is untouched', { timeout: DB_TEST_TIMEOUT_MS }, async () => {
    const { card } = await designInReview();
    const [gate] = await gatesOf(card.id);
    await adminDb.approvalGate.update({
      where: { id: gate!.id },
      data: { state: 'approved', decidedAt: new Date() },
    });

    const planId = await plannedModify(card.id, { title: 'Draw the other frame' });
    await plansService.approvePlan(planId, fx.ctx);

    expect(await gatesOf(card.id)).toEqual([expect.objectContaining({ state: 'approved' })]);
  });
});

describe('a patch that does not re-scope leaves the question', () => {
  it(
    'type, size, priority and a mark-free edge change keep an open gate as it was',
    { timeout: DB_TEST_TIMEOUT_MS },
    async () => {
      const { card } = await designInReview();

      const planId = await plannedModify(card.id, { priority: 'high', storyPoints: 5 });
      await plansService.approvePlan(planId, fx.ctx);

      expect(await gatesOf(card.id)).toEqual([expect.objectContaining({ state: 'awaiting' })]);
    },
  );
});
