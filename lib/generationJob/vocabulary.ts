// The vocabulary of a first-build generation job (Story MOTIR-8361 · MOTIR-13155).
// A leaf module with no imports of its own: the job definition, the report route
// and the container-side runtime all read these names.

import type { HostingUseCase } from '@/lib/hosting/vocabulary';

/** The four ways a job ends. Exactly one write moves a job here; a `paused` job has not ended. */
export const GENERATION_JOB_TERMINAL_STATES = [
  'succeeded',
  'failed',
  'stopped_for_no_credit',
  'stopped',
] as const;
export type GenerationJobTerminalState = (typeof GENERATION_JOB_TERMINAL_STATES)[number];

/** Every state a job can be in. */
export type GenerationJobState = 'queued' | 'running' | 'paused' | GenerationJobTerminalState;

/**
 * What the answer to a stage report tells the run to do before it begins that stage
 * (MOTIR-13748): go on, end here for good, end here until a person answers, or begin
 * nothing more and finish what exists.
 */
export const GENERATION_JOB_CONTROLS = ['continue', 'stop', 'pause', 'finish_up'] as const;
export type GenerationJobControl = (typeof GENERATION_JOB_CONTROLS)[number];

/** The use cases the generator serves. `planned_product` is built by planning, not generated. */
export const SERVED_GENERATION_USE_CASES = [
  'internal_tool',
  'mvp',
] as const satisfies readonly HostingUseCase[];

/**
 * Why a start was refused. The first two are the library entry point's codes, made before
 * anything boots. The last two are a change's (MOTIR-13580): the repository holds no
 * manifest from a first build, or a change for it is already queued or running.
 */
export const GENERATION_REFUSAL_CODES = [
  'no_use_case',
  'use_case_not_served',
  'already_manifested',
  'already_generated',
  'no_manifest',
  'change_already_running',
] as const;
export type GenerationRefusalCode = (typeof GENERATION_REFUSAL_CODES)[number];

/** What the container reports to the job's report route. */
export const GENERATION_REPORT_KINDS = ['stage', 'refused_paths', 'result'] as const;
export type GenerationReportKind = (typeof GENERATION_REPORT_KINDS)[number];

/** The stages the container reports; `reading_idea` and `finishing` are the job's own. */
export const CONTAINER_REPORTED_STAGES = [
  'designing_domain',
  'writing_schema',
  'writing_screens',
] as const;

/**
 * The stages a change-mode container reports (MOTIR-13575). This module imports no
 * value, so the three literals are repeated here; a test pins the list equal to
 * `CHANGE_STAGES` in `lib/hosting/changeStageEvents.ts`.
 */
export const CONTAINER_REPORTED_CHANGE_STAGES = [
  'change_entities_schema',
  'change_screens',
  'change_domain_logic',
] as const;

/** The job's reason codes, one per way it fails or stops. */
export const GENERATION_JOB_REASONS = {
  stoppedForNoCredit: 'The idea could not be built: the credit for the model ran out.',
  stopped: 'The build was stopped before it finished.',
  refusedPaths: (paths: readonly string[]): string =>
    `The generator tried to write outside the places the app allows: ${paths.join(', ')}.`,
  notBooted: (detail: string): string => `The build could not start: ${detail}`,
  noResult: (detail: string): string => `The build ended without a result: ${detail}`,
} as const;

/** The env the container reads: the contract `packages/cli/src/generation/generatorInputs.ts` validates. */
export const GENERATION_ENV = {
  idea: 'MOTIR_GENERATION_IDEA',
  hostingUseCase: 'MOTIR_GENERATION_USE_CASE',
  repository: 'MOTIR_GENERATION_REPOSITORY',
  reportUrl: 'MOTIR_GENERATION_REPORT_URL',
  gatewayBaseUrl: 'LLM_GATEWAY_BASE_URL',
  // Added at admission only; never in a job payload, a queue row or a step memo.
  gatewayToken: 'LLM_GATEWAY_TOKEN',
  reportToken: 'MOTIR_GENERATION_REPORT_TOKEN',
  gitToken: 'MOTIR_GENERATION_REPO_TOKEN',
  // A change run only (MOTIR-13575): the confirmed change, and the app's stored manifest.
  changeText: 'MOTIR_GENERATION_CHANGE_TEXT',
  changeManifest: 'MOTIR_GENERATION_CHANGE_MANIFEST',
  // A run booted after its check-in was answered (MOTIR-13748): the stage it paused at.
  resumeStage: 'MOTIR_GENERATION_RESUME_STAGE',
} as const;

/** The fleet dispatch id of a generation job's container — one job, one container. */
export function generationJobDispatchId(jobId: string): string {
  return `generation-job:${jobId}`;
}

/** The supervision a job's pause starts when it is answered: one per pause, however often it is asked for. */
export function generationJobResumeKey(jobId: string, pausedAt: Date): string {
  return `${generationJobDispatchId(jobId)}:resume:${pausedAt.getTime()}`;
}
