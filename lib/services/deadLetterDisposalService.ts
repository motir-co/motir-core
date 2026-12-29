import type { DeadLetterDeleteResultDTO, DeadLetterExportDTO } from '@/lib/dto/jobs';
import { toDeadLetterExportRow } from '@/lib/jobs/deadLetterExport';
import { toJobRunDlqDTO } from '@/lib/mappers/jobMappers';
import {
  jobRunDlqRepository,
  type DlqCursor,
  type StandingDlqDepth,
} from '@/lib/repositories/jobRunDlqRepository';
import { withSystemContext } from '@/lib/workspaces/context';

// EXPORT AND DELETE — the second of the two ways to dispose of a standing dead
// letter (`docs/jobs.md`, *Disposing of a standing dead letter*; bug MOTIR-13759).
// Replay is the other and has its own door (`platformJobReplayService`).
//
// The two halves are two calls, because a person reads the export in between. What
// ties them is the GUARD the export answers and the delete takes: the newest
// `last_failed_at` read, and how many rows were read. The time alone keeps a dead
// letter that arrives later. The count covers the row the time cannot: one stamped
// at or before that instant and committed after the read. More rows under the guard
// than were read means one of them was never read, so nothing is deleted.
//
// Its only caller is the data script `dispose-dead-letters`, run by an operator in
// a core worker task. Both halves run under `withSystemContext`, the one binding
// that admits every workspace's rows and the workspace-less ones a `system.*` job
// writes.

/** Rows per read transaction, so a long backlog never meets Prisma's 5-second limit. */
export const DEAD_LETTER_EXPORT_BATCH = 200;

/** Rolls the delete back; never leaves this file. */
class MoreThanReadError extends Error {
  constructor(readonly found: number) {
    super(`${found} dead letters stood under the guard, more than were read`);
  }
}

export const deadLetterDisposalService = {
  /** One function's unreplayed dead letters, credentials withheld. Writes nothing. */
  async exportUnreplayed(functionId: string): Promise<DeadLetterExportDTO> {
    const rows: DeadLetterExportDTO['rows'] = [];
    let after: DlqCursor | undefined;
    for (;;) {
      const batch = await withSystemContext((tx) =>
        jobRunDlqRepository.listUnreplayedForFunction(
          { functionId, take: DEAD_LETTER_EXPORT_BATCH, after },
          tx,
        ),
      );
      rows.push(...batch.map((row) => toDeadLetterExportRow(toJobRunDlqDTO(row))));
      after = batch.at(-1);
      if (batch.length < DEAD_LETTER_EXPORT_BATCH) break;
    }
    return { functionId, rows, through: rows[0]?.lastFailedAt ?? null };
  },

  /** Every function with an unreplayed dead letter, and how many it has. */
  async standingFunctions(): Promise<StandingDlqDepth[]> {
    return withSystemContext((tx) => jobRunDlqRepository.standingDepthByFunction(tx));
  },

  /**
   * Delete the rows an export read. `through` and `count` are the export's own
   * figures. Fewer rows than `count` is ordinary — someone replayed one meanwhile,
   * or an earlier delete already took them — and the rest still go.
   */
  async deleteUnreplayed(input: {
    functionId: string;
    through: Date;
    count: number;
  }): Promise<DeadLetterDeleteResultDTO> {
    const { functionId, through, count } = input;
    try {
      const deleted = await withSystemContext(async (tx) => {
        const taken = await jobRunDlqRepository.deleteUnreplayedForFunction(
          { functionId, through },
          tx,
        );
        if (taken > count) throw new MoreThanReadError(taken);
        return taken;
      });
      return { outcome: 'deleted', deleted };
    } catch (err) {
      if (err instanceof MoreThanReadError) return { outcome: 'more_than_read', found: err.found };
      throw err;
    }
  },
};
