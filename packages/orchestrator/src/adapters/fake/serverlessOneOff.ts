import type { ReleaseCommandResult } from '../../hosting/types';
import type { ServerlessOneOffCommandInput } from '../serverless/oneOff';

// The FAKE one-off command runner of the serverless target (MOTIR-13496), beside
// the fake hosting port: what the suites and the acceptance lane run, with no AWS
// account. A command succeeds unless a test arms the next one otherwise.

export interface FakeServerlessOneOffRunner {
  run(input: ServerlessOneOffCommandInput): Promise<ReleaseCommandResult>;
  /** Every input handed to `run`, in order. */
  readonly calls: ServerlessOneOffCommandInput[];
  /** What the next command answers; the ones after it succeed again. */
  setNextResult(result: ReleaseCommandResult): void;
  /** Make the next command throw. */
  failNext(error: Error): void;
}

const SUCCESS: ReleaseCommandResult = { exitCode: 0, timedOut: false };

export function createFakeServerlessOneOffRunner(): FakeServerlessOneOffRunner {
  const calls: ServerlessOneOffCommandInput[] = [];
  let next: (() => ReleaseCommandResult) | null = null;
  return {
    calls,
    async run(input) {
      calls.push(input);
      const answer = next ?? (() => SUCCESS);
      next = null;
      return answer();
    },
    setNextResult(result) {
      next = () => result;
    },
    failNext(error) {
      next = () => {
        throw error;
      };
    },
  };
}
