// DTO types for a generation job (Story MOTIR-8361 · MOTIR-13150): a first build's,
// and a change's (MOTIR-13575).

import type { StageEventStage } from '@/lib/hosting/changeStageEvents';

/** One stage a generation job reached, as a consumer reads it back. */
export interface GenerationStageEventDto {
  /** One more than the job's previous event; the first is 1. */
  sequenceNumber: number;
  /** A first-build stage or a change stage. */
  stage: StageEventStage;
  /** The plain-language sentence of the stage, derived from the stage itself. */
  text: string;
  /** ISO-8601 write time. */
  createdAt: string;
}
