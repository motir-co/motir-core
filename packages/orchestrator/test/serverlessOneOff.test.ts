import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFakeServerlessOneOffRunner,
  OrchestratorApiError,
  OrchestratorNotConfiguredError,
  ReleaseCommandImageRefusedError,
  ReleaseCommandNotStartedError,
  runServerlessOneOffCommand,
  type ServerlessOneOffCommandInput,
  type ServerlessSdkClientFactory,
} from '../src/index';

// MOTIR-13496 — one command of a release image, run to completion in the
// serverless account, over an in-memory ECS and EC2. The clock is the test's own.

const ACCOUNT = '212859366014';
const REGION = 'us-east-1';
const CONFIG = {
  roleArn: `arn:aws:iam::${ACCOUNT}:role/motir-hosting-serverless-deploy`,
  accountId: ACCOUNT,
  region: REGION,
  appPrefix: 'mh-',
};
const REGISTRY = `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com`;
const IMAGE = `${REGISTRY}/mh/repo1/production@sha256:${'a'.repeat(64)}`;
const REVISION = `arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/mh-oneoff:7`;
const TASK = `arn:aws:ecs:${REGION}:${ACCOUNT}:task/mh-oneoff/t1`;
const DATABASE_URL = 'postgres://app:s3cret@db.example/app';
const INPUT: ServerlessOneOffCommandInput = {
  imageRef: IMAGE,
  command: '  npx  prisma migrate\tdeploy ',
  env: [
    { name: 'DATABASE_URL', value: DATABASE_URL, secret: true },
    { name: 'NODE_ENV', value: 'production', secret: false },
  ],
  timeoutSeconds: 30,
};

interface TaskRead {
  lastStatus: string;
  exitCode?: number;
}

/** An account whose task reads `reads` in turn, then its last read for good. */
function account(reads: TaskRead[], answers: Record<string, unknown> = {}) {
  const calls: Array<{ command: string; input: Record<string, unknown> }> = [];
  const waits: number[] = [];
  let clock = Date.UTC(2026, 11, 25);
  const queue = [...reads];
  const answer = (command: string): unknown => {
    if (command in answers) {
      const value = answers[command];
      if (value instanceof Error) throw value;
      return value;
    }
    switch (command) {
      case 'DescribeSubnets':
        return { Subnets: [{ SubnetId: 'subnet-1', VpcId: 'vpc-1' }] };
      case 'DescribeSecurityGroups':
        return { SecurityGroups: [{ GroupId: 'sg-1' }] };
      case 'RegisterTaskDefinition':
        return { taskDefinition: { taskDefinitionArn: REVISION } };
      case 'RunTask':
        return { tasks: [{ taskArn: TASK }] };
      case 'DescribeTasks': {
        const read = queue.length > 1 ? queue.shift()! : queue[0]!;
        const { lastStatus, exitCode } = read;
        return { tasks: [{ lastStatus, containers: [{ name: 'command', exitCode }] }] };
      }
    }
    return {};
  };
  const clientFactory: ServerlessSdkClientFactory = () => ({
    async send(command) {
      const name = (command as object).constructor.name.replace(/Command$/, '');
      calls.push({ command: name, input: (command as { input: Record<string, unknown> }).input });
      return answer(name);
    },
  });
  return {
    calls,
    waits,
    names: () => calls.map((c) => c.command),
    inputOf: (command: string) => calls.find((c) => c.command === command)!.input,
    deps: {
      clientFactory,
      config: CONFIG,
      now: () => new Date(clock),
      sleep: async (ms: number) => {
        waits.push(ms);
        clock += ms;
      },
    },
  };
}

