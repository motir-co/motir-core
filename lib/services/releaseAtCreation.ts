import type { Prisma } from '@/generated/prisma/client';
import type { CreateWorkItemInput } from '@/lib/dto/workItems';
import { ReleaseNotFoundError } from '@/lib/releases/errors';
import { isReleaseOpen } from '@/lib/releases/releaseDay';
import { importedIssueRepository } from '@/lib/repositories/importedIssueRepository';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { releaseRepository } from '@/lib/repositories/releaseRepository';
import {
  workItemRepository,
  type WorkItemReleaseScopeRow,
} from '@/lib/repositories/workItemRepository';
import { recordReleaseChanges } from '@/lib/services/releaseCardWrites';
import { workflowsService } from '@/lib/services/workflowsService';

/**
 * The release a NEW card starts in (Story MOTIR-7139 · MOTIR-13920): the open release of the
 * card it is created under. One rule for every way a card is created, so they cannot drift
 * apart. It never refuses a creation, and it never changes a card that already existed.
 *
 * ⚠️ THE CALLER HOLDS THE PROJECT'S ROW LOCK, which every release write takes first. The
 * parent read here is then what it still is when the creation commits, so a child cannot be
 * left in a release its parent was just taken out of, or in one that was just deleted.
 */

export interface StartingRelease {
  /** The columns the new card is stored with. */
  fields: { releaseId: string; releaseAddedWithId: string | null; releaseAddedByPerson: boolean };
  /**
   * What the History entry of its creation says. Version and key are stored as TEXT: the
   * release can be renamed and the parent deleted, and the entry must still say it.
   */
  historyCell: { from: null; to: string; addedWith: string | null };
}

type NamedRelease = NonNullable<CreateWorkItemInput['startsInRelease']>;

interface NewCard {
  projectId: string;
  workspaceId: string;
  parentId: string | null;
  /** A release the creation names itself, which wins over the parent's. */
  named?: NamedRelease;
}

export async function startingRelease(
  card: NewCard,
  tx: Prisma.TransactionClient,
): Promise<StartingRelease | null> {
  if (card.named) return startingInNamed(card.named, card, tx);
  if (card.parentId === null) return null;
  const parent = await workItemRepository.findById(card.parentId, tx);
  if (!parent?.releaseId) return null;
  // A developing project's cards answer no release here.
  const [own] = await workItemRepository.findReleasesByIds([parent.id], card.workspaceId, tx);
  if (!own || !isReleaseOpen(own.release)) return null;

  const withId = parent.releaseAddedWithId ?? parent.id;
  const addedWith = withId === parent.id ? parent : await workItemRepository.findById(withId, tx);
  return {
    fields: {
      releaseId: parent.releaseId,
      releaseAddedWithId: withId,
      releaseAddedByPerson: parent.releaseAddedByPerson,
    },
    historyCell: {
      from: null,
      to: own.release.version,
      addedWith: addedWith?.identifier ?? null,
    },
  };
}

async function startingInNamed(
  { releaseId, addedByPerson }: NamedRelease,
  { projectId, workspaceId }: NewCard,
  tx: Prisma.TransactionClient,
): Promise<StartingRelease> {
  const release = await releaseRepository.findById(releaseId, projectId, workspaceId, tx);
  if (!release) throw new ReleaseNotFoundError(releaseId);
  return {
    fields: { releaseId, releaseAddedWithId: null, releaseAddedByPerson: addedByPerson },
    historyCell: { from: null, to: release.version, addedWith: null },
  };
}

interface Placement {
  cardId: string;
  parentId: string;
  /** The import run that is placing the card. */
  runId: string;
  projectId: string;
  workspaceId: string;
  actorId: string;
}

/**
 * An import creates a card first and gives it its parent afterwards, so for a card this run
 * created, getting its parent is when it starts in a release. What the run already placed
 * below it starts there too: the run places a tree in no particular order. A done card takes
 * no release and passes none on.
 */
export async function startPlacedCards(at: Placement, tx: Prisma.TransactionClient): Promise<void> {
  const { projectId, workspaceId } = at;
  await projectRepository.lockById(projectId, tx);
  const start = await startingRelease({ projectId, workspaceId, parentId: at.parentId }, tx);
  if (!start) return;

  const readTree = () =>
    workItemRepository.findReleaseScope([at.cardId], projectId, workspaceId, tx);
  await workItemRepository.lockByIds(
    (await readTree()).map((card) => card.id),
    tx,
  );
  const ids = await cardsThatStart(at, await readTree(), tx);
  await workItemRepository.updateReleaseByIds(ids, start.fields, tx);
  await recordReleaseChanges(
    ids.map((workItemId) => ({
      workItemId,
      from: null,
      to: start.historyCell.to,
      addedWithId: start.fields.releaseAddedWithId,
    })),
    at.actorId,
    tx,
  );
}

async function cardsThatStart(
  at: Placement,
  tree: readonly WorkItemReleaseScopeRow[],
  tx: Prisma.TransactionClient,
): Promise<string[]> {
  const created = await importedIssueRepository.findCreatedInRun(
    at.runId,
    tree.map((card) => card.id),
    at.workspaceId,
    tx,
  );
  const statuses = await workflowsService.listStatusesByProject(at.projectId, at.workspaceId, tx);
  const done = new Set(statuses.filter((s) => s.category === 'done').map((s) => s.key));
  const starts = (card: WorkItemReleaseScopeRow) =>
    created.has(card.id) && card.releaseId === null && !done.has(card.status);

  const root = tree.find((card) => card.id === at.cardId);
  // A card that has a parent was placed already.
  if (!root || root.parentId !== null || !starts(root)) return [];
  const found = [root.id];
  // `found` grows while it is walked, one level after another.
  for (const parentId of found) {
    found.push(...tree.filter((c) => c.parentId === parentId && starts(c)).map((c) => c.id));
  }
  return found;
}
