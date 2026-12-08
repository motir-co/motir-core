import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ecsTaskReplacementProbe } from '@/lib/agentTerminal/relay/ecs/ecsTaskReplacement';
import {
  createTaskReplacementProbe,
  TaskReplacementReadFailed,
} from '@/lib/agentTerminal/relay/taskReplacement';

// HAS A DEPLOYMENT REPLACED THIS RELAY TASK? (MOTIR-12649) The relay lets its
// scale-in protection go once its task's deployment is no longer the service's
// PRIMARY one, so a deploy is never held by an open terminal. The metadata
// endpoint is a fake fetch; the ECS reads are fakes, and the SDK client is mocked
// for the default probe.

const { sent, sdk } = vi.hoisted(() => ({
  sent: [] as { name: string; input: unknown; region: string | undefined }[],
  sdk: { answers: [] as unknown[] },
}));

vi.mock('@aws-sdk/client-ecs', () => {
  class Command {
    constructor(readonly input: unknown) {}
  }
  class DescribeTasksCommand extends Command {}
  class DescribeServicesCommand extends Command {}
  class ECSClient {
    constructor(readonly config: { region?: string }) {}
    async send(command: Command) {
      sent.push({
        name: command.constructor.name,
        input: command.input,
        region: this.config.region,
      });
      return sdk.answers.shift();
    }
  }
  return { ECSClient, DescribeTasksCommand, DescribeServicesCommand };
});

const META = 'http://169.254.170.2/v4/abc-123';
const TASK = 'arn:aws:ecs:eu-west-1:111122223333:task/core/0123456789abcdef';
const OLD = 'ecs-svc/1111111111111111111';
const NEW = 'ecs-svc/2222222222222222222';

let metadata: { status: number; body: unknown };
let fetched: string[];
const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  fetched.push(String(url));
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  return new Response(
    typeof metadata.body === 'string' ? metadata.body : JSON.stringify(metadata.body),
    { status: metadata.status },
  );
}) as typeof globalThis.fetch;

let task: { startedBy?: string; group?: string } | null;
let deployments: { id?: string; status?: string }[] | null;
let taskReads: unknown[];
let serviceReads: unknown[];

const probe = (metadataUri = META) =>
  createTaskReplacementProbe({
    metadataUri,
    fetch: fakeFetch,
    describeTask: async (input) => {
      taskReads.push(input);
      return task;
    },
    describeDeployments: async (input) => {
      serviceReads.push(input);
      return deployments;
    },
  });

const codeOf = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TaskReplacementReadFailed);
  return (err as InstanceType<typeof TaskReplacementReadFailed>).code;
};

beforeEach(() => {
  metadata = { status: 200, body: { Cluster: 'core', TaskARN: TASK } };
  fetched = [];
  task = { startedBy: OLD, group: 'service:core-relay' };
  deployments = [
    { id: OLD, status: 'PRIMARY' },
    { id: '0', status: 'INACTIVE' },
  ];
  taskReads = [];
  serviceReads = [];
  sent.length = 0;
  sdk.answers = [];
});

