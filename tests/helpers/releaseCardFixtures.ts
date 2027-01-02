// A live project with cards in chosen statuses, for the suites about a card's release
// (Story MOTIR-7139). A card's state is written straight to the row: how it got there has
// its own suites.
import type { ApprovalGateKind, WorkItem, WorkItemKind } from '@/generated/prisma/client';
import { releaseService } from '@/lib/services/releaseService';
import { workItemReleaseService } from '@/lib/services/workItemReleaseService';
import { createTestWorkItem, makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from './adminDb';

export async function liveProject(identifier = 'ACME') {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  await adminDb.project.update({ where: { id: fx.projectId }, data: { phase: 'live' } });
  return { ...fx, at: { key: fx.projectIdentifier, ctx: fx.ctx } };
}
export type LiveProject = Awaited<ReturnType<typeof liveProject>>;

/** A day far from any test's today. */
export const SOON = '2999-03-01';

export const aRelease = (p: LiveProject, version = '1.0', releaseDate = SOON) =>
  releaseService.createRelease({ ...p.at, input: { version, releaseDate, description: null } });

export async function aCard(
  p: LiveProject,
  kind: WorkItemKind,
  title: string,
  over: Partial<Pick<WorkItem, 'parentId' | 'status' | 'releaseId' | 'releaseHeldSince'>> = {},
): Promise<WorkItem> {
  const { parentId = null, status = 'todo', ...data } = over;
  const { id } = await createTestWorkItem(p, { kind, title, parentId });
  return adminDb.workItem.update({ where: { id }, data: { status, ...data } });
}

export const cardRow = (id: string) => adminDb.workItem.findUniqueOrThrow({ where: { id } });

/** Put cards into a release through the save, with every started card confirmed. */
export async function putInto(p: LiveProject, releaseId: string | null, ...cards: WorkItem[]) {
  const cardIds = cards.map((card) => card.id);
  const review = await workItemReleaseService.reviewCards({
    ...p.at,
    cardIds,
    release: { releaseId },
  });
  return workItemReleaseService.saveCards({
    ...p.at,
    cardIds,
    releaseId,
    confirmedCardIds: review.movesToToDo.map((card) => card.id),
  });
}

export const aGate = (
  p: LiveProject,
  workItemId: string,
  kind: ApprovalGateKind,
  state: 'awaiting' | 'approved' = 'awaiting',
  subjectVersion = 'v1',
) =>
  adminDb.approvalGate.create({
    data: {
      workspaceId: p.workspaceId,
      projectId: p.projectId,
      workItemId,
      kind,
      subjectId: workItemId,
      subjectVersion,
      state,
      ...(state === 'approved'
        ? {
            decidedById: p.ownerId,
            decidedAt: new Date('2026-09-29T10:00:00Z'),
            decidedByLabel: 'Someone',
            decisionSource: 'ui' as const,
            decidedUnderAuthority: 'assignee' as const,
          }
        : {}),
    },
  });
