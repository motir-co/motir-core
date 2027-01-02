import type { Prisma, Release } from '@/generated/prisma/client';
import type { ReleaseCardsReviewDto, ReleaseReviewCardDto } from '@/lib/dto/releases';
import type { UpdateWorkItemInput, WorkItemDto } from '@/lib/dto/workItems';
import type { WorkflowStatusDto } from '@/lib/dto/workflows';
import { sendEvent } from '@/lib/jobs/sendEvent';
import { toCardReleaseDto } from '@/lib/mappers/releaseMappers';
import {
  ReleaseCardDoneError,
  ReleaseDateInvalidError,
  ReleaseMoveUnconfirmedError,
  ReleaseNotFoundError,
  ReleaseNotOpenError,
} from '@/lib/releases/errors';
import {
  parentsFollowingToToDo,
  setsForRelease,
  todoStatusKey,
  type PlacedCard,
  type ReleaseCardSets,
} from '@/lib/releases/releaseCards';
import { dateOf, isDayOver, isReleaseOpen } from '@/lib/releases/releaseDay';
import { approvalGateRepository } from '@/lib/repositories/approvalGateRepository';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { releaseRepository } from '@/lib/repositories/releaseRepository';
import { workItemDeliveryRepository } from '@/lib/repositories/workItemDeliveryRepository';
import {
  workItemRepository,
  type WorkItemReleaseScopeRow,
} from '@/lib/repositories/workItemRepository';
import { withdrawMergeQuestion } from '@/lib/services/gateSetFor';
import { readPlanHoldWithin } from '@/lib/services/planTargetLockService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { recordReleaseChanges, RELEASE_SAVE_BUDGET } from '@/lib/services/releaseCardWrites';
import { assertLive, browsableProjectId, type Keyed } from '@/lib/services/releaseService';
import { workflowsService } from '@/lib/services/workflowsService';
import { workItemsService } from '@/lib/services/workItemsService';
import { WorkItemNotFoundError } from '@/lib/workItems/errors';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { deferUntilCommit } from '@/lib/workspaces/afterCommit';
import { withWorkspaceContext, type WorkspaceContext } from '@/lib/workspaces/context';

/**
 * A card's RELEASE (Story MOTIR-7139 · MOTIR-13913): one review that says what putting cards
 * into a release, or taking them out, would do, and one save that does it. Every way in,
 * a person's or an agent's, calls these two.
 *
 * ── The save trusts nothing the review said ──────────────────────────────────
 * It works the same lists out again under its locks. The ids the person confirmed are only
 * compared with the result, so a card that started in the meantime refuses the save.
 *
 * ── The locks ────────────────────────────────────────────────────────────────
 * ⚠️ THE PROJECT'S ROW FIRST, as every release write, so the release cannot be deleted,
 * re-dated or released while cards are being added to it, and no card can be created.
 * Then the waiting approvals, then the cards, each in id order: the order
 * `applyStatusTransition` takes them in, so the two cannot block each other for good.
 */

/** A release's id, or `null` to take the cards out of theirs. */
type ReleaseTarget = { releaseId: string | null };

interface ReviewInput extends Keyed {
  cardIds: readonly string[];
  /** Also the date of a release that is not saved yet. */
  release: ReleaseTarget | { releaseDate: string };
}

interface SaveInput extends Keyed {
  cardIds: readonly string[];
  releaseId: string | null;
  /** Skip picked cards that are done instead of refusing the save. */
  skipDone?: boolean;
  /** The cards the person was told would go back to To Do. */
  confirmedCardIds?: readonly string[];
  /** The same by key, as an agent or a script names them. */
  confirmedCardKeys?: readonly string[];
}

/** One card's release, sent together with its other fields (MOTIR-13919). */
interface UpdateCardInput {
  workItemId: string;
  /** The version of a release of the card's project, or null to clear the card's. */
  releaseVersion: string | null;
  confirmToDoKeys?: readonly string[];
  /** The other fields, as `workItemsService.updateWorkItem` takes them. */
  patch: UpdateWorkItemInput;
  expectedUpdatedAt?: string;
  ctx: ServiceContext;
}

