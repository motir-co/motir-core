// The in-container runtime of a CHANGE to a directly built app (MOTIR-13581): clone the
// app's default branch, load the same rules a first build loads, design the app's
// resulting domain, write the difference and commit it, and tell the job what happened —
// the change stages in the order the run reaches them, then exactly ONE result (or a
// refused-paths report). It stores nothing and creates no plan and no work item.
//
// It shares the first build's clone helper, rules entry point, reporter and commit
// helper, so a change and a first build cannot disagree about the rules, the paths or
// the commit they land. The first build's own runtime is untouched.

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChangeStage } from '../../../../lib/hosting/changeStageEvents';
import { parseChangeManifest } from './change/changeManifest.js';
import { reconcileChangeManifest } from './change/changePlan.js';
import { designChange, type DesignChangeResult } from './change/designChange.js';
import { writeChangeCode, type WriteChangeCodeResult } from './change/writeChangeCode.js';
import type { ChangeInputs } from './generatorInputs.js';
import type { GeneratorReporter, ReportAnswer } from './generatorReporter.js';
import { loadGenerationRules, type LoadedGenerationRules } from './loadGenerationRules.js';
import { cloneRepository, EXIT_FAILED, EXIT_OK, failureReason } from './runGeneratorJob.js';
import { DOMAIN_SCHEMA_PATH } from './write/domainPlanFiles.js';

export interface ChangeDeps {
  inputs: ChangeInputs;
  reporter: GeneratorReporter;
  /** The workspace root the copy is cloned under (`MOTIR_WORKSPACE`). */
  workspace: string;
  /** Tests replace each boundary. */
  clone?: (repository: string, directory: string) => void;
  loadRules?: typeof loadGenerationRules;
  design?: typeof designChange;
  write?: typeof writeChangeCode;
  log?: (line: string) => void;
}

/** The overrides a caller actually gave: an `undefined` must not shadow a default. */
function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** The repository's own name, the last path segment of `owner/name`. */
function repositoryName(repository: string): string {
  return repository.slice(repository.lastIndexOf('/') + 1);
}

/** The copy's domain schema as it stands; empty when the copy has none yet. */
function currentSchema(directory: string): string {
  const path = join(directory, DOMAIN_SCHEMA_PATH);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

export async function runChangeJob(deps: ChangeDeps): Promise<number> {
  const { inputs, reporter } = deps;
  const { loadRules, design, write, clone, log } = {
    loadRules: loadGenerationRules,
    design: designChange,
    write: writeChangeCode,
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
  const stage = async (name: ChangeStage): Promise<void> => {
    const sent = await reporter.postStage(name);
    if (!sent.ok) log(`stage report ${name} not accepted: ${sent.detail}`);
  };

  try {
    const manifest = parseChangeManifest(inputs.changeManifest);
    const directory = join(deps.workspace, repositoryName(inputs.repository));
    mkdirSync(deps.workspace, { recursive: true });
    clone(inputs.repository, directory);

    // The use case the first build ran under, so a change loads the same packs.
    const rules: LoadedGenerationRules = await loadRules({
      hostingUseCase: manifest.hostingUseCase ?? inputs.useCase,
      repositoryDir: directory,
      instructions: inputs.changeText,
    });

    await stage('change_entities_schema');
    const designed: DesignChangeResult = await design({
      changeText: inputs.changeText,
      manifest,
      hostingUseCase: rules.hostingUseCase,
      packs: rules.packs,
      allowedPaths: rules.pathGuard.allowedPaths,
      currentSchema: currentSchema(directory),
      gatewayBaseUrl: inputs.gatewayBaseUrl,
      gatewayToken: inputs.gatewayToken,
    });
    if (designed.outcome === 'no_credit') {
      return await finish(
        reporter.postResult({ outcome: 'no_credit', reason: designed.reason }),
        false,
      );
    }
    const change = reconcileChangeManifest(designed.parsed, manifest);

    const written: WriteChangeCodeResult = await write({
      repositoryDir: directory,
      changeText: inputs.changeText,
      change,
      rules,
      gateway: { baseUrl: inputs.gatewayBaseUrl, token: inputs.gatewayToken },
      onStage: stage,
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
    return await finish(
      reporter.postResult({
        outcome: 'succeeded',
        useCase: rules.hostingUseCase,
        commitSha: written.commitSha,
        entities: written.entities,
        screens: written.screens,
        hasMultipleDestinations: change.plan.hasMultipleDestinations,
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
