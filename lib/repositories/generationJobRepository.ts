import type {
  GenerationJob,
  GenerationJobCheckInAnswer,
  GenerationJobMode,
  GenerationJobStatus,
  GenerationRepositoryState,
  HostingUseCase,
  Prisma,
} from '@/generated/prisma/client';

// Data access for `generation_job` (Story MOTIR-8361 · MOTIR-13155) — one Prisma
// operation per method, every write taking `tx`. The table is workspace-scoped
// (RLS policy `generation_job_active_workspace`), so a caller binds the workspace
// first (`withWorkspaceServiceContext`).

export interface GenerationJobInsert {
  workspaceId: string;
  projectId: string;
  projectRepositoryId: string;
  hostingUseCase: HostingUseCase;
  baseCommitSha: string | null;
  reportTokenHash: string;
  /** A first build when absent (the column's own default). */
  mode?: GenerationJobMode;
}

/** What an accepted report writes. Never a terminal state. */
export interface GenerationJobReport {
  refusedPaths?: string[];
  entities?: Prisma.InputJsonValue;
  screens?: Prisma.InputJsonValue;
  commitSha?: string;
  hasMultipleDestinations?: boolean;
  noCredit?: boolean;
  /** The container's own plain-language reason for a run that failed. */
  reason?: string;
  /** What the finished stages produced, stored as reported. */
  resumeSnapshot?: Prisma.InputJsonValue;
}

export interface GenerationJobTerminal {
  status: Extract<
    GenerationJobStatus,
    'succeeded' | 'failed' | 'stopped_for_no_credit' | 'stopped'
  >;
  reason: string | null;
  repositoryState: GenerationRepositoryState;
  repositoryHeadSha: string | null;
  endedAt: Date;
}

export const generationJobRepository = {
  async create(data: GenerationJobInsert, tx: Prisma.TransactionClient): Promise<GenerationJob> {
    return tx.generationJob.create({ data });
  },

  async findById(id: string, tx: Prisma.TransactionClient): Promise<GenerationJob | null> {
    return tx.generationJob.findUnique({ where: { id } });
  },

  /** The repository's most recent job, or null when it has had none. */
  async findLatestByRepository(
    projectRepositoryId: string,
    tx: Prisma.TransactionClient,
  ): Promise<GenerationJob | null> {
    return tx.generationJob.findFirst({
      where: { projectRepositoryId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /** The repository's `change` job that is queued, running or paused, or null when none is. */
  async findRunningChangeByRepository(
    projectRepositoryId: string,
    tx: Prisma.TransactionClient,
  ): Promise<GenerationJob | null> {
    return tx.generationJob.findFirst({
      where: {
        projectRepositoryId,
        mode: 'change',
        status: { in: ['queued', 'running', 'paused'] },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /**
   * The ids of one workspace's runs whose credits are not fixed yet, running ones first: every
   * job of a directly built app with no final `direct_run_credit` row, one with no row at all
   * included. Raw SQL because the run row holds the job's id without a relation.
   */
  async listIdsWithoutFinalRunCredit(
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT j.id
        FROM generation_job j
       WHERE j.workspace_id = ${workspaceId}
         AND NOT EXISTS (SELECT 1 FROM direct_run_credit c
                          WHERE c.generation_job_id = j.id AND c.is_final)
         AND EXISTS (SELECT 1 FROM build_record b
                      WHERE b.workspace_id = j.workspace_id
                        AND (b.project_id = j.project_id
                          OR b.repository_id = j.project_repository_id
                          OR b.generation_job_id = j.id))
       ORDER BY (j.ended_at IS NOT NULL), j.created_at, j.id`;
    return rows.map(({ id }) => id);
  },

  /** Store the encrypted write credential the container was booted with. */
  async setWriteCredential(
    id: string,
    ciphertext: string | null,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.generationJob.update({
      where: { id },
      data: { writeCredentialCiphertext: ciphertext },
    });
  },

  /** `queued` → `running`, once the container is booted. A job that is not queued is left as it is; returns whether it moved. */
  async markRunning(id: string, startedAt: Date, tx: Prisma.TransactionClient): Promise<boolean> {
    const moved = await tx.generationJob.updateMany({
      where: { id, status: 'queued' },
      data: { status: 'running', startedAt },
    });
    return moved.count === 1;
  },

  /** Record who asked to stop a job that has not ended, and when. The first request stands. Returns whether this one was recorded. */
  async requestStop(
    id: string,
    request: { userId: string; at: Date },
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const recorded = await tx.generationJob.updateMany({
      where: { id, status: { in: ['queued', 'running'] }, stopRequestedAt: null },
      data: { stopRequestedByUserId: request.userId, stopRequestedAt: request.at },
    });
    return recorded.count === 1;
  },

  /** `running` → `paused`, for a job nobody asked to stop and whose check-in was never answered. Returns whether it moved. */
  async markPaused(id: string, pausedAt: Date, tx: Prisma.TransactionClient): Promise<boolean> {
    const moved = await tx.generationJob.updateMany({
      where: { id, status: 'running', stopRequestedAt: null, checkInAnswer: null },
      data: { status: 'paused', pausedAt },
    });
    return moved.count === 1;
  },

  /** `paused` → `running` with the answer and the resumed run's report token, its start left alone. Returns whether it moved. */
  async resume(
    id: string,
    resumed: { checkInAnswer: GenerationJobCheckInAnswer; reportTokenHash: string },
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const moved = await tx.generationJob.updateMany({
      where: { id, status: 'paused' },
      data: { status: 'running', ...resumed },
    });
    return moved.count === 1;
  },

  /** Undo {@link resume} for a resumed run nothing supervises, so the pause can be answered again. */
  async undoResume(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.generationJob.updateMany({
      where: { id, status: 'running', pausedAt: { not: null } },
      data: { status: 'paused', checkInAnswer: null },
    });
  },

  /** Record what the container reported. Guarded on `running`: a report never reaches a job that has ended. Returns whether it applied. */
  async recordReport(
    id: string,
    report: GenerationJobReport,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const applied = await tx.generationJob.updateMany({
      where: { id, status: 'running' },
      data: report,
    });
    return applied.count === 1;
  },

  /** The ONE terminal write, guarded on a non-terminal status. Returns false when the job had already ended. */
  async markTerminal(
    id: string,
    terminal: GenerationJobTerminal,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const ended = await tx.generationJob.updateMany({
      where: { id, status: { in: ['queued', 'running'] } },
      data: { ...terminal, writeCredentialCiphertext: null },
    });
    return ended.count === 1;
  },
};
