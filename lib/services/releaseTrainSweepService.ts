import type { ReleaseTrainDto } from '@/lib/dto/releaseTrains';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { releaseTrainRepository } from '@/lib/repositories/releaseTrainRepository';
import { releaseTrainService } from '@/lib/services/releaseTrainService';
import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { readProjectForService } from '@/lib/workspaces/tenantRead';

// The hourly pass that brings every active release train back to its next three releases
// (Story MOTIR-7138 · MOTIR-13854). It decides WHICH trains to ask about: the dates, the
// versions and every write are `releaseTrainService.topUpTrainSchedule`'s.
//
// It discovers PROJECTS, not trains. The train tables admit one workspace at a time, while
// the project policy admits a system read; everything after that one read runs in the
// project's own workspace. No person acts: the top-up is attributed to nobody.
//
// A failure is counted and the pass carries on. Nothing is retried here, because each run
// works out again what every train is missing.

export const RELEASE_TRAIN_SWEEP_PAGE_SIZE = 200;

export interface ReleaseTrainSweepOutcome {
  projectId: string;
  /** `failed` when anything failed, else `recalculated` when a train was topped up. */
  status: 'recalculated' | 'skipped' | 'failed';
  trainsToppedUp: number;
  trainsSkipped: number;
  trainsFailed: number;
  /** The first failure's message. Null when nothing failed. */
  error: string | null;
}

export interface ReleaseTrainSweepSummary {
  projectsScanned: number;
  trainsToppedUp: number;
  trainsSkipped: number;
  trainsFailed: number;
  outcomes: ReleaseTrainSweepOutcome[];
}

interface ScannedProject {
  id: string;
  workspaceId: string;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Null, or a train paused since it was read: the top-up added nothing. */
const wasSkipped = (train: ReleaseTrainDto | null): boolean => train === null || train.paused;

async function sweepProject(project: ScannedProject): Promise<ReleaseTrainSweepOutcome> {
  const outcome: ReleaseTrainSweepOutcome = {
    projectId: project.id,
    status: 'skipped',
    trainsToppedUp: 0,
    trainsSkipped: 0,
    trainsFailed: 0,
    error: null,
  };
  const fail = (what: string, err: unknown) => {
    console.error(`[release-trains-recalculate] ${what} failed:`, messageOf(err));
    outcome.status = 'failed';
    outcome.error ??= messageOf(err);
  };

  try {
    const { id, workspaceId } = project;
    // Read again: it may have been archived or taken back to developing since the scan.
    const row = await readProjectForService(id, workspaceId);
    if (!row || row.archivedAt !== null || row.phase !== 'live') return outcome;

    const trains = await withWorkspaceServiceContext(workspaceId, (tx) =>
      releaseTrainRepository.listByProject(id, workspaceId, tx),
    );
    for (const train of trains) {
      if (train.pausedAt !== null || train.archivedAt !== null) {
        outcome.trainsSkipped += 1;
        continue;
      }
      try {
        const topped = await releaseTrainService.topUpTrainSchedule({
          workspaceId,
          trainId: train.id,
        });
        if (wasSkipped(topped)) outcome.trainsSkipped += 1;
        else outcome.trainsToppedUp += 1;
      } catch (err) {
        outcome.trainsFailed += 1;
        fail(`train ${train.id}`, err);
      }
    }
  } catch (err) {
    fail(`project ${project.id}`, err);
  }
  if (outcome.status !== 'failed' && outcome.trainsToppedUp > 0) outcome.status = 'recalculated';
  return outcome;
}

export const releaseTrainSweepService = {
  /** One pass over every workspace's projects. Resolves with what happened, whatever failed. */
  async recalculateAll({
    pageSize = RELEASE_TRAIN_SWEEP_PAGE_SIZE,
  }: { pageSize?: number } = {}): Promise<ReleaseTrainSweepSummary> {
    const outcomes: ReleaseTrainSweepOutcome[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page: ScannedProject[] = await withSystemContext((tx) =>
        projectRepository.listLiveAcrossWorkspaces({ take: pageSize, cursor }, tx),
      );
      for (const project of page) outcomes.push(await sweepProject(project));
      if (page.length < pageSize) break;
      cursor = page.at(-1)!.id;
    }
    const total = (key: 'trainsToppedUp' | 'trainsSkipped' | 'trainsFailed') =>
      outcomes.reduce((sum, outcome) => sum + outcome[key], 0);
    return {
      projectsScanned: outcomes.length,
      trainsToppedUp: total('trainsToppedUp'),
      trainsSkipped: total('trainsSkipped'),
      trainsFailed: total('trainsFailed'),
      outcomes,
    };
  },
};
