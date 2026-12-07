import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DescribeServicesCommand,
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  UpdateServiceCommand,
} from '@aws-sdk/client-ecs';
import { createEcsServiceWakeRepository } from '@/lib/awsServices/ecsServiceWakeRepository';

// THE SERVICE WAKE'S AWS LEAF (MOTIR-12657). The SDK client is driven at its
// `send`, the one seam every command goes through, as the Services page's
// reader test does: what is asserted is each command, its exact input, and the
// plain object the leaf answers with.

type Sent =
  | DescribeServicesCommand
  | UpdateServiceCommand
  | ListTasksCommand
  | DescribeTasksCommand;

function ecsAnswering(answer: (command: Sent) => unknown) {
  return vi
    .spyOn(ECSClient.prototype, 'send')
    .mockImplementation((async (command: Sent) => answer(command)) as never);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('describeService', () => {
  it('sends one DescribeServices for the one named service and answers its counts and status', async () => {
    const send = ecsAnswering(() => ({
      services: [
        {
          serviceName: 'motir-core-relay',
          status: 'ACTIVE',
          desiredCount: 0,
          runningCount: 1,
          pendingCount: 2,
        },
      ],
      failures: [],
    }));
    const read = await createEcsServiceWakeRepository().describeService(
      'motir-core',
      'motir-core-relay',
    );
    expect(read).toEqual({ status: 'ACTIVE', desiredCount: 0, runningCount: 1, pendingCount: 2 });
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]![0] as unknown as Sent;
    expect(command).toBeInstanceOf(DescribeServicesCommand);
    expect(command.input).toEqual({ cluster: 'motir-core', services: ['motir-core-relay'] });
  });

  it('reads absent counts as 0 and an absent status as UNKNOWN', async () => {
    ecsAnswering(() => ({ services: [{ serviceName: 'x' }] }));
    await expect(createEcsServiceWakeRepository().describeService('c', 'x')).resolves.toEqual({
      status: 'UNKNOWN',
      desiredCount: 0,
      runningCount: 0,
      pendingCount: 0,
    });
  });

  it('answers null when ECS reports the service MISSING', async () => {
    ecsAnswering(() => ({ services: [], failures: [{ arn: 'arn:x', reason: 'MISSING' }] }));
    await expect(createEcsServiceWakeRepository().describeService('c', 'gone')).resolves.toBeNull();
  });

  it('throws on any other failure, on an empty answer, and when the call itself fails', async () => {
    ecsAnswering(() => ({ services: [], failures: [{ arn: 'arn:x', reason: 'ACCESS_DENIED' }] }));
    await expect(createEcsServiceWakeRepository().describeService('c', 's')).rejects.toThrow(
      /ACCESS_DENIED/,
    );
    vi.restoreAllMocks();
    ecsAnswering(() => ({ services: [], failures: [{ arn: 'arn:x' }] }));
    await expect(createEcsServiceWakeRepository().describeService('c', 's')).rejects.toThrow(
      /no reason given/,
    );
    vi.restoreAllMocks();
    ecsAnswering(() => ({}));
    await expect(createEcsServiceWakeRepository().describeService('c', 's')).rejects.toThrow(
      /described nothing/,
    );
    vi.restoreAllMocks();
    ecsAnswering(() => {
      throw new Error('ThrottlingException');
    });
    await expect(createEcsServiceWakeRepository().describeService('c', 's')).rejects.toThrow(
      'ThrottlingException',
    );
  });
});

describe('listRunningTasks (MOTIR-12658)', () => {
  it('lists the RUNNING-desired tasks by service name, then describes them, as plain objects', async () => {
    const startedAt = new Date('2026-12-07T10:00:00Z');
    const send = ecsAnswering((command) =>
      command instanceof ListTasksCommand
        ? { taskArns: ['arn:task/1', 'arn:task/2'] }
        : {
            tasks: [
              { lastStatus: 'RUNNING', healthStatus: 'HEALTHY', startedAt, taskArn: 'arn:task/1' },
              {},
            ],
          },
    );
    const tasks = await createEcsServiceWakeRepository().listRunningTasks(
      'motir-core',
      'motir-codegraph-v2',
    );
    expect(tasks).toStrictEqual([
      { lastStatus: 'RUNNING', healthStatus: 'HEALTHY', startedAt },
      { lastStatus: 'UNKNOWN', healthStatus: 'UNKNOWN', startedAt: null },
    ]);
    const [list, describe] = send.mock.calls.map((call) => call[0] as unknown as Sent);
    expect(list).toBeInstanceOf(ListTasksCommand);
    expect(list!.input).toStrictEqual({
      cluster: 'motir-core',
      serviceName: 'motir-codegraph-v2',
      desiredStatus: 'RUNNING',
    });
    expect(describe).toBeInstanceOf(DescribeTasksCommand);
    expect(describe!.input).toStrictEqual({
      cluster: 'motir-core',
      tasks: ['arn:task/1', 'arn:task/2'],
    });
  });

  it('answers [] with no describe when nothing is listed', async () => {
    const send = ecsAnswering(() => ({}));
    await expect(createEcsServiceWakeRepository().listRunningTasks('c', 's')).resolves.toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('answers [] when the describe names no task', async () => {
    ecsAnswering((command) => (command instanceof ListTasksCommand ? { taskArns: ['a'] } : {}));
    await expect(createEcsServiceWakeRepository().listRunningTasks('c', 's')).resolves.toEqual([]);
  });

  it('throws when ECS refuses the read', async () => {
    ecsAnswering(() => {
      throw new Error('AccessDeniedException');
    });
    await expect(createEcsServiceWakeRepository().listRunningTasks('c', 's')).rejects.toThrow(
      'AccessDeniedException',
    );
  });
});

describe('raiseToOne', () => {
  it('sends one UpdateService with exactly the cluster, the service and desiredCount 1', async () => {
    const send = ecsAnswering(() => ({ service: {} }));
    const repository = createEcsServiceWakeRepository();
    await repository.raiseToOne('motir-core', 'motir-ai-planning');
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]![0] as unknown as Sent;
    expect(command).toBeInstanceOf(UpdateServiceCommand);
    expect(command.input).toStrictEqual({
      cluster: 'motir-core',
      service: 'motir-ai-planning',
      desiredCount: 1,
    });
    // The method takes no count: whatever is passed beyond the two names is ignored.
    expect(repository.raiseToOne.length).toBe(2);
  });

  it('throws when ECS refuses the update', async () => {
    ecsAnswering(() => {
      throw new Error('AccessDeniedException');
    });
    await expect(createEcsServiceWakeRepository().raiseToOne('c', 's')).rejects.toThrow(
      'AccessDeniedException',
    );
  });

  it('makes the client once, on first use, and reuses it', async () => {
    const send = ecsAnswering(() => ({ services: [{ status: 'ACTIVE' }] }));
    const repository = createEcsServiceWakeRepository();
    await repository.describeService('c', 's');
    await repository.raiseToOne('c', 's');
    expect(new Set(send.mock.contexts).size).toBe(1);
  });
});
