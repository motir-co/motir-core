// The in-container runtime of a generator job (MOTIR-13159): clone the copy, load
// the rules, design the domain, write and commit it, and tell the job what
// happened — three stage reports, then exactly ONE result (or a refused-paths
// report). Each stage report is answered with what to do before that stage begins
// (`stageGate.ts`, MOTIR-13749): a run told to stop or pause ends there with no
// result, and one told to finish up posts what is already committed. It stores nothing: the job's report route appends the stage events and
// its settle writes the manifest and the terminal state.

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DomainDesignError, type DomainDesignResult } from './domainDesignErrors.js';
import { designDomain } from './domainDesign.js';
import type { DomainPlan } from './domainPlan.js';
import { GenerationRulesLoadError, GenerationRulesRefusalError } from './errors.js';
import type { GeneratorInputs } from './generatorInputs.js';
import type { GeneratorReporter, ReportAnswer } from './generatorReporter.js';
import { loadGenerationRules, type LoadedGenerationRules } from './loadGenerationRules.js';
import {
  readFirstBuildSnapshot,
  writeFirstBuildSnapshot,
  type FirstBuildWork,
  type FirstBuildWritten,
} from './runSnapshot.js';
import { createStageGate, openRun, type StageDecision } from './stageGate.js';
import { runRepoClones } from '../repoClone.js';
import { headCommit } from './write/commitToDefaultBranch.js';
import { GenerationWriteError } from './write/errors.js';
import { writeDomainCode, type WriteDomainCodeResult } from './write/writeDomainCode.js';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;

/** A first build's stages, in the order it reaches them. */
const STAGES = ['designing_domain', 'writing_schema', 'writing_screens'] as const;
type Stage = (typeof STAGES)[number];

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
  head?: typeof headCommit;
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
  const { loadRules, design, write, clone, head, log } = {
    loadRules: loadGenerationRules,
    design: designDomain,
    write: writeDomainCode,
    clone: cloneRepository,
    head: headCommit,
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
  const succeed = (written: FirstBuildWritten): Promise<number> =>
    finish(
      reporter.postResult({
        outcome: 'succeeded',
        useCase: inputs.useCase,
        commitSha: written.commitSha,
        entities: written.entities,
        screens: written.screens,
        hasMultipleDestinations: written.hasMultipleDestinations,
      }),
      true,
    );
  const gate = createStageGate(reporter, log);

  try {
    const directory = join(deps.workspace, repositoryName(inputs.repository));
    mkdirSync(deps.workspace, { recursive: true });
    clone(inputs.repository, directory);

    const rules: LoadedGenerationRules = await loadRules({
      hostingUseCase: inputs.useCase,
      repositoryDir: directory,
      instructions: inputs.idea,
    });

    const opened = await openRun<Stage, FirstBuildWork>({
      gate,
      stages: STAGES,
      resumeStage: inputs.resumeStage,
      readWork: (snapshot, stage) =>
        readFirstBuildSnapshot(snapshot, stage as FirstBuildWork['stage']),
      log,
    });
    if (opened.kind === 'ended') return EXIT_OK;
    const resumed = opened.kind === 'resumed' ? opened : null;
    /** The stage a resumed run begins at was reported when it opened, so it is not again. */
    const enter = async (stage: Stage, work?: FirstBuildWork): Promise<StageDecision> =>
      resumed?.stage === stage
        ? resumed.decision
        : (await gate(stage, work && writeFirstBuildSnapshot(work))).decision;
    /** Finish up before the write step: what exists is the starter copy as it was cloned. */
    const asCloned = (): FirstBuildWritten => ({
      commitSha: head(directory),
      entities: [],
      screens: [],
      hasMultipleDestinations: false,
    });

    const saved = resumed?.work ?? null;
    // Nothing is left to write at the last stage, so its answer changes nothing here.
    if (saved?.stage === 'writing_screens') return await succeed(saved.written);

    let plan: DomainPlan;
    if (saved) {
      plan = saved.plan;
    } else {
      const decision = await enter('designing_domain');
      if (decision === 'end') return EXIT_OK;
      if (decision === 'finish_up') return await succeed(asCloned());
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
      plan = designed.plan;
    }

    const toWrite = await enter('writing_schema', { stage: 'writing_schema', plan });
    if (toWrite === 'end') return EXIT_OK;
    if (toWrite === 'finish_up') return await succeed(asCloned());
    const written: WriteDomainCodeResult = await write({
      repositoryDir: directory,
      domainPlan: plan,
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

    const landed: FirstBuildWritten = {
      commitSha: written.commitSha,
      entities: written.entities,
      screens: written.screens,
      hasMultipleDestinations: plan.hasMultipleDestinations,
    };
    const last = await enter('writing_screens', { stage: 'writing_screens', written: landed });
    return last === 'end' ? EXIT_OK : await succeed(landed);
  } catch (error) {
    return await finish(
      reporter.postResult({ outcome: 'failed', reason: failureReason(error) }),
      false,
    );
  }
}
