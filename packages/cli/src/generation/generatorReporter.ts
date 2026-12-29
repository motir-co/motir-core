// The container's side of the job's report route (MOTIR-13159): JSON POSTs to the
// report URL with the report token as a bearer credential. The runtime stores
// nothing itself — every fact it knows travels through here.

import type { ChangeStage } from '../../../../lib/hosting/changeStageEvents';

/** A stage a container reports: a first build's, or a change's (MOTIR-13581). The payload shape is the same. */
export type GeneratorStage =
  | 'designing_domain'
  | 'writing_schema'
  | 'writing_screens'
  | ChangeStage;

export interface ReportedEntry {
  id: string;
  name: string;
  filePath: string;
}

export type GeneratorResult =
  | { outcome: 'no_credit'; reason: string }
  | { outcome: 'failed'; reason: string }
  | {
      outcome: 'succeeded';
      useCase: string;
      commitSha: string;
      entities: ReportedEntry[];
      screens: ReportedEntry[];
      hasMultipleDestinations: boolean;
    };

export type GeneratorReport =
  | { kind: 'stage'; stage: GeneratorStage; snapshot?: string }
  | { kind: 'refused_paths'; paths: string[] }
  | ({ kind: 'result' } & GeneratorResult);

/** The answer of one POST: whether the job accepted it, and why not. */
export interface ReportAnswer {
  ok: boolean;
  status: number | null;
  detail: string;
}

/** What the job can answer a stage report with: its `GENERATION_JOB_CONTROLS`, pinned by a test. */
export const STAGE_CONTROLS = ['continue', 'stop', 'pause', 'finish_up'] as const;
export type StageControl = (typeof STAGE_CONTROLS)[number];

/** What the job answered a stage report with (MOTIR-13749). */
export interface StageAnswer extends ReportAnswer {
  /** What to do before the stage begins. An answer that cannot be read is `continue`. */
  control: StageControl;
  /** The saved work of the finished stages, handed back to a resumed run. */
  snapshot: string | null;
}

export interface GeneratorReporter {
  /** Report a stage before it begins, with the finished stages' work when there is any. */
  postStage(stage: GeneratorStage, snapshot?: string): Promise<StageAnswer>;
  postRefusedPaths(paths: readonly string[]): Promise<ReportAnswer>;
  postResult(result: GeneratorResult): Promise<ReportAnswer>;
}

export interface GeneratorReporterOptions {
  reportUrl: string;
  reportToken: string;
  fetch?: typeof fetch;
}

/** The control and saved work in a stage answer's body; anything unreadable is `continue`. */
async function readStageAnswer(
  response: Response,
): Promise<Pick<StageAnswer, 'control' | 'snapshot'>> {
  const body = ((await response.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const { control, snapshot } = body;
  return {
    control: STAGE_CONTROLS.find((known) => known === control) ?? 'continue',
    snapshot: typeof snapshot === 'string' ? snapshot : null,
  };
}

export function createGeneratorReporter(options: GeneratorReporterOptions): GeneratorReporter {
  const doFetch = options.fetch ?? fetch;
  async function send(
    body: GeneratorReport,
  ): Promise<{ answer: ReportAnswer; response: Response | null }> {
    try {
      const response = await doFetch(options.reportUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.reportToken}`,
        },
        body: JSON.stringify(body),
      });
      if (response.ok) {
        return { answer: { ok: true, status: response.status, detail: '' }, response };
      }
      return {
        answer: {
          ok: false,
          status: response.status,
          detail: `the job answered ${response.status} to the ${body.kind} report`,
        },
        response: null,
      };
    } catch (error) {
      return {
        answer: {
          ok: false,
          status: null,
          detail: `the ${body.kind} report could not be sent: ${(error as Error).message}`,
        },
        response: null,
      };
    }
  }
  const post = async (body: GeneratorReport): Promise<ReportAnswer> => (await send(body)).answer;
  return {
    postStage: async (stage, snapshot) => {
      const { answer, response } = await send({
        kind: 'stage',
        stage,
        ...(snapshot === undefined ? {} : { snapshot }),
      });
      if (!response) return { ...answer, control: 'continue', snapshot: null };
      return { ...answer, ...(await readStageAnswer(response)) };
    },
    postRefusedPaths: (paths) => post({ kind: 'refused_paths', paths: [...paths] }),
    postResult: (result) => post({ kind: 'result', ...result }),
  };
}
