import { describe, expect, it, vi } from 'vitest';
import type { StageAnswer, StageControl } from '../../src/generation/generatorReporter.js';
import { createStageGate, openRun, type StageGateAnswer } from '../../src/generation/stageGate.js';

const answering = (answer: Partial<StageAnswer>) =>
  vi.fn(
    async (): Promise<StageAnswer> => ({
      ok: true,
      status: 200,
      detail: '',
      control: 'continue',
      snapshot: null,
      ...answer,
    }),
  );

describe('the boundary before a stage', () => {
  it.each<[StageControl, StageGateAnswer]>([
    ['continue', { decision: 'begin', snapshot: 'saved' }],
    ['finish_up', { decision: 'finish_up', snapshot: 'saved' }],
    ['stop', { decision: 'end', snapshot: null }],
    ['pause', { decision: 'end', snapshot: null }],
  ])('reads %s', async (control, expected) => {
    const postStage = answering({ control, snapshot: 'saved' });
    const gate = createStageGate({ postStage }, () => undefined);
    expect(await gate('writing_schema', 'work')).toEqual(expected);
    expect(postStage).toHaveBeenCalledWith('writing_schema', 'work');
  });

  it('begins the stage when the report was not accepted, and logs why', async () => {
    const logs: string[] = [];
    const postStage = answering({ ok: false, detail: 'refused' });
    const gate = createStageGate({ postStage }, (line) => logs.push(line));
    expect((await gate('change_screens')).decision).toBe('begin');
    expect(logs).toEqual(['stage report change_screens not accepted: refused']);
  });
});

describe('where a run begins', () => {
  const stages = ['designing_domain', 'writing_schema'] as const;
  const open = async (
    resumeStage: string | undefined,
    answer: StageGateAnswer = { decision: 'begin', snapshot: 'saved' },
  ) => {
    const gate = vi.fn(async () => answer);
    const logs: string[] = [];
    const readWork = vi.fn((snapshot: string) => (snapshot === 'saved' ? 'work' : null));
    const opened = await openRun({
      gate,
      stages,
      resumeStage,
      readWork,
      log: (line) => logs.push(line),
    });
    return { opened, gate, logs, readWork };
  };

  it('is the first stage when nothing asks to resume, with nothing reported', async () => {
    const { opened, gate } = await open(undefined);
    expect(opened).toEqual({ kind: 'fresh' });
    expect(gate).not.toHaveBeenCalled();
  });

  it('is the paused stage, reported once with no work of its own, with the saved work', async () => {
    const { opened, gate, readWork } = await open('writing_schema');
    expect(gate.mock.calls).toEqual([['writing_schema']]);
    expect(readWork).toHaveBeenCalledWith('saved', 'writing_schema');
    expect(opened).toEqual({
      kind: 'resumed',
      stage: 'writing_schema',
      decision: 'begin',
      work: 'work',
    });
  });

  it('is the first stage, resumed, when the run paused before anything had finished', async () => {
    const { opened, logs } = await open('designing_domain', {
      decision: 'finish_up',
      snapshot: null,
    });
    expect(opened).toEqual({
      kind: 'resumed',
      stage: 'designing_domain',
      decision: 'finish_up',
      work: null,
    });
    expect(logs).toEqual([]);
  });

  it('is nowhere when the job answers the resumed stage with a stop', async () => {
    const { opened } = await open('writing_schema', { decision: 'end', snapshot: null });
    expect(opened).toEqual({ kind: 'ended' });
  });

  it.each([
    ['a stage it does not report', 'change_screens', undefined, /no stage "change_screens"/, 0],
    [
      'no saved work',
      'writing_schema',
      { decision: 'begin', snapshot: null } as const,
      /cannot be used/,
      1,
    ],
    [
      'work it cannot read',
      'writing_schema',
      { decision: 'begin', snapshot: 'other' } as const,
      /cannot be used/,
      1,
    ],
  ])('is the first stage, logged, for %s', async (_label, stage, answer, logged, reports) => {
    const { opened, gate, logs } = await open(stage, answer);
    expect(opened).toEqual({ kind: 'fresh' });
    expect(gate).toHaveBeenCalledTimes(reports);
    expect(logs).toEqual([expect.stringMatching(logged)]);
  });
});
