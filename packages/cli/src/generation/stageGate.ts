// The boundary before every stage of a generation run (MOTIR-13749). A run reports each
// stage before it begins it, and the job answers what to do there: begin it, end the run,
// or finish what exists. The answer is read HERE, for a first build and a change run alike,
// so the two runtimes cannot disagree about what a stop, a pause or a finish-up does.
//
// `openRun` is the other half: a run booted to resume reports the stage it paused at first
// and takes the work its finished stages produced from that report's answer. A resume that
// cannot be read is never fatal: the run starts from its first stage.

import type { GeneratorReporter, GeneratorStage } from './generatorReporter.js';

/** What a run does with the stage it just reported. */
export type StageDecision = 'begin' | 'end' | 'finish_up';

export interface StageGateAnswer {
  decision: StageDecision;
  /** The saved work the job handed back; null when it handed none. */
  snapshot: string | null;
}

export type StageGate = (stage: GeneratorStage, snapshot?: string) => Promise<StageGateAnswer>;

/** Report a stage with the work so far, and read what to do before it begins. */
export function createStageGate(
  reporter: Pick<GeneratorReporter, 'postStage'>,
  log: (line: string) => void,
): StageGate {
  return async (stage, snapshot) => {
    const answer = await reporter.postStage(stage, snapshot);
    if (!answer.ok) log(`stage report ${stage} not accepted: ${answer.detail}`);
    if (answer.control === 'stop' || answer.control === 'pause') {
      log(`the job answered ${answer.control} to ${stage}: the run ends here`);
      return { decision: 'end', snapshot: null };
    }
    return {
      decision: answer.control === 'finish_up' ? 'finish_up' : 'begin',
      snapshot: answer.snapshot,
    };
  };
}

export type OpenedRun<Stage, Work> =
  | { kind: 'fresh' }
  | { kind: 'ended' }
  /** `work` is null when the run paused before any stage had finished. */
  | { kind: 'resumed'; stage: Stage; decision: StageDecision; work: Work | null };

export interface OpenRunInput<Stage extends GeneratorStage, Work> {
  gate: StageGate;
  /** The runtime's own stages, in the order it reaches them. */
  stages: readonly Stage[];
  /** The stage the run was booted to resume at, as the env gave it. */
  resumeStage: string | undefined;
  /** Read the saved work for that stage; null when it cannot be used. */
  readWork: (snapshot: string, stage: Stage) => Work | null;
  log: (line: string) => void;
}

/** Where a run begins: at its first stage, or at the stage it paused at with its saved work. */
export async function openRun<Stage extends GeneratorStage, Work>(
  input: OpenRunInput<Stage, Work>,
): Promise<OpenedRun<Stage, Work>> {
  const { resumeStage, stages, log } = input;
  if (resumeStage === undefined) return { kind: 'fresh' };
  const stage = stages.find((candidate) => candidate === resumeStage);
  if (stage === undefined) {
    log(`this run has no stage "${resumeStage}" to resume at: it starts from its first stage`);
    return { kind: 'fresh' };
  }
  const { decision, snapshot } = await input.gate(stage);
  if (decision === 'end') return { kind: 'ended' };
  if (stage === stages[0]) return { kind: 'resumed', stage, decision, work: null };
  const work = snapshot === null ? null : input.readWork(snapshot, stage);
  if (work === null) {
    log(`the saved work for ${stage} cannot be used: the run starts from its first stage`);
    return { kind: 'fresh' };
  }
  return { kind: 'resumed', stage, decision, work };
}
