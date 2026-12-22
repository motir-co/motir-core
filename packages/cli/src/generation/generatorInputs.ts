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

export interface GeneratorInputs {
  idea: string;
  useCase: string;
  repository: string;
  reportUrl: string;
  reportToken: string;
  repoToken: string;
  gatewayBaseUrl: string;
  gatewayToken: string;
}

type Env = Readonly<Record<string, string | undefined>>;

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
  };
}