const byVersion = new Intl.Collator('en', { numeric: true });

/** The open release with the earliest date, and the lower version on a shared day. */
function nextOpenRelease(releases: readonly Release[]): Release | null {
  const open = releases.filter((release) => isReleaseOpen(release));
  open.sort(
    (a, b) =>
      a.releaseDate.getTime() - b.releaseDate.getTime() || byVersion.compare(a.version, b.version),
  );
  return open[0] ?? null;
}

function notOpen(releases: readonly Release[]): ReleaseNotOpenError {
  const next = nextOpenRelease(releases);
  return new ReleaseNotOpenError(next && toCardReleaseDto(next));
}

type Target = Release | 'new' | null;

function targetOf(asked: ReviewInput['release'], releases: readonly Release[]): Target {
  if ('releaseDate' in asked) {
    const date = dateOf(asked.releaseDate);
    if (!date) throw new ReleaseDateInvalidError();
    if (isDayOver(date)) throw notOpen(releases);
    return 'new';
  }
  if (asked.releaseId === null) return null;
  const release = releases.find((r) => r.id === asked.releaseId);
  if (!release) throw new ReleaseNotFoundError(asked.releaseId);
  return release;
}

/** What one read of the project says the change would do. */
interface Plan {
  sets: ReleaseCardSets<WorkItemReleaseScopeRow>;
  review: ReleaseCardsReviewDto;
  statuses: WorkflowStatusDto[];
  target: Target;
  releaseById: ReadonlyMap<string, Release>;
}

interface At {
  projectId: string;
  ctx: WorkspaceContext;
  tx: Prisma.TransactionClient;
}

async function planChange(
  at: At,
  cardIds: readonly string[],
  asked: ReviewInput['release'],
): Promise<Plan> {
  const { projectId, ctx, tx } = at;
  const releases = await releaseRepository.listByProject(projectId, ctx.workspaceId, tx);
  const releaseById = new Map(releases.map((r) => [r.id, r]));
  const target = targetOf(asked, releases);

  const pickedIds = new Set(cardIds);
  const cards = await workItemRepository.findReleaseScope(
    [...pickedIds],
    projectId,
    ctx.workspaceId,
    tx,
  );
  const found = new Set(cards.map((card) => card.id));
  for (const id of pickedIds) if (!found.has(id)) throw new WorkItemNotFoundError(id);
  if (target !== null && target !== 'new' && !isReleaseOpen(target)) throw notOpen(releases);

  const statuses = await workflowsService.listStatusesByProject(projectId, ctx.workspaceId, tx);
  const sets = setsForRelease({
    cards,
    pickedIds,
    target: target === null || target === 'new' ? target : { releaseId: target.id },
    statuses,
  });
  const review: ReleaseCardsReviewDto = {
    added: sets.added.map(toReviewCard),
    skippedDone: sets.skippedDone.map(toReviewCard),
    leaving: sets.leaving.map((placed) => ({
      ...toReviewCard(placed),
      // The card's release is one of its project's, which is the list just read.
      release: toCardReleaseDto(releaseById.get(placed.card.releaseId!)!),
    })),
    keepsStatus: sets.keepsStatus.map(toReviewCard),
    movesToToDo: sets.movesToToDo.map(toReviewCard),
    parentsToToDo: await parentsToToDo(at, sets, statuses),
    unchanged: sets.unchanged.map(toReviewCard),
    cleared: sets.cleared.map(toReviewCard),
  };
  return { sets, review, statuses, target, releaseById };
}

function toReviewCard({
  card,
  pickedParentId,
}: PlacedCard<
  Pick<WorkItemReleaseScopeRow, 'id' | 'identifier' | 'title' | 'kind' | 'status'>
>): ReleaseReviewCardDto {
  return {
    id: card.id,
    key: card.identifier,
    title: card.title,
    kind: card.kind,
    status: card.status,
    pickedParentId,
  };
}

