import type { Prisma, Release } from '@/generated/prisma/client';
import type {
  CreateReleaseTrainInput,
  ReleaseTrainDto,
  UpdateReleaseTrainInput,
} from '@/lib/dto/releaseTrains';
import { toReleaseTrainDto } from '@/lib/mappers/releaseTrainMappers';
import { uniqueViolationConstraints } from '@/lib/prisma/uniqueViolation';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import {
  ProjectNotLiveError,
  ReleaseTrainArchiveBlockedError,
  ReleaseTrainDuplicateReleaseDateError,
  ReleaseTrainNotFoundError,
  ReleaseTrainRepositoryTakenError,
} from '@/lib/releaseTrains/errors';
import { readRepositories, readTrainDraft, type TrainDraft } from '@/lib/releaseTrains/input';
import {
  UPCOMING_RELEASES,
  assertDistinctCalendarVersions,
  assertNotGoneOut,
  dateOf,
  dayOf,
  upcomingReleases,
  versionFor,
  type DatedRelease,
} from '@/lib/releaseTrains/schedule';
import { upcomingReleaseDate } from '@/lib/releaseTrains/upcomingReleaseDate';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { releaseRepository } from '@/lib/repositories/releaseRepository';
import {
  releaseTrainRepository,
  type ReleaseTrainWithCalendar,
} from '@/lib/repositories/releaseTrainRepository';
import {
  withWorkspaceContext,
  withWorkspaceServiceContext,
  type WorkspaceContext,
} from '@/lib/workspaces/context';

/**
 * A live project's RELEASE TRAINS (Story MOTIR-7138 · MOTIR-13852): the one place they
 * are read and changed. A release is a version on a date; nothing here touches a
 * repository, a build, a flag or a card, and nothing here marks a release gone out.
 *
 * ⚠️ WHO MAY CALL IS THE CALLER'S GATE. The trains API and the settings room check
 * `project:browse` and `project:administer` before they call; the hourly job and the
 * release switch-on have no actor to check.
 *
 * ── Locks ────────────────────────────────────────────────────────────────────
 * A create and an edit take the PROJECT row first, as `setProjectPhase` does: a train is
 * never stored on a project that is being sent back to developing, and two writes that
 * want one repository are ruled on one after the other. Every write of a stored train
 * then takes the TRAIN row before it reads the releases its answer comes from, and a
 * writer that marks a release gone out must take it too: an edit deletes by id. The
 * schema's unique keys stand behind both, for a writer that takes neither lock.
 */

interface Keyed {
  key: string;
  ctx: WorkspaceContext;
}
interface OneTrain extends Keyed {
  trainId: string;
}

const planned = (release: Release) => release.stage === 'planned';
const dated = ({ releaseDate, version }: Release): DatedRelease => ({
  releaseDate: dayOf(releaseDate),
  version,
});
const goneOut = (train: ReleaseTrainWithCalendar) =>
  train.releases.filter((release) => !planned(release)).map(dated);

const draftOf = (train: ReleaseTrainWithCalendar): TrainDraft => ({
  name: train.name,
  cadence: train.cadence,
  cadenceWeeks: train.cadenceIntervalWeeks,
  nextReleaseDate: dayOf(train.nextReleaseDate),
  timezone: train.timezone,
  versionScheme: train.versionScheme,
  version: train.versionLabel,
});

const columnsOf = (draft: TrainDraft) => ({
  name: draft.name,
  cadence: draft.cadence,
  cadenceIntervalWeeks: draft.cadenceWeeks,
  nextReleaseDate: dateOf(draft.nextReleaseDate),
  timezone: draft.timezone,
  versionScheme: draft.versionScheme,
  versionLabel: draft.version,
});

/** The project behind the key, refused unless it is live. `lock` holds its row. */
async function liveProject(
  { key, ctx }: Keyed,
  tx: Prisma.TransactionClient,
  { lock }: { lock: boolean },
): Promise<string> {
  const project = await projectRepository.findByIdentifier(
    ctx.workspaceId,
    key.trim().toUpperCase(),
    tx,
  );
  if (!project) throw new ProjectNotFoundError(key);
  if (lock) await projectRepository.lockById(project.id, tx);
  const row = await projectRepository.findPhase(project.id, tx);
  if (row?.phase !== 'live') throw new ProjectNotLiveError(project.id);
  return project.id;
}