const refusal = (name: string) => Object.assign(new Error(DATABASE_URL), { name });
const caught = (run: Promise<unknown>) => run.then(() => null).catch((e: unknown) => e as Error);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('runServerlessOneOffCommand', () => {
  it('runs the command in one Fargate task of the image and answers its exit code', async () => {
    const aws = account([
      { lastStatus: 'PROVISIONING' },
      { lastStatus: 'RUNNING' },
      { lastStatus: 'STOPPED', exitCode: 0 },
    ]);
    expect(await runServerlessOneOffCommand(INPUT, aws.deps)).toEqual({
      exitCode: 0,
      timedOut: false,
    });
    expect(aws.inputOf('CreateCluster')).toEqual({ clusterName: 'mh-oneoff' });
    expect(aws.inputOf('RegisterTaskDefinition')).toMatchObject({
      family: 'mh-oneoff',
      requiresCompatibilities: ['FARGATE'],
      networkMode: 'awsvpc',
      executionRoleArn: `arn:aws:iam::${ACCOUNT}:role/mh-oneoff-exec`,
      containerDefinitions: [
        { name: 'command', image: IMAGE, command: ['npx', 'prisma', 'migrate', 'deploy'] },
      ],
    });
    expect(aws.inputOf('RunTask')).toMatchObject({
      cluster: 'mh-oneoff',
      taskDefinition: REVISION,
      launchType: 'FARGATE',
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: ['subnet-1'],
          securityGroups: ['sg-1'],
          assignPublicIp: 'ENABLED',
        },
      },
    });
    // Read on a fixed interval until it stopped, then only deregistered.
    expect(aws.waits).toEqual([3000, 3000]);
    expect(aws.names().filter((n) => n === 'StopTask')).toEqual([]);
    expect(aws.inputOf('DeregisterTaskDefinition')).toEqual({ taskDefinition: REVISION });
  });

  it('hands the environment to the run and stores none on the task definition', async () => {
    const aws = account([{ lastStatus: 'STOPPED', exitCode: 0 }]);
    await runServerlessOneOffCommand(INPUT, aws.deps);
    expect(aws.inputOf('RunTask')['overrides']).toEqual({
      containerOverrides: [
        {
          name: 'command',
          environment: [
            { name: 'DATABASE_URL', value: DATABASE_URL },
            { name: 'NODE_ENV', value: 'production' },
          ],
        },
      ],
    });
    const registered = JSON.stringify(aws.inputOf('RegisterTaskDefinition'));
    expect(registered).not.toContain('environment');
    expect(registered).not.toContain('s3cret');
  });

  it('answers a non-zero exit code as it is', async () => {
    const aws = account([{ lastStatus: 'STOPPED', exitCode: 17 }]);
    expect(await runServerlessOneOffCommand(INPUT, aws.deps)).toEqual({
      exitCode: 17,
      timedOut: false,
    });
    expect(aws.names()).toContain('DeregisterTaskDefinition');
  });

  it('stops a command that outruns its timeout, waits for it, and says it timed out', async () => {
    // 30 s at one read every 3 s is eleven reads; it stops on the third after that.
    const running = Array.from({ length: 13 }, () => ({ lastStatus: 'RUNNING' }));
    const aws = account([...running, { lastStatus: 'STOPPED', exitCode: 137 }]);
    expect(await runServerlessOneOffCommand(INPUT, aws.deps)).toEqual({
      exitCode: null,
      timedOut: true,
    });
    const names = aws.names();
    expect(aws.inputOf('StopTask')).toEqual({ cluster: 'mh-oneoff', task: TASK });
    expect(names.filter((n) => n === 'StopTask')).toHaveLength(1);
    expect(names.slice(names.indexOf('StopTask') + 1)).toEqual([
      'DescribeTasks',
      'DescribeTasks',
      'DescribeTasks',
      'DeregisterTaskDefinition',
    ]);
  });

  it('bounds the wait for a stopped task that never reads stopped', async () => {
    const aws = account([{ lastStatus: 'RUNNING' }]);
    expect(await runServerlessOneOffCommand(INPUT, aws.deps)).toEqual({
      exitCode: null,
      timedOut: true,
    });
    expect(aws.waits.reduce((a, b) => a + b, 0)).toBe(120_000);
    expect(aws.names().at(-1)).toBe('DeregisterTaskDefinition');
  });

  it.each([
    ['the task stopped without an exit code', {}],
    ['ECS placed no task', { RunTask: { tasks: [], failures: [{ reason: 'CAPACITY' }] } }],
  ])('throws never_started when %s', async (_, answers) => {
    const aws = account([{ lastStatus: 'STOPPED' }], answers);
    const err = await caught(runServerlessOneOffCommand(INPUT, aws.deps));
    expect(err).toBeInstanceOf(ReleaseCommandNotStartedError);
    expect(err).toMatchObject({
      code: 'HOSTING_RELEASE_COMMAND_NOT_STARTED',
      target: 'serverless',
      reason: 'never_started',
    });
    expect(aws.names().at(-1)).toBe('DeregisterTaskDefinition');
  });

  it('refuses an account with no default network before it registers anything', async () => {
    const aws = account([{ lastStatus: 'STOPPED' }], { DescribeSubnets: { Subnets: [] } });
    const err = await caught(runServerlessOneOffCommand(INPUT, aws.deps));
    expect(err).toMatchObject({ reason: 'network_unavailable' });
    expect(aws.names()).toEqual(['DescribeSubnets']);
  });

  it.each([
    ['another account', `999999999999.dkr.ecr.${REGION}.amazonaws.com/mh/repo1/production:a`],
    ['another region', `${ACCOUNT}.dkr.ecr.eu-west-1.amazonaws.com/mh/repo1/production:a`],
    ['another root', `${REGISTRY}/motir/core:a`],
    ['the bare root', `${REGISTRY}/mh/`],
    ['a path out of the root', `${REGISTRY}/mh/../motir:a`],
    ['a public image', 'docker.io/library/node:24'],
  ])('refuses an image of %s before any AWS call', async (_, imageRef) => {
    const aws = account([{ lastStatus: 'STOPPED', exitCode: 0 }]);
    const err = await caught(runServerlessOneOffCommand({ ...INPUT, imageRef }, aws.deps));
    expect(err).toBeInstanceOf(ReleaseCommandImageRefusedError);
    expect(err).toMatchObject({
      code: 'HOSTING_RELEASE_COMMAND_IMAGE_REFUSED',
      target: 'serverless',
    });
    expect(err!.message).not.toContain(imageRef);
    expect(aws.calls).toEqual([]);
  });

  it('stops the task and deregisters the revision when a read throws', async () => {
    const aws = account([], { DescribeTasks: refusal('ServerException') });
    const err = await caught(runServerlessOneOffCommand(INPUT, aws.deps));
    expect(err).toBeInstanceOf(OrchestratorApiError);
    expect(err!.message).toContain('ecs: ServerException');
    expect(JSON.stringify(err) + err!.message).not.toContain('s3cret');
    expect(aws.names().slice(-2)).toEqual(['StopTask', 'DeregisterTaskDefinition']);
  });

  it('a teardown that is refused does not hide how the command ended', async () => {
    const aws = account([{ lastStatus: 'STOPPED', exitCode: 0 }], {
      DeregisterTaskDefinition: refusal('AccessDeniedException'),
    });
    expect(await runServerlessOneOffCommand(INPUT, aws.deps)).toMatchObject({ exitCode: 0 });
    const failing = account([], {
      RunTask: { tasks: [{ taskArn: TASK }] },
      DescribeTasks: refusal('ServerException'),
      StopTask: refusal('AccessDeniedException'),
    });
    const err = await caught(runServerlessOneOffCommand(INPUT, failing.deps));
    expect(err!.message).toContain('ServerException');
    expect(failing.names().at(-1)).toBe('DeregisterTaskDefinition');
  });

  it('reads the account from the environment and the real clock by default', async () => {
    vi.stubEnv('MOTIR_HOSTING_AWS_SERVERLESS_ROLE_ARN', '');
    await expect(runServerlessOneOffCommand(INPUT)).rejects.toBeInstanceOf(
      OrchestratorNotConfiguredError,
    );
    vi.stubEnv('MOTIR_HOSTING_AWS_SERVERLESS_ROLE_ARN', CONFIG.roleArn);
    vi.stubEnv('MOTIR_HOSTING_AWS_REGION', REGION);
    vi.useFakeTimers();
    const aws = account([{ lastStatus: 'RUNNING' }, { lastStatus: 'STOPPED', exitCode: 0 }]);
    const run = runServerlessOneOffCommand(INPUT, { clientFactory: aws.deps.clientFactory });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await run).toEqual({ exitCode: 0, timedOut: false });
  });
});

describe('the fake one-off runner', () => {
  it('succeeds by default, answers what the next call was armed with, and records each', async () => {
    const fake = createFakeServerlessOneOffRunner();
    expect(await fake.run(INPUT)).toEqual({ exitCode: 0, timedOut: false });
    fake.setNextResult({ exitCode: null, timedOut: true });
    expect(await fake.run(INPUT)).toEqual({ exitCode: null, timedOut: true });
    fake.failNext(new ReleaseCommandNotStartedError('serverless', 'never_started'));
    await expect(fake.run(INPUT)).rejects.toBeInstanceOf(ReleaseCommandNotStartedError);
    expect(await fake.run(INPUT)).toEqual({ exitCode: 0, timedOut: false });
    expect(fake.calls).toEqual([INPUT, INPUT, INPUT, INPUT]);
  });
});