/** The parents that will follow the moved cards, in a project whose parents follow. */
async function parentsToToDo(
  { projectId, ctx, tx }: At,
  sets: ReleaseCardSets<WorkItemReleaseScopeRow>,
  statuses: WorkflowStatusDto[],
): Promise<ReleaseReviewCardDto[]> {
  const movedIds = sets.movesToToDo.map(({ card }) => card.id);
  if (movedIds.length === 0) return [];
  const automation = await projectRepository.findStatusAutomation(projectId, tx);
  if (!automation?.autoRollupParentStatus) return [];

  const above = await workItemRepository.findAncestorIdsForItems(movedIds, ctx.workspaceId, tx);
  const parentIds = [...new Set([...above.values()].flat())];
  const parents = await workItemRepository.findByIdsInWorkspace(parentIds, ctx.workspaceId, tx);
  const children = await workItemRepository.findChildrenForItems(parentIds, ctx.workspaceId, tx);
  const held = new Set<string>();
  for (const parent of parents) if (await readPlanHoldWithin(parent, tx)) held.add(parent.id);

  const following = new Set(
    parentsFollowingToToDo(
      movedIds,
      parents.map((parent) => ({
        id: parent.id,
        parentId: parent.parentId,
        status: parent.status,
        obsolescence: parent.obsolescence,
        planHeld: held.has(parent.id),
        children: children
          .filter((child) => child.parentId === parent.id)
          .map((child) => ({ id: child.childId, status: child.childStatus })),
      })),
      statuses,
    ),
  );
  const pickedParentOf = new Map(
    Object.values(sets)
      .flat()
      .flatMap((entry) =>
        'card' in entry ? [[entry.card.id, entry.pickedParentId] as const] : [],
      ),
  );
  return parents
    .filter((parent) => following.has(parent.id))
    .sort((a, b) => a.key - b.key)
    .map((parent) =>
      toReviewCard({ card: parent, pickedParentId: pickedParentOf.get(parent.id) ?? null }),
    );
}

/**
 * The cards whose approval of a pull request stands for one of `cardIds` too: a parent whose
 * own open pull request its children ride, and every card an open pull request of theirs
 * also delivers. An epic is never merged for its children, so the walk up stops below it.
 */
async function cardsDeliveredTogether(
  cardIds: readonly string[],
  { ctx, tx }: At,
): Promise<string[]> {
  const above = await workItemRepository.findAncestorIdsForItems([...cardIds], ctx.workspaceId, tx);
  const ancestors = await workItemRepository.findByIdsInWorkspace(
    [...new Set([...above.values()].flat())],
    ctx.workspaceId,
    tx,
  );
  const carriers = await workItemDeliveryRepository.findIdsWithOwnOpenPullRequest(
    ancestors.filter((a) => a.kind !== 'epic').map((a) => a.id),
    tx,
  );
  const sharing = await workItemDeliveryRepository.findIdsSharingOpenPullRequest(
    [...cardIds, ...carriers],
    tx,
  );
  return [...new Set([...carriers, ...sharing])];
}

/** Lock what the change can touch, again if the tree grew while the locks were awaited. */
async function planUnderLocks(
  at: At,
  cardIds: readonly string[],
  asked: ReleaseTarget,
): Promise<Plan> {
  const locked = new Set<string>();
  for (;;) {
    const plan = await planChange(at, cardIds, asked);
    const changing = [...plan.sets.added, ...plan.sets.cleared].map(({ card }) => card.id);
    const moving = plan.sets.movesToToDo.map(({ card }) => card.id);
    const needed = new Set([...changing, ...(await cardsDeliveredTogether(moving, at))]);
    if ([...needed].every((id) => locked.has(id))) return plan;
    for (const id of needed) locked.add(id);
    await approvalGateRepository.lockAwaitingByWorkItems([...locked], at.tx);
    await workItemRepository.lockByIds([...locked], at.tx);
  }
}