describe('the probe', () => {
  it('is not replaced while its own deployment is PRIMARY, and reads its identity once', async () => {
    const isReplaced = probe(`${META}/`);
    expect(await isReplaced()).toBe(false);
    expect(await isReplaced()).toBe(false);
    expect(fetched).toEqual([`${META}/task`]);
    expect(taskReads).toEqual([{ region: 'eu-west-1', cluster: 'core', task: TASK }]);
    expect(serviceReads).toEqual([
      { region: 'eu-west-1', cluster: 'core', service: 'core-relay' },
      { region: 'eu-west-1', cluster: 'core', service: 'core-relay' },
    ]);
  });

  it('is replaced once a newer deployment is PRIMARY', async () => {
    const isReplaced = probe();
    expect(await isReplaced()).toBe(false);
    deployments = [
      { id: NEW, status: 'PRIMARY' },
      { id: OLD, status: 'ACTIVE' },
    ];
    expect(await isReplaced()).toBe(true);
  });

  it('a task no service deployment started is never replaced, and reads no service', async () => {
    task = { startedBy: 'someone', group: 'family:core-relay' };
    expect(await probe()()).toBe(false);
    task = { group: 'service:core-relay' };
    expect(await probe()()).toBe(false);
    task = { startedBy: OLD };
    expect(await probe()()).toBe(false);
    expect(serviceReads).toEqual([]);
  });

  it('throws a coded failure on every read it cannot make, and reads again next time', async () => {
    metadata = { status: 404, body: 'gone' };
    expect(await codeOf(probe()())).toBe('METADATA_HTTP_404');
    metadata = { status: 200, body: 'not json' };
    expect(await codeOf(probe()())).toBe('METADATA_UNREADABLE');
    metadata = { status: 200, body: { Cluster: 'core', TaskARN: 'not-an-arn' } };
    expect(await codeOf(probe()())).toBe('METADATA_UNREADABLE');
    metadata = { status: 200, body: { Cluster: 7, TaskARN: TASK } };
    expect(await codeOf(probe()())).toBe('METADATA_UNREADABLE');
    metadata = { status: 200, body: { TaskARN: TASK } };
    expect(await codeOf(probe()())).toBe('METADATA_UNREADABLE');

    metadata = { status: 200, body: { Cluster: 'core', TaskARN: TASK } };
    task = null;
    const isReplaced = probe();
    expect(await codeOf(isReplaced())).toBe('TASK_NOT_FOUND');
    task = { startedBy: OLD, group: 'service:core-relay' };
    deployments = null;
    expect(await codeOf(isReplaced())).toBe('SERVICE_NOT_FOUND');
    deployments = [{ id: OLD, status: 'ACTIVE' }];
    expect(await codeOf(isReplaced())).toBe('NO_PRIMARY_DEPLOYMENT');
    deployments = [{ id: OLD, status: 'PRIMARY' }];
    expect(await isReplaced()).toBe(false);
  });

  it('carries no ARN or name in what it throws', async () => {
    task = null;
    const err = (await probe()().catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('task replacement read failed');
    expect(err.name).toBe('TaskReplacementReadFailed');
  });
});

describe('the ECS probe', () => {
  it('describes its own task, then its service, in the region its ARN names', async () => {
    sdk.answers = [
      { tasks: [{ startedBy: OLD, group: 'service:core-relay' }] },
      { services: [{ deployments: [{ id: NEW, status: 'PRIMARY' }] }] },
      { services: [{ deployments: [{ id: OLD, status: 'PRIMARY' }] }] },
    ];
    const isReplaced = ecsTaskReplacementProbe(META, fakeFetch);
    expect(await isReplaced()).toBe(true);
    expect(await isReplaced()).toBe(false);
    expect(sent).toEqual([
      {
        name: 'DescribeTasksCommand',
        input: { cluster: 'core', tasks: [TASK] },
        region: 'eu-west-1',
      },
      {
        name: 'DescribeServicesCommand',
        input: { cluster: 'core', services: ['core-relay'] },
        region: 'eu-west-1',
      },
      {
        name: 'DescribeServicesCommand',
        input: { cluster: 'core', services: ['core-relay'] },
        region: 'eu-west-1',
      },
    ]);
  });

  it('answers ECS knowing neither as a coded failure', async () => {
    sdk.answers = [{ tasks: [] }];
    expect(await codeOf(ecsTaskReplacementProbe(META, fakeFetch)())).toBe('TASK_NOT_FOUND');
    sdk.answers = [{ tasks: [{ startedBy: OLD, group: 'service:core-relay' }] }, { services: [] }];
    expect(await codeOf(ecsTaskReplacementProbe(META, fakeFetch)())).toBe('SERVICE_NOT_FOUND');
  });
});
