// The generator launch's env contract (MOTIR-13159). The job (MOTIR-13155) boots
// the container with these values; the launcher and `motir generate` both read
// them through here so the two can never disagree about the names.

/** Every input a generator launch needs, named exactly as the job sends them. */
export const GENERATOR_INPUTS = [
  'MOTIR_GENERATION_IDEA',
  'MOTIR_GENERATION_USE_CASE',
  'MOTIR_GENERATION_REPOSITORY',
  'MOTIR_GENERATION_REPORT_URL',
  'MOTIR_GENERATION_REPORT_TOKEN',
  'MOTIR_GENERATION_REPO_TOKEN',
  'LLM_GATEWAY_BASE_URL',
  'LLM_GATEWAY_TOKEN',
] as const;

export type GeneratorInputName = (typeof GENERATOR_INPUTS)[number];

/** The launch mode is recognised from the env alone: the report URL is set and not blank. */
export const GENERATOR_MARKER = 'MOTIR_GENERATION_REPORT_URL';

/**
 * Set only on a run booted to carry on from a pause (MOTIR-13749): the stage it paused at.
 * Unset or blank is an ordinary run. The job names it `GENERATION_ENV.resumeStage`.
 */
export const RESUME_STAGE_INPUT = 'MOTIR_GENERATION_RESUME_STAGE';

export interface GeneratorInputs {
  idea: string;
  useCase: string;
  repository: string;
  reportUrl: string;
  reportToken: string;
  repoToken: string;
  gatewayBaseUrl: string;
  gatewayToken: string;
  /** The stage a resumed run paused at; absent on an ordinary run. */
  resumeStage?: string;
}

/**
 * The two inputs only a CHANGE launch carries (MOTIR-13581): the confirmed change, and
 * the app's stored manifest as JSON. The job names them `GENERATION_ENV.changeText` and
 * `GENERATION_ENV.changeManifest`.
 */
export const CHANGE_INPUTS = [
  'MOTIR_GENERATION_CHANGE_TEXT',
  'MOTIR_GENERATION_CHANGE_MANIFEST',
] as const;

/** A change launch is recognised from the env alone: the change text is set and not blank. */
export const CHANGE_MARKER = 'MOTIR_GENERATION_CHANGE_TEXT';

/** Every input a change launch needs, in contract order. A change has no idea: its change text is its instruction. */
export const CHANGE_LAUNCH_INPUTS = [
  ...CHANGE_INPUTS,
  'MOTIR_GENERATION_USE_CASE',
  'MOTIR_GENERATION_REPOSITORY',
  'MOTIR_GENERATION_REPORT_URL',
  'MOTIR_GENERATION_REPORT_TOKEN',
  'MOTIR_GENERATION_REPO_TOKEN',
  'LLM_GATEWAY_BASE_URL',
  'LLM_GATEWAY_TOKEN',
] as const;

export type ChangeInputName = (typeof CHANGE_LAUNCH_INPUTS)[number];

export interface ChangeInputs {
  /** The confirmed change, in the person's words. */
  changeText: string;
  /** The app's stored manifest, as the JSON the job sent. */
  changeManifest: string;
  useCase: string;
  repository: string;
  reportUrl: string;
  reportToken: string;
  repoToken: string;
  gatewayBaseUrl: string;
  gatewayToken: string;
  /** The stage a resumed run paused at; absent on an ordinary run. */
  resumeStage?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/** The resume input, when the job set one. */
function resumeInput(env: Env): { resumeStage?: string } {
  const resumeStage = env[RESUME_STAGE_INPUT]?.trim();
  return resumeStage ? { resumeStage } : {};
}

export function isGeneratorLaunch(env: Env): boolean {
  return Boolean(env[GENERATOR_MARKER]?.trim());
}

/** The names of the inputs that are absent or blank, in contract order. */
export function missingGeneratorInputs(env: Env): GeneratorInputName[] {
  return GENERATOR_INPUTS.filter((name) => !env[name]?.trim());
}

/** Read the inputs; throws ONE message naming every missing one. */
export function readGeneratorInputs(env: Env): GeneratorInputs {
  const missing = missingGeneratorInputs(env);
  if (missing.length > 0) {
    throw new Error(`missing required generator input(s): ${missing.join(', ')}`);
  }
  const value = (name: GeneratorInputName): string => env[name]!.trim();
  return {
    idea: env.MOTIR_GENERATION_IDEA!,
    useCase: value('MOTIR_GENERATION_USE_CASE'),
    repository: value('MOTIR_GENERATION_REPOSITORY'),
    reportUrl: value('MOTIR_GENERATION_REPORT_URL'),
    reportToken: value('MOTIR_GENERATION_REPORT_TOKEN'),
    repoToken: value('MOTIR_GENERATION_REPO_TOKEN'),
    gatewayBaseUrl: value('LLM_GATEWAY_BASE_URL'),
    gatewayToken: value('LLM_GATEWAY_TOKEN'),
    ...resumeInput(env),
  };
}

export function isChangeLaunch(env: Env): boolean {
  return Boolean(env[CHANGE_MARKER]?.trim());
}

/** The names of the change inputs that are absent or blank, in contract order. */
export function missingChangeInputs(env: Env): ChangeInputName[] {
  return CHANGE_LAUNCH_INPUTS.filter((name) => !env[name]?.trim());
}

/** Read a change launch's inputs; throws ONE message naming every missing one. An idea in the env is ignored. */
export function readChangeInputs(env: Env): ChangeInputs {
  const missing = missingChangeInputs(env);
  if (missing.length > 0) {
    throw new Error(`missing required change input(s): ${missing.join(', ')}`);
  }
  const value = (name: ChangeInputName): string => env[name]!.trim();
  return {
    changeText: env.MOTIR_GENERATION_CHANGE_TEXT!,
    changeManifest: env.MOTIR_GENERATION_CHANGE_MANIFEST!,
    useCase: value('MOTIR_GENERATION_USE_CASE'),
    repository: value('MOTIR_GENERATION_REPOSITORY'),
    reportUrl: value('MOTIR_GENERATION_REPORT_URL'),
    reportToken: value('MOTIR_GENERATION_REPORT_TOKEN'),
    repoToken: value('MOTIR_GENERATION_REPO_TOKEN'),
    gatewayBaseUrl: value('LLM_GATEWAY_BASE_URL'),
    gatewayToken: value('LLM_GATEWAY_TOKEN'),
    ...resumeInput(env),
  };
}
