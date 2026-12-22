// The in-container runtime of a generator job (MOTIR-13159): clone the copy, load
// the rules, design the domain, write and commit it, and tell the job what
// happened — three stage reports, then exactly ONE result (or a refused-paths
// report). It stores nothing: the job's report route appends the stage events and
// its settle writes the manifest and the terminal state.

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DomainDesignError, type DomainDesignResult } from './domainDesignErrors.js';
import { designDomain } from './domainDesign.js';
import { GenerationRulesLoadError, GenerationRulesRefusalError } from './errors.js';
import type { GeneratorInputs } from './generatorInputs.js';
import type { GeneratorReporter, ReportAnswer } from './generatorReporter.js';
import { loadGenerationRules, type LoadedGenerationRules } from './loadGenerationRules.js';
import { runRepoClones } from '../repoClone.js';
import { GenerationWriteError } from './write/errors.js';
import { writeDomainCode, type WriteDomainCodeResult } from './write/writeDomainCode.js';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;

export interface GeneratorDeps {
  inputs: GeneratorInputs;
  reporter: GeneratorReporter;
  /** The workspace root the copy is cloned under (`MOTIR_WORKSPACE`). */
  workspace: string;
  /** Tests replace each boundary. */
  clone?: (repository: string, directory: string) => void;
  loadRules?: typeof loadGenerationRules;
  design?: typeof designDomain;
  write?: typeof writeDomainCode;
  log?: (line: string) => void;
}

/**
 * `git clone` of the repository over HTTPS, through the run's own credential helper.
 * It goes through `runRepoClones`, the CLI's one clone implementation (full clone, never
 * into an existing path, git's own message kept), rather than a second `git clone` site.
 */
export function cloneRepository(
  repository: string,
  directory: string,
  remoteBase = 'https://github.com',
): void {
  const cloneUrl = `${remoteBase}/${repository}.git`;
  const [outcome] = runRepoClones(dirname(directory), [
    {
      kind: 'clone',
      label: repository,
      state: 'established',
      archived: false,
      path: directory,
      source: 'convention',
      cloneUrl,
    },
  ]);
  if (outcome!.status === 'cloned') return;
  const first = (outcome!.gitMessage ?? '').trim().split('\n')[0];
  throw new GenerationWriteError(
    'repository_unreadable',
    `The repository cannot be cloned: ${first}`,
  );
}

/** The plain-language reason of a failure the run knows how to name. */
export function failureReason(error: unknown): string {
  if (
    error instanceof DomainDesignError ||
    error instanceof GenerationWriteError ||
    error instanceof GenerationRulesRefusalError ||
    error instanceof GenerationRulesLoadError
  ) {
    return 'reason' in error ? (error as { reason: string }).reason : error.message;
  }
  return error instanceof Error && error.message ? error.message : 'The run stopped unexpectedly.';
}

/** The overrides a caller actually gave: an `undefined` must not shadow a default. */
function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** The repository's own name, the last path segment of `owner/name`. */
function repositoryName(repository: string): string {
  return repository.slice(repository.lastIndexOf('/') + 1);
}

export async function runGeneratorJob(deps: GeneratorDeps): Promise<number> {
  const { inputs, reporter } = deps;
  const { loadRules, design, write, clone, log } = {
    loadRules: loadGenerationRules,
    design: designDomain,
    write: writeDomainCode,
    clone: cloneRepository,
    log: (_line: string): void => undefined,
    ...definedOnly(deps),
  };

  /** The result report is the run's last word: a refused POST is a failed run. */
  const finish = async (answer: Promise<ReportAnswer>, ok: boolean): Promise<number> => {
    const sent = await answer;
    if (!sent.ok) {
      log(`result report not accepted: ${sent.detail}`);
      return EXIT_FAILED;
    }
    return ok ? EXIT_OK : EXIT_FAILED;
  };
  /** A stage POST that is refused is logged, never fatal: progress is not correctness. */
  const stage = async (name: Parameters<GeneratorReporter['postStage']>[0]): Promise<void> => {
    const sent = await reporter.postStage(name);
    if (!sent.ok) log(`stage report ${name} not accepted: ${sent.detail}`);
  };

  try {
    const directory = join(deps.workspace, repositoryName(inputs.repository));
    mkdirSync(deps.workspace, { recursive: true });
    clone(inputs.repository, directory);

    const rules: LoadedGenerationRules = await loadRules({
      hostingUseCase: inputs.useCase,
      repositoryDir: directory,
      instructions: inputs.idea,
    });

    await stage('designing_domain');
    const designed: DomainDesignResult = await design({
      idea: inputs.idea,
      hostingUseCase: rules.hostingUseCase,
      packs: rules.packs,
      gatewayBaseUrl: inputs.gatewayBaseUrl,
      gatewayToken: inputs.gatewayToken,
    });
    if (designed.outcome === 'no_credit') {
      return await finish(
        reporter.postResult({ outcome: 'no_credit', reason: designed.reason }),
        false,
      );
    }

    await stage('writing_schema');
    const written: WriteDomainCodeResult = await write({
      repositoryDir: directory,
      domainPlan: designed.plan,
      rules,
      gateway: { baseUrl: inputs.gatewayBaseUrl, token: inputs.gatewayToken },
    });
    if (written.outcome === 'no_credit') {
      return await finish(
        reporter.postResult({ outcome: 'no_credit', reason: written.reason }),
        false,
      );
    }
    if (written.outcome === 'refused') {
      return await finish(reporter.postRefusedPaths(written.refusedPaths), false);
    }

    await stage('writing_screens');
    return await finish(
      reporter.postResult({
        outcome: 'succeeded',
        useCase: inputs.useCase,
        commitSha: written.commitSha,
        entities: written.entities,
        screens: written.screens,
        hasMultipleDestinations: designed.plan.hasMultipleDestinations,
      }),
      true,
    );
  } catch (error) {
    return await finish(
      reporter.postResult({ outcome: 'failed', reason: failureReason(error) }),
      false,
    );
  }
}