/** Store the four fields and the History entries of every card that changes its release. */
async function storeRelease(plan: Plan, at: At): Promise<void> {
  const { sets, statuses, target, releaseById } = plan;
  const { ctx, tx } = at;
  const to = target === null || target === 'new' ? null : target;
  const changed = [...sets.added, ...sets.cleared];
  const hold = to ? await cardsToHold(sets, statuses, tx) : new Set<string>();
  const now = new Date();

  // One write per set of equal values: a picked parent's cards, held or not.
  const groups = new Map<string, { with: string | null; hold: boolean; ids: string[] }>();
  for (const { card, pickedParentId } of changed) {
    const held = hold.has(card.id);
    const key = `${pickedParentId}:${held}`;
    const group = groups.get(key) ?? { with: to && pickedParentId, hold: held, ids: [] };
    group.ids.push(card.id);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    await workItemRepository.updateReleaseByIds(
      group.ids,
      {
        releaseId: to?.id ?? null,
        releaseAddedByPerson: to !== null,
        releaseAddedWithId: group.with,
        ...(group.hold ? { releaseHeldSince: now } : {}),
      },
      tx,
    );
  }
  await recordReleaseChanges(
    changed.map(({ card, pickedParentId }) => ({
      workItemId: card.id,
      from: (card.releaseId && releaseById.get(card.releaseId)?.version) ?? null,
      to: to?.version ?? null,
      addedWithId: to ? pickedParentId : card.releaseAddedWithId,
    })),
    ctx.userId,
    tx,
  );
}

/**
 * The cards whose hold starts now: those that go back to To Do, and those already there or
 * at another to-do status with an open pull request of their own. A card that is held keeps
 * the time it had, and a parent is never held: it follows its children.
 */
async function cardsToHold(
  sets: ReleaseCardSets<WorkItemReleaseScopeRow>,
  statuses: WorkflowStatusDto[],
  tx: Prisma.TransactionClient,
): Promise<Set<string>> {
  const categoryOf = new Map(statuses.map((s) => [s.key, s.category]));
  const moved = new Set(sets.movesToToDo.map(({ card }) => card.id));
  const waiting = sets.added
    .map(({ card }) => card)
    .filter((c) => c.releaseId === null && categoryOf.get(c.status) === 'todo');
  const withPullRequest = await workItemDeliveryRepository.findIdsWithOwnOpenPullRequest(
    waiting.filter((c) => !c.hasChildren).map((c) => c.id),
    tx,
  );
  const held = new Set(
    sets.added.filter(({ card }) => card.releaseHeldSince !== null).map(({ card }) => card.id),
  );
  return new Set([...moved, ...withPullRequest].filter((id) => !held.has(id)));
}

/** Send the started cards back to To Do, and withdraw what was being asked about them. */
async function moveToToDo(plan: Plan, at: At): Promise<void> {
  const { ctx, tx } = at;
  const ids = plan.sets.movesToToDo.map(({ card }) => card.id);
  const todo = todoStatusKey(plan.statuses);
  if (ids.length === 0 || todo === null) return;

  const moved = new Set(ids);
  const others = (await cardsDeliveredTogether(ids, at)).filter((id) => !moved.has(id));
  for (const id of ids) {
    const { transition } = await workItemsService.applyStatusTransition(id, todo, ctx, tx, {
      system: true,
    });
    // A system move takes back the merge question alone.
    await approvalGateRepository.supersedeAllAwaitingByWorkItem(id, 'pulled_back', tx);
    if (transition) announce({ workItemId: id, ...transition }, ctx);
  }
  for (const card of await workItemRepository.findByIdsInWorkspace(others, ctx.workspaceId, tx)) {
    await withdrawMergeQuestion(card, tx);
  }
}

/** Announce one move as any status change is, once everything is stored. */
function announce(
  move: { workItemId: string; fromStatusKey: string; toStatusKey: string; revisionId: string },
  ctx: WorkspaceContext,
): void {
  const deferred = deferUntilCommit(async () => {
    await sendEvent('work-item/transitioned', {
      workspaceId: ctx.workspaceId,
      actorId: ctx.userId,
      ...move,
    });
  });
  if (!deferred) {
    console.warn('[workItemReleaseService] a move was stored outside a transaction scope', move);
  }
}

/** Who may see the project, in which phase, and who may edit its cards: in that order. */
async function assertMayEdit(at: Keyed, projectId: string, tx: Prisma.TransactionClient) {
  await assertLive(projectId, at.key, tx);
  await projectAccessService.assertCanEdit(projectId, at.ctx, tx);
}

