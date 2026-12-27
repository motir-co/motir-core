import type { GenerationStageEvent } from '@/generated/prisma/client';
import type { GenerationStageEventDto } from '@/lib/dto/hostedGeneration';
import { assertGenerationStage } from '@/lib/hosting/generationStageEvents';

// Row → DTO for a generation job's stage events (Story MOTIR-8361 · MOTIR-13150).

export function toGenerationStageEventDto(row: GenerationStageEvent): GenerationStageEventDto {
  // INTERIM (MOTIR-13574): the stored enum also holds the three change stages, and
  // this DTO still carries the first build's five. No change stage is written yet;
  // the change stage vocabulary (MOTIR-13575) widens the DTO and maps the row's
  // stage into it instead of narrowing here.
  const stage: string = row.stage;
  assertGenerationStage(stage);
  return {
    sequenceNumber: row.sequenceNumber,
    stage,
    text: row.text,
    createdAt: row.createdAt.toISOString(),
  };
}
