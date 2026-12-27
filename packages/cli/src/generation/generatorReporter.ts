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
  | { kind: 'stage'; stage: GeneratorStage }
  | { kind: 'refused_paths'; paths: string[] }
  | ({ kind: 'result' } & GeneratorResult);

/** The answer of one POST: whether the job accepted it, and why not. */
export interface ReportAnswer {
  ok: boolean;
  status: number | null;
  detail: string;
}

export interface GeneratorReporter {
  postStage(stage: GeneratorStage): Promise<ReportAnswer>;
  postRefusedPaths(paths: readonly string[]): Promise<ReportAnswer>;
  postResult(result: GeneratorResult): Promise<ReportAnswer>;
}

export interface GeneratorReporterOptions {
  reportUrl: string;
  reportToken: string;
  fetch?: typeof fetch;
}

export function createGeneratorReporter(options: GeneratorReporterOptions): GeneratorReporter {
  const doFetch = options.fetch ?? fetch;
  async function post(body: GeneratorReport): Promise<ReportAnswer> {
    try {
      const response = await doFetch(options.reportUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.reportToken}`,
        },
        body: JSON.stringify(body),
      });
      if (response.ok) return { ok: true, status: response.status, detail: '' };
      return {
        ok: false,
        status: response.status,
        detail: `the job answered ${response.status} to the ${body.kind} report`,
      };
    } catch (error) {
      return {
        ok: false,
        status: null,
        detail: `the ${body.kind} report could not be sent: ${(error as Error).message}`,
      };
    }
  }
  return {
    postStage: (stage) => post({ kind: 'stage', stage }),
    postRefusedPaths: (paths) => post({ kind: 'refused_paths', paths: [...paths] }),
    postResult: (result) => post({ kind: 'result', ...result }),
  };
}
