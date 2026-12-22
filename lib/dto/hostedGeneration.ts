// DTO types for a first-build generation job (Story MOTIR-8361 · MOTIR-13150).

import type { GenerationStage } from '@/lib/hosting/generationStageEvents';

/** One stage a generation job reached, as a consumer reads it back. */
export interface GenerationStageEventDto {
  /** One more than the job's previous event; the first is 1. */
  sequenceNumber: number;
  stage: GenerationStage;
  /** The plain-language sentence of the stage, derived from the stage itself. */
  text: string;
  /** ISO-8601 write time. */
  createdAt: string;
}
