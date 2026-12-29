// A generation job's progress as the build page receives it, for the component tests of the
// page (Story MOTIR-8364). `reached` is how many of the five stages the job has reported.
import type { GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import { GENERATION_STAGE_TEXT, GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';

export const JOB_STARTED_AT = '2026-12-23T10:00:00.000Z';

export function buildReading(
  reached: number,
  over: Partial<GenerationJobProgressDto> = {},
): GenerationJobProgressDto {
  const stages = GENERATION_STAGES.slice(0, reached);
  return {
    jobId: 'job-1',
    status: 'running',
    reason: null,
    startedAt: JOB_STARTED_AT,
    endedAt: null,
    events: stages.map((stage, index) => ({
      sequenceNumber: index + 1,
      stage,
      text: GENERATION_STAGE_TEXT[stage],
      createdAt: new Date(Date.parse(JOB_STARTED_AT) + index * 1000).toISOString(),
    })),
    currentStage: stages.at(-1) ?? null,
    state: 'running',
    creditsSpent: null,
    stoppedByName: null,
    buildRecordId: 'build-1',
    ...over,
  };
}
