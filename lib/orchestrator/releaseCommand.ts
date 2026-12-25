// The composition root of the serverless target's ONE-OFF RELEASE COMMAND (Story
// MOTIR-13272 · MOTIR-13496), beside `./hosting`: the fake while
// `MOTIR_FLEET_ORCHESTRATOR=fake`, the capability otherwise. It loads no database.
import {
  createFakeServerlessOneOffRunner,
  OrchestratorNotConfiguredError,
  runServerlessOneOffCommand,
  type FakeServerlessOneOffRunner,
  type ReleaseCommandResult,
  type ServerlessOneOffCommandInput,
} from '@motir/orchestrator';
import { selectedOrchestratorProvider } from './provider';

let fake = createFakeServerlessOneOffRunner();

/** Run one command of a serverless release image to completion. */
export function runServerlessReleaseCommand(
  input: ServerlessOneOffCommandInput,
): Promise<ReleaseCommandResult> {
  return selectedOrchestratorProvider() === 'fake'
    ? fake.run(input)
    : runServerlessOneOffCommand(input);
}

/** The fake `runServerlessReleaseCommand` answers from, with its controls; the
 *  typed not-configured error when the orchestrator is not the fake. */
export function serverlessReleaseCommandFake(): FakeServerlessOneOffRunner {
  if (selectedOrchestratorProvider() !== 'fake') {
    throw new OrchestratorNotConfiguredError(
      'the release command fake exists only while MOTIR_FLEET_ORCHESTRATOR=fake',
    );
  }
  return fake;
}

/** Forget the fake's calls and what its next one was armed with — for tests. */
export function resetServerlessReleaseCommandFake(): void {
  fake = createFakeServerlessOneOffRunner();
}