async function releaseIdOf(
  version: string,
  projectId: string,
  workspaceId: string,
  tx: Prisma.TransactionClient,
): Promise<string> {
  const releases = await releaseRepository.listByProject(projectId, workspaceId, tx);
  const release = releases.find((r) => r.version === version.trim());
  if (!release) throw new ReleaseNotFoundError(version.trim());
  return release.id;
}

export const workItemReleaseService = {
  /** What the change would do. It saves nothing, and picked done cards do not stop it. */
  async reviewCards({ cardIds, release, ...at }: ReviewInput): Promise<ReleaseCardsReviewDto> {
    return withWorkspaceContext(at.ctx, async (tx) => {
      const projectId = await browsableProjectId(at, tx);
      await assertMayEdit(at, projectId, tx);
      return (await planChange({ projectId, ctx: at.ctx, tx }, cardIds, release)).review;
    });
  },

  /**
   * Put the picked cards and the unfinished cards below them into a release, or take them
   * out of theirs. Everything is stored or nothing is.
   *
   * ⚠️ With a caller's `tx`, that transaction must come from `withWorkspaceContext` with the
   * same `ctx`, and must be given {@link RELEASE_SAVE_BUDGET}: the moves are announced once
   * it commits. `beforeStoring` then runs once every lock is held and nothing is refused.
   */
  async saveCards(
    {
      cardIds,
      releaseId,
      skipDone = false,
      confirmedCardIds = [],
      confirmedCardKeys = [],
      ...keyed
    }: SaveInput,
    tx?: Prisma.TransactionClient,
    beforeStoring?: () => Promise<void>,
  ): Promise<ReleaseCardsReviewDto> {
    const save = async (tx: Prisma.TransactionClient) => {
      const projectId = await browsableProjectId(keyed, tx);
      await projectRepository.lockById(projectId, tx);
      await assertMayEdit(keyed, projectId, tx);
      const at = { projectId, ctx: keyed.ctx, tx };
      const plan = await planUnderLocks(at, cardIds, { releaseId });

      const { pickedDone } = plan.sets;
      if (pickedDone.length > 0 && !(skipDone && pickedDone.length < new Set(cardIds).size)) {
        throw new ReleaseCardDoneError(
          pickedDone.map(({ id, identifier, title }) => ({ id, key: identifier, title })),
        );
      }
      const confirmed = new Set([
        ...confirmedCardIds,
        ...confirmedCardKeys.map((key) => key.trim().toUpperCase()),
      ]);
      if (plan.review.movesToToDo.some(({ id, key }) => !confirmed.has(id) && !confirmed.has(key)))
        throw new ReleaseMoveUnconfirmedError(plan.review);
      await beforeStoring?.();
      await storeRelease(plan, at);
      await moveToToDo(plan, at);
      return plan.review;
    };
    return tx ? save(tx) : withWorkspaceContext(keyed.ctx, save, RELEASE_SAVE_BUDGET);
  },

  /**
   * Set or clear one card's release together with its other fields: what an agent and a
   * script do through the card update. Saved together, or nothing is.
   */
  async updateCard({
    workItemId,
    releaseVersion,
    confirmToDoKeys = [],
    patch,
    expectedUpdatedAt,
    ctx,
  }: UpdateCardInput): Promise<{ card: WorkItemDto; change: ReleaseCardsReviewDto }> {
    let change: ReleaseCardsReviewDto | undefined;
    const card = await workItemsService.updateWorkItem(workItemId, patch, ctx, {
      ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
      saveFirst: {
        budget: RELEASE_SAVE_BUDGET,
        run: async ({ projectId, projectKey: key }, assertStillAsRead, tx) => {
          // Before the version is looked up, so that it still names that release below.
          await projectRepository.lockById(projectId, tx);
          await assertLive(projectId, key, tx);
          const releaseId =
            releaseVersion === null
              ? null
              : await releaseIdOf(releaseVersion, projectId, ctx.workspaceId, tx);
          change = await workItemReleaseService.saveCards(
            { key, ctx, cardIds: [workItemId], releaseId, confirmedCardKeys: confirmToDoKeys },
            tx,
            assertStillAsRead,
          );
        },
      },
    });
    return { card, change: change! };
  },
};