/** One of the project's trains, locked and then read. An archived one is not found. */
async function lockedTrain(
  { trainId, ctx }: OneTrain,
  projectId: string,
  tx: Prisma.TransactionClient,
): Promise<ReleaseTrainWithCalendar> {
  await releaseTrainRepository.lockById(trainId, ctx.workspaceId, tx);
  const train = await releaseTrainRepository.findById(trainId, ctx.workspaceId, tx);
  if (!train || train.projectId !== projectId || train.archivedAt !== null) {
    throw new ReleaseTrainNotFoundError(trainId);
  }
  return train;
}

/** The stored train as it now stands, for the answer. */
async function answer(
  trainId: string,
  workspaceId: string,
  tx: Prisma.TransactionClient,
): Promise<ReleaseTrainDto> {
  const train = await releaseTrainRepository.findById(trainId, workspaceId, tx);
  if (!train) throw new ReleaseTrainNotFoundError(trainId);
  return toReleaseTrainDto(train);
}

/** The project's own repositories the input names, each free or already this train's. */
async function claimable(
  repositoryIds: unknown,
  projectId: string,
  workspaceId: string,
  trainId: string | undefined,
  tx: Prisma.TransactionClient,
): Promise<string[]> {
  const rows = await projectRepoRepository.listByProject(projectId, workspaceId, tx);
  const own = new Map(rows.map(({ id, name }) => [id, { id, name }]));
  const named = readRepositories(repositoryIds, own);
  for (const repository of named) {
    const holder = await releaseTrainRepository.findHoldingTrainForRepository(
      repository.id,
      workspaceId,
      { excludeTrainId: trainId },
      tx,
    );
    if (holder) throw new ReleaseTrainRepositoryTakenError(repository, holder);
  }
  return named.map(({ id }) => id);
}

const addReleases = (
  trainId: string,
  workspaceId: string,
  releases: readonly DatedRelease[],
  tx: Prisma.TransactionClient,
) =>
  releaseRepository.createMany(
    releases.map(({ releaseDate, version }) => ({
      trainId,
      workspaceId,
      version,
      releaseDate: dateOf(releaseDate),
      stage: 'planned' as const,
    })),
    tx,
  );

/** Add what is missing from the train's next three releases; touch none it already has. */
async function topUp(train: ReleaseTrainWithCalendar, tx: Prisma.TransactionClient) {
  const held = train.releases.filter(planned);
  const missing = upcomingReleases(draftOf(train), {
    goneOut: goneOut(train),
    taken: held.map((release) => dayOf(release.releaseDate)),
    count: Math.max(0, UPCOMING_RELEASES - held.length),
  });
  if (missing.length > 0) await addReleases(train.id, train.workspaceId, missing, tx);
}

/** What lost a race to a unique key: a repository another train took, or a taken date. */
type Lost = 'repository' | 'release' | null;
function lostKey(err: unknown): Lost {
  const names = uniqueViolationConstraints(err)?.join(' ') ?? '';
  if (names.includes('project_repository_id')) return 'repository';
  return names.includes('release_date') ? 'release' : null;
}

/** The train that now holds one of these repositories, as the refusal that names it. */
async function takenBy(
  repositoryIds: readonly string[],
  trainId: string | undefined,
  workspaceId: string,
  tx: Prisma.TransactionClient,
): Promise<ReleaseTrainRepositoryTakenError | null> {
  for (const id of repositoryIds) {
    const holder = await releaseTrainRepository.findHoldingTrainForRepository(
      id,
      workspaceId,
      { excludeTrainId: trainId },
      tx,
    );
    const repository = holder && (await projectRepoRepository.findById(id, workspaceId, tx));
    if (holder && repository) {
      return new ReleaseTrainRepositoryTakenError({ id, name: repository.name }, holder);
    }
  }
  return null;
}

/** The edit's first date that the train already has a release on, as its refusal. */
async function dateTaken(
  input: UpdateReleaseTrainInput,
  trainId: string,
  workspaceId: string,
  tx: Prisma.TransactionClient,
): Promise<ReleaseTrainDuplicateReleaseDateError | null> {
  const train = await releaseTrainRepository.findById(trainId, workspaceId, tx);
  if (!train) return null;
  const held = new Set(train.releases.map((release) => dayOf(release.releaseDate)));
  const wanted = upcomingReleases(readTrainDraft(input, draftOf(train)), {
    goneOut: goneOut(train),
  });
  const clash = wanted.find((release) => held.has(release.releaseDate));
  return clash ? new ReleaseTrainDuplicateReleaseDateError(trainId, clash.releaseDate) : null;
}

