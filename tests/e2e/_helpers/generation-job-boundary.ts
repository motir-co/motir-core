import { readFileSync, writeFileSync } from 'node:fs';
import { expect, type APIRequestContext, type APIResponse } from '@playwright/test';
import { GENERATION_ENV, type GenerationJobControl } from '@/lib/generationJob/vocabulary';
import { readFakeContainers, type FakeContainerRecord } from './hosted-run-boundary';

// THE SPEC'S SIDE OF A FIRST-BUILD GENERATION JOB'S CONTAINER (Story MOTIR-8363 · MOTIR-13213).
//
// The job's container is the fake orchestrator's, whose state both the app server (boot) and
// the job worker (poll, settle) read from one shared file. A spec that wants the job to
// succeed plays the container's side: it reads the report token the container was booted
// with out of that file, posts the succeeded result through the shipped report route, and
// marks the container exited in the same file so the worker's poll settles the job — the one
// terminal write. Nothing here changes product code or reaches a real fleet.

/** The container the job runs in now, found by the report address it carries. A build that
 *  went on after its check-in was booted again, so the newest of them is the one. */
export function fakeContainerForJob(
  jobId: string,
): { handleId: string; record: FakeContainerRecord } | undefined {
  const suffix = `/api/generation-jobs/${jobId}/report`;
  return Object.entries(readFakeContainers())
    .filter(([, record]) => record.spec.env?.[GENERATION_ENV.reportUrl]?.endsWith(suffix))
    .map(([handleId, record]) => ({ handleId, record }))
    .sort((a, b) => Date.parse(a.record.createdAt) - Date.parse(b.record.createdAt))
    .at(-1);
}

/** The three secrets the container was booted with, as its recorded environment carries them. */
export function containerSecretsForJob(jobId: string): {
  reportToken: string;
  gatewayToken: string;
} {
  const env = fakeContainerForJob(jobId)?.record.spec.env;
  const reportToken = env?.[GENERATION_ENV.reportToken];
  const gatewayToken = env?.[GENERATION_ENV.gatewayToken];
  if (!reportToken || !gatewayToken) {
    throw new Error(`no booted container carries the report and gateway tokens of job ${jobId}`);
  }
  return { reportToken, gatewayToken };
}

const sendReport = (
  request: APIRequestContext,
  jobId: string,
  report: Record<string, unknown>,
): Promise<APIResponse> =>
  request.post(`/api/generation-jobs/${jobId}/report`, {
    headers: { authorization: `Bearer ${containerSecretsForJob(jobId).reportToken}` },
    data: report,
  });

/** Post one report as the container would, through the shipped route; answers its status. */
export async function postJobReport(
  request: APIRequestContext,
  jobId: string,
  report: Record<string, unknown>,
): Promise<number> {
  return (await sendReport(request, jobId, report)).status();
}

/** Report that `stage` begins; answers what the server told the container to do about it. */
export async function postStageReport(
  request: APIRequestContext,
  jobId: string,
  stage: string,
): Promise<GenerationJobControl> {
  const response = await sendReport(request, jobId, { kind: 'stage', stage });
  expect(response.status()).toBe(200);
  return ((await response.json()) as { control: GenerationJobControl }).control;
}

export interface SucceededResult {
  useCase: string;
  hasMultipleDestinations: boolean;
}

/** Post the container's succeeded result through the shipped report route. */
export async function postSucceededResult(
  request: APIRequestContext,
  jobId: string,
  result: SucceededResult,
): Promise<number> {
  return postJobReport(request, jobId, {
    kind: 'result',
    outcome: 'succeeded',
    useCase: result.useCase,
    commitSha: 'c'.repeat(40),
    entities: [{ id: 'entity-booking', name: 'Booking', filePath: 'prisma/schema/domain.prisma' }],
    screens: [
      { id: 'screen-bookings', name: 'Bookings', filePath: 'app/(authed)/bookings/page.tsx' },
    ],
    hasMultipleDestinations: result.hasMultipleDestinations,
  });
}

/** Mark the job's container exited with code 0 in the shared store, so the worker settles it. */
export function markContainerExited(jobId: string): void {
  const path = process.env['MOTIR_FAKE_CONTAINER_STATE_PATH'];
  if (!path)
    throw new Error('MOTIR_FAKE_CONTAINER_STATE_PATH is not set — is this the acceptance lane?');
  const found = fakeContainerForJob(jobId);
  if (!found) throw new Error(`no booted container for job ${jobId}`);
  const all = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Record<string, unknown>>;
  const machine = all[found.handleId];
  if (!machine) throw new Error(`container ${found.handleId} vanished from the shared store`);
  machine['gone'] = true;
  machine['state'] = 'destroyed';
  machine['exitCode'] = 0;
  machine['stoppedAt'] = new Date().toISOString();
  writeFileSync(path, JSON.stringify(all), 'utf8');
}
