import { Prisma } from '@/generated/prisma/client';
import type { GenerationStageEventDto } from '@/lib/dto/hostedGeneration';
import { GenerationStageSequenceTakenError } from '@/lib/hosting/errors';
import {
  assertStageEventStage,
  stageEventText,
  type StageEventStage,
} from '@/lib/hosting/changeStageEvents';
import { assertPlainStageText } from '@/lib/hosting/generationStageEvents';
import { toGenerationStageEventDto } from '@/lib/mappers/hostedGenerationMappers';
import { generationStageEventRepository } from '@/lib/repositories/generationStageEventRepository';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// The stage events of a generation job (Story MOTIR-8361 · MOTIR-13150): a first
// build's, and a change's (MOTIR-13575). Both are numbered and stored the same way,
// and every sentence comes from the one lookup, `stageEventText`.
//
// ⚠️ THE NEXT SEQUENCE NUMBER IS THE JOB'S HIGHEST PLUS ONE, READ INSIDE THE
// APPEND'S TRANSACTION. The generation job is the single appender of its own
// stream, so the read is safe in practice; the unique `(job, sequence)` index is
// the guarantee, and a racing duplicate surfaces as a typed error rather than a
// second row. No raw `P2002` escapes this module.

/** Events returned by one read when the caller names no page size. */
export const GENERATION_STAGE_EVENTS_DEFAULT_PAGE = 200;

export interface GenerationStageEventRecorder {
  /** Store one event for `stage`. Joins `tx` when given, else opens its own workspace-bound transaction. */
  append(stage: StageEventStage, tx?: Prisma.TransactionClient): Promise<GenerationStageEventDto>;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

async function appendIn(
  workspaceId: string,
  generationJobId: string,
  stage: StageEventStage,
  tx: Prisma.TransactionClient,
): Promise<GenerationStageEventDto> {
  const text = stageEventText(stage);
  assertPlainStageText(text);
  const sequenceNumber =
    ((await generationStageEventRepository.maxSequenceNumber(generationJobId, tx)) ?? 0) + 1;
  try {
    const row = await generationStageEventRepository.create(
      { workspaceId, generationJobId, sequenceNumber, stage, text },
      tx,
    );
    return toGenerationStageEventDto(row);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new GenerationStageSequenceTakenError(generationJobId, sequenceNumber);
    }
    throw error;
  }
}

/** A recorder for one job in one workspace. The stage is checked at the call, so a value from outside the type is refused. */
export function createGenerationStageEventRecorder(
  workspaceId: string,
  generationJobId: string,
): GenerationStageEventRecorder {
  return {
    async append(stage, tx) {
      assertStageEventStage(stage);
      if (tx) return appendIn(workspaceId, generationJobId, stage, tx);
      return withWorkspaceServiceContext(workspaceId, (own) =>
        appendIn(workspaceId, generationJobId, stage, own),
      );
    },
  };
}

/** The job's events in ascending sequence order; `sinceSequence` is exclusive, 0 or absent reads from the first. */
export async function listGenerationStageEvents(
  generationJobId: string,
  options: { sinceSequence?: number; pageSize?: number } = {},
  tx?: Prisma.TransactionClient,
): Promise<GenerationStageEventDto[]> {
  const rows = await generationStageEventRepository.listSince(
    generationJobId,
    options.sinceSequence ?? 0,
    options.pageSize ?? GENERATION_STAGE_EVENTS_DEFAULT_PAGE,
    tx,
  );
  return rows.map(toGenerationStageEventDto);
}
