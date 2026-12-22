import type { GenerationStageEvent } from '@/generated/prisma/client';
import type { GenerationStageEventDto } from '@/lib/dto/hostedGeneration';

// Row → DTO for a generation job's stage events (Story MOTIR-8361 · MOTIR-13150).

export function toGenerationStageEventDto(row: GenerationStageEvent): GenerationStageEventDto {
  return {
    sequenceNumber: row.sequenceNumber,
    stage: row.stage,
    text: row.text,
    createdAt: row.createdAt.toISOString(),
  };
}