/**
 * Run a create or an edit, and name the refusal when a unique key refused it. The key
 * aborts the transaction, so what it clashed with is read in a new one. When that is gone
 * again by then, nothing stands in the way any more and the write runs once more.
 */
async function namingLostKeys(
  { workspaceId }: WorkspaceContext,
  input: UpdateReleaseTrainInput,
  trainId: string | undefined,
  write: () => Promise<ReleaseTrainDto>,
): Promise<ReleaseTrainDto> {
  try {
    return await write();
  } catch (err) {
    const lost = lostKey(err);
    if (lost === null) throw err;
    const refusal = await withWorkspaceServiceContext(workspaceId, async (tx) => {
      if (lost === 'repository') {
        return takenBy(input.repositoryIds ?? [], trainId, workspaceId, tx);
      }
      return trainId === undefined ? null : dateTaken(input, trainId, workspaceId, tx);
    });
    if (refusal) throw refusal;
    return write();
  }
}

/** Each date lost to another writer is one release fewer to add, so this many reads do. */
const TOP_UP_ATTEMPTS = UPCOMING_RELEASES + 1;

export const releaseTrainService = {
  /** Every train that is not archived, the one with the soonest release first. */
  async listTrains(input: Keyed): Promise<ReleaseTrainDto[]> {
    return withWorkspaceContext(input.ctx, async (tx) => {
      const projectId = await liveProject(input, tx, { lock: false });
      const rows = await releaseTrainRepository.listByProject(projectId, input.ctx.workspaceId, tx);
      return rows
        .filter((row) => row.archivedAt === null)
        .map(toReleaseTrainDto)
        .sort((a, b) => upcomingReleaseDate(a).localeCompare(upcomingReleaseDate(b)));
    });
  },

  async createTrain({
    input,
    ...keyed
  }: Keyed & { input: CreateReleaseTrainInput }): Promise<ReleaseTrainDto> {
    const { workspaceId } = keyed.ctx;
    return namingLostKeys(keyed.ctx, input, undefined, () =>
      withWorkspaceContext(keyed.ctx, async (tx) => {
        const projectId = await liveProject(keyed, tx, { lock: true });
        const draft = readTrainDraft(input, null);
        const repositoryIds = await claimable(
          input.repositoryIds,
          projectId,
          workspaceId,
          undefined,
          tx,
        );
        assertDistinctCalendarVersions(draft);
        const releases = upcomingReleases(draft);

        const train = await releaseTrainRepository.create(
          { workspaceId, projectId, ...columnsOf(draft) },
          tx,
        );
        await releaseTrainRepository.addRepositories(train.id, workspaceId, repositoryIds, tx);
        await addReleases(train.id, workspaceId, releases, tx);
        return answer(train.id, workspaceId, tx);
      }),
    );
  },

  /**
   * Store the fields the edit names; one it leaves out keeps its value. A new cadence or
   * next release date replaces the releases that have not gone out; a new version only
   * renames them. One that has gone out is never written.
   */
  async updateTrain({
    input,
    ...one
  }: OneTrain & { input: UpdateReleaseTrainInput }): Promise<ReleaseTrainDto> {
    const { trainId, ctx } = one;
    return namingLostKeys(ctx, input, trainId, () =>
      withWorkspaceContext(ctx, async (tx) => {
        const projectId = await liveProject(one, tx, { lock: true });
        const train = await lockedTrain(one, projectId, tx);
        const before = draftOf(train);
        const draft = readTrainDraft(input, before);

        if (input.repositoryIds !== undefined) {
          const repositoryIds = await claimable(
            input.repositoryIds,
            projectId,
            ctx.workspaceId,
            trainId,
            tx,
          );
          await releaseTrainRepository.clearRepositories(trainId, tx);
          await releaseTrainRepository.addRepositories(trainId, ctx.workspaceId, repositoryIds, tx);
        }
        await releaseTrainRepository.update(trainId, columnsOf(draft), tx);

        const held = train.releases.filter(planned);
        const reschedules =
          draft.cadence !== before.cadence ||
          draft.cadenceWeeks !== before.cadenceWeeks ||
          draft.nextReleaseDate !== before.nextReleaseDate;
        const renames =
          draft.versionScheme !== before.versionScheme || draft.version !== before.version;

        if (reschedules || renames) {
          assertDistinctCalendarVersions(draft);
          const next = reschedules
            ? upcomingReleases(draft, { goneOut: goneOut(train) })
            : held.map((release) => {
                const { releaseDate } = dated(release);
                return { releaseDate, version: versionFor(draft, releaseDate) };
              });
          assertNotGoneOut(draft, next, goneOut(train));
          if (reschedules) {
            await releaseRepository.deleteByIds(
              held.map(({ id }) => id),
              tx,
            );
            // A paused train schedules nothing further, so it keeps as many as it had.
            const kept = train.pausedAt === null ? next : next.slice(0, held.length);
            if (kept.length > 0) await addReleases(trainId, ctx.workspaceId, kept, tx);
          } else {
            for (const [index, { id }] of held.entries()) {
              await releaseRepository.update(id, { version: next[index]!.version }, tx);
            }
          }
        }
        return answer(trainId, ctx.workspaceId, tx);
      }),
    );
  },

  /** Stop scheduling. What is scheduled stays. Pausing a paused train changes nothing. */
  async pauseTrain(one: OneTrain): Promise<ReleaseTrainDto> {
    return withWorkspaceContext(one.ctx, async (tx) => {
      const projectId = await liveProject(one, tx, { lock: false });
      const train = await lockedTrain(one, projectId, tx);
      if (train.pausedAt !== null) return toReleaseTrainDto(train);
      await releaseTrainRepository.update(train.id, { pausedAt: new Date() }, tx);
      return answer(train.id, one.ctx.workspaceId, tx);
    });
  },

  /** Schedule again, from the next release date, back to three upcoming releases. */
  async resumeTrain(one: OneTrain): Promise<ReleaseTrainDto> {
    return withWorkspaceContext(one.ctx, async (tx) => {
      const projectId = await liveProject(one, tx, { lock: false });
      const train = await lockedTrain(one, projectId, tx);
      await releaseTrainRepository.update(train.id, { pausedAt: null }, tx);
      await topUp(train, tx);
      return answer(train.id, one.ctx.workspaceId, tx);
    });
  },

  /**
   * End a train whose releases have all gone out. Its releases stay on the project; its
   * repository claims go in the same transaction, which is what frees the repositories.
   */
  async archiveTrain(one: OneTrain): Promise<ReleaseTrainDto> {
    return withWorkspaceContext(one.ctx, async (tx) => {
      const projectId = await liveProject(one, tx, { lock: false });
      const train = await lockedTrain(one, projectId, tx);
      const upcoming = train.releases.filter(planned).length;
      if (upcoming > 0) throw new ReleaseTrainArchiveBlockedError(upcoming);
      await releaseTrainRepository.update(train.id, { archivedAt: new Date() }, tx);
      await releaseTrainRepository.clearRepositories(train.id, tx);
      return answer(train.id, one.ctx.workspaceId, tx);
    });
  },

  /**
   * Bring a train back to three upcoming releases. Called with no actor, by the hourly
   * job and by the release switch-on once a release has gone out. Null when there is
   * nothing to top up: the train is gone or archived, or its project is not live. A
   * paused train is answered as it is.
   *
   * Two top-ups run one after the other on the train's lock. A date lost to a writer that
   * did not take the lock is read again, and the release already there stays.
   */
  async topUpTrainSchedule({
    workspaceId,
    trainId,
  }: {
    workspaceId: string;
    trainId: string;
  }): Promise<ReleaseTrainDto | null> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await withWorkspaceServiceContext(workspaceId, async (tx) => {
          await releaseTrainRepository.lockById(trainId, workspaceId, tx);
          const train = await releaseTrainRepository.findById(trainId, workspaceId, tx);
          if (!train || train.archivedAt !== null) return null;
          const project = await projectRepository.findPhase(train.projectId, tx);
          if (project?.phase !== 'live') return null;
          if (train.pausedAt !== null) return toReleaseTrainDto(train);
          await topUp(train, tx);
          return answer(trainId, workspaceId, tx);
        });
      } catch (err) {
        if (lostKey(err) !== 'release' || attempt >= TOP_UP_ATTEMPTS) throw err;
      }
    }
  },
};
