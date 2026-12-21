// THE STATED ENTRY POINT for a generation run's rules (MOTIR-13151): the one
// call the generator job — and later the change run — makes to get the rule
// packs for a derived hosting use case and the path guard for the copy being
// written. It decides the use case from its argument alone, before any file is
// read, and it derives, asks and records nothing of its own.

import { isHostingUseCase, type HostingUseCase } from '../../../../lib/hosting/vocabulary';
import { GenerationRulesLoadError, GenerationRulesRefusalError } from './errors.js';
import {
  loadRulePacks,
  defaultPackDirectory,
  type LoadedRulePack,
  type ServedUseCase,
} from './rulePackLoader.js';
import { readExtensionPoints } from './starterExtensions/extensionPoints.js';
import { ExtensionPointsError } from './starterExtensions/errors.js';
import { createPathGuard, type PathGuard } from './starterExtensions/pathGuard.js';

/** The hosting use cases the generator serves. A value added to the vocabulary later is refused until someone decides to serve it. */
export const SERVED_HOSTING_USE_CASES = [
  'internal_tool',
  'mvp',
] as const satisfies readonly HostingUseCase[];

export interface LoadGenerationRulesInput {
  /** The derived value, as recorded on the repository row. */
  hostingUseCase: string | null | undefined;
  /** The copy being written. */
  repositoryDir: string;
  /** The caller's own brief, carried back unchanged. */
  instructions: string;
  /** Override for the folder the packs are read from. */
  packDir?: string;
}

export interface LoadedGenerationRules {
  /** The derived value, in the vocabulary's spelling. */
  hostingUseCase: ServedUseCase;
  /** The shared packs, then the use-case pack. */
  packs: LoadedRulePack[];
  pathGuard: PathGuard;
  instructions: string;
}

function assertServed(value: string | null | undefined): ServedUseCase {
  if (value === null || value === undefined || value === '') {
    throw new GenerationRulesRefusalError(
      'no_use_case',
      'No hosting use case was derived for this repository, so there are no rules to load.',
    );
  }
  if (
    !isHostingUseCase(value) ||
    !(SERVED_HOSTING_USE_CASES as readonly string[]).includes(value)
  ) {
    throw new GenerationRulesRefusalError(
      'use_case_not_served',
      `The hosting use case "${value}" is not one the generator serves.`,
      value,
    );
  }
  return value as ServedUseCase;
}

function readContract(repositoryDir: string): PathGuard {
  try {
    return createPathGuard(readExtensionPoints(repositoryDir));
  } catch (error) {
    if (error instanceof ExtensionPointsError && error.code === 'extension_points_missing') {
      throw new GenerationRulesLoadError(
        'contract_missing',
        error.target,
        "The copy's extension contract cannot be read",
        { cause: error },
      );
    }
    throw error;
  }
}

export async function loadGenerationRules(
  input: LoadGenerationRulesInput,
): Promise<LoadedGenerationRules> {
  const hostingUseCase = assertServed(input.hostingUseCase);
  if (input.instructions.trim() === '') {
    throw new GenerationRulesLoadError(
      'instructions_blank',
      'instructions',
      'The caller gave no instructions to write from',
    );
  }
  const packs = loadRulePacks(hostingUseCase, input.packDir ?? defaultPackDirectory());
  const pathGuard = readContract(input.repositoryDir);
  return { hostingUseCase, packs, pathGuard, instructions: input.instructions };
}
