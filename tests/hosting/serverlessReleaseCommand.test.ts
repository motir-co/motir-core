import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrchestratorNotConfiguredError } from '@motir/orchestrator';
import {
  resetServerlessReleaseCommandFake,
  runServerlessReleaseCommand,
  serverlessReleaseCommandFake,
} from '@/lib/orchestrator/releaseCommand';

// MOTIR-13496 — which one-off runner this deployment uses: the fake under
// `MOTIR_FLEET_ORCHESTRATOR=fake`, the serverless account otherwise.

const INPUT = {
  imageRef: '212859366014.dkr.ecr.us-east-1.amazonaws.com/mh/repo1/production:a',
  command: 'npx prisma migrate deploy',
  env: [],
  timeoutSeconds: 60,
};

beforeEach(() => {
  resetServerlessReleaseCommandFake();
  // Unset, so a run that reached the real capability would refuse by name.
  vi.stubEnv('MOTIR_HOSTING_AWS_SERVERLESS_ROLE_ARN', '');
});

afterEach(() => vi.unstubAllEnvs());

describe('runServerlessReleaseCommand', () => {
  it('answers from the fake while the fake orchestrator is selected', async () => {
    vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
    expect(await runServerlessReleaseCommand(INPUT)).toEqual({ exitCode: 0, timedOut: false });
    serverlessReleaseCommandFake().setNextResult({ exitCode: 17, timedOut: false });
    expect(await runServerlessReleaseCommand(INPUT)).toEqual({ exitCode: 17, timedOut: false });
    expect(serverlessReleaseCommandFake().calls).toEqual([INPUT, INPUT]);
    resetServerlessReleaseCommandFake();
    expect(serverlessReleaseCommandFake().calls).toEqual([]);
  });

  it('calls the capability otherwise, and hands out no fake', async () => {
    vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fly');
    await expect(runServerlessReleaseCommand(INPUT)).rejects.toThrow(
      /MOTIR_HOSTING_AWS_SERVERLESS_ROLE_ARN/,
    );
    expect(() => serverlessReleaseCommandFake()).toThrow(OrchestratorNotConfiguredError);
  });
});
