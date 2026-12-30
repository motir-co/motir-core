// A change run reading as the build page receives it, for the component tests of the
// Change run status (Story MOTIR-9816). `reached` is how many of the three change stages
// the job has reported.
import type { ChangeRunReadingDto } from '@/lib/dto/changeRun';
import { CHANGE_STAGES } from '@/lib/hosting/changeStageEvents';

export const CHANGE_STARTED_AT = '2026-12-27T10:00:00.000Z';

export function changeReading(
  reached: number,
  over: Partial<ChangeRunReadingDto> = {},
): ChangeRunReadingDto {
  const stages = CHANGE_STAGES.slice(0, reached);
  return {
    mode: 'change',
    jobId: 'change-job-1',
    status: 'running',
    state: 'running',
    reason: null,
    startedAt: CHANGE_STARTED_AT,
    endedAt: null,
    events: stages.map((stage, index) => ({
      sequenceNumber: index + 1,
      stage,
      text: `stored English for ${stage}`,
      createdAt: new Date(Date.parse(CHANGE_STARTED_AT) + index * 1000).toISOString(),
    })),
    currentStage: stages.at(-1) ?? null,
    failingStage: null,
    deploy: null,
    creditsSpent: null,
    stoppedByName: null,
    canRetryDeploy: false,
    canRetryChange: false,
    ...over,
  };
}

const deploy = (state: 'going_online' | 'online' | 'failed') => ({
  id: 'change-deploy-1',
  state,
  failureReason: state === 'failed' ? ('release_failed' as const) : null,
});

/** The job succeeded and its commit is on its way online. */
export const goingOnlineReading = (over: Partial<ChangeRunReadingDto> = {}) =>
  changeReading(3, {
    status: 'succeeded',
    currentStage: 'deploy',
    deploy: deploy('going_online'),
    ...over,
  });

export const liveReading = (over: Partial<ChangeRunReadingDto> = {}) =>
  goingOnlineReading({ state: 'live', deploy: deploy('online'), ...over });

export const deployFailedReading = (over: Partial<ChangeRunReadingDto> = {}) =>
  goingOnlineReading({
    state: 'failed',
    failingStage: 'deploy',
    deploy: deploy('failed'),
    ...over,
  });

/** The change job itself failed, at the last stage it reported. */
export const jobFailedReading = (reached: number, over: Partial<ChangeRunReadingDto> = {}) => {
  const reading = changeReading(reached, { status: 'failed', state: 'failed' });
  return { ...reading, failingStage: reading.currentStage, ...over };
};
