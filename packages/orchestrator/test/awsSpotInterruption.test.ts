import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAwsOrchestrator,
  createEc2Api,
  type ContainerSpec,
  type Ec2SdkClientFactory,
} from '../src/index';
import { AWS_SPOT_INTERRUPTION_STATUS_CODES, type Ec2SpotInstanceRequest } from '../src/index';
import { AwsEc2Fake, INSTANCE_INITIATED_CODE, SPOT_TERMINATION_CODE } from './contract/awsEc2Fake';
import { AWS_AMI_ID, AWS_ATTRIBUTION, AWS_SHARD_TAG, AWS_SPEC } from './contract/awsHarness';

// A CI runner EC2 RECLAIMED for Spot capacity (MOTIR-11728): the adapter's
// `describe` reads the instance's lifecycle and state-reason code while the
// terminated instance is still describable, and reports a provider-neutral
// `reclaimed` — over the in-memory EC2. Nothing reaches AWS.

const ZONES = ['us-east-1a', 'us-east-1b', 'us-east-1c'];
const TYPES = ['m6i.large', 'm7i.large'];

const SPOT_SPEC: ContainerSpec = { ...AWS_SPEC, capacity: 'spot' };

let ec2: AwsEc2Fake;

function adapter() {
  return createAwsOrchestrator({
    ec2,
    region: 'us-east-1',
    shardTag: AWS_SHARD_TAG,
    amiId: AWS_AMI_ID,
    spotInstanceTypes: TYPES,
  });
}

beforeEach(() => {
  ec2 = new AwsEc2Fake();
  ec2.seedShardNetwork(AWS_SHARD_TAG, ZONES);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a Spot instance EC2 reclaimed', () => {
  it('describes as terminal and reclaimed once terminated', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);
    expect(handle.capacity).toBe('spot');

    ec2.reclaimSpot(handle.id);
    const status = await orchestrator.describe(handle);

    expect(status).toMatchObject({ terminal: true, reclaimed: true, exists: false });
  });

  it('describes as terminal and reclaimed while still shutting down', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    ec2.reclaimSpot(handle.id, { holdShuttingDown: true });
    const status = await orchestrator.describe(handle);

    expect(status).toMatchObject({
      terminal: true,
      reclaimed: true,
      exists: true,
      state: 'shutting-down',
    });
  });

  it('cannot say why once EC2 has forgotten the instance — no reclaimed', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    ec2.reclaimSpot(handle.id);
    ec2.ageOut(handle.id);
    const status = await orchestrator.describe(handle);

    expect(status.terminal).toBe(true);
    expect(status).not.toHaveProperty('reclaimed');
  });

  it('a running Spot instance is not reclaimed', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    const status = await orchestrator.describe(handle);

    expect(status.terminal).toBe(false);
    expect(status).not.toHaveProperty('reclaimed');
  });
});

// MOTIR-12751: a reclaim shuts the guest down, the runner unit's ExecStopPost
// powers the VM off, and when that lands before EC2's own termination the state
// reason reads `Client.InstanceInitiatedShutdown` — on 2026-12-09, 16 of 26
// reclaims. EC2 wrote the interruption onto the Spot REQUEST at the notice, so
// the adapter reads it there.
describe('a Spot instance EC2 reclaimed after its VM powered itself off first', () => {
  it('describes as terminal and reclaimed once terminated', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    ec2.noticeSpotInterruption(handle.id);
    ec2.powerOff(handle.id);
    const status = await orchestrator.describe(handle);

    expect(ec2.instances.get(handle.id)!.stateReasonCode).toBe(INSTANCE_INITIATED_CODE);
    expect(status).toMatchObject({ terminal: true, reclaimed: true, exists: false });
  });

  it('describes as terminal and reclaimed while still shutting down', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    ec2.noticeSpotInterruption(handle.id);
    ec2.powerOff(handle.id, { holdShuttingDown: true });
    const status = await orchestrator.describe(handle);

    expect(status).toMatchObject({
      terminal: true,
      reclaimed: true,
      exists: true,
      state: 'shutting-down',
    });
  });

  it.each([...AWS_SPOT_INTERRUPTION_STATUS_CODES])(
    'counts the request status %s as a reclaim',
    async (statusCode) => {
      const orchestrator = adapter();
      const handle = await orchestrator.provision(SPOT_SPEC);

      ec2.noticeSpotInterruption(handle.id, statusCode);
      ec2.powerOff(handle.id);

      expect(await orchestrator.describe(handle)).toMatchObject({ reclaimed: true });
    },
  );

  it('reads the request only for an ended Spot instance without the Spot code', async () => {
    const orchestrator = adapter();
    const live = await orchestrator.provision(SPOT_SPEC);
    const reclaimedByCode = await orchestrator.provision(SPOT_SPEC);
    const onDemand = await orchestrator.provision(AWS_SPEC);
    const poweredOff = await orchestrator.provision(SPOT_SPEC);

    ec2.reclaimSpot(reclaimedByCode.id);
    ec2.powerOff(onDemand.id);
    ec2.noticeSpotInterruption(poweredOff.id);
    ec2.powerOff(poweredOff.id);
    for (const handle of [live, reclaimedByCode, onDemand, poweredOff]) {
      await orchestrator.describe(handle);
    }

    const reads = ec2.calls.filter((c) => c.method === 'describeSpotInstanceRequests');
    expect(reads).toEqual([
      {
        method: 'describeSpotInstanceRequests',
        input: [ec2.instances.get(poweredOff.id)!.spotInstanceRequestId],
      },
    ]);
  });
});

describe('a Spot request that cannot be read is not a reclaim, and not a failed read', () => {
  it('a refused read (the role lacks the permission) answers not reclaimed and warns', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    ec2.noticeSpotInterruption(handle.id);
    ec2.powerOff(handle.id);
    ec2.failNext('describeSpotInstanceRequests', 'UnauthorizedOperation', 403);
    const status = await orchestrator.describe(handle);

    expect(status.terminal).toBe(true);
    expect(status).not.toHaveProperty('reclaimed');
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).toContain('UnauthorizedOperation');
  });

  it('a request EC2 no longer knows answers not reclaimed', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    ec2.powerOff(handle.id);
    ec2.spotRequests.clear();
    const status = await orchestrator.describe(handle);

    expect(status.terminal).toBe(true);
    expect(status).not.toHaveProperty('reclaimed');
  });

  it('a failure that is not an EC2 error answers not reclaimed', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);
    ec2.powerOff(handle.id);
    vi.spyOn(ec2, 'describeSpotInstanceRequests').mockRejectedValueOnce(
      new Error('socket hang up'),
    );

    const status = await orchestrator.describe(handle);

    expect(status).not.toHaveProperty('reclaimed');
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).toContain('unknown');
  });

  it('an ended Spot instance that names no request and has none answers not reclaimed, looked up by instance id (MOTIR-12868)', async () => {
    const orchestrator = adapter();
    const id = ec2.plantInstance({
      tags: [],
      state: 'terminated',
      instanceLifecycle: 'spot',
      stateReasonCode: INSTANCE_INITIATED_CODE,
    });

    const status = await orchestrator.describe({
      id,
      provider: 'aws',
      region: 'us-east-1',
      createdAt: new Date(),
    });

    expect(status).not.toHaveProperty('reclaimed');
    expect(ec2.calls.filter((c) => c.method === 'describeSpotInstanceRequests')).toEqual([
      { method: 'describeSpotInstanceRequests', input: { instanceId: id } },
    ]);
  });

  it('an ended Spot instance with no state reason and a request EC2 forgot answers not reclaimed', async () => {
    const orchestrator = adapter();
    const id = ec2.plantInstance({
      tags: [],
      state: 'shutting-down',
      instanceLifecycle: 'spot',
      spotInstanceRequestId: 'sir-forgotten',
    });

    const status = await orchestrator.describe({
      id,
      provider: 'aws',
      region: 'us-east-1',
      createdAt: new Date(),
    });

    expect(status).toMatchObject({ terminal: true, state: 'shutting-down' });
    expect(status).not.toHaveProperty('reclaimed');
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).toContain(
      'InvalidSpotInstanceRequestID.NotFound',
    );
  });

  it('a request whose answer carries no status code answers not reclaimed', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);
    ec2.powerOff(handle.id);
    const empty: Ec2SpotInstanceRequest = {
      spotInstanceRequestId: 'sir-1',
      state: 'closed',
      statusCode: null,
      instanceId: handle.id,
    };
    vi.spyOn(ec2, 'describeSpotInstanceRequests').mockResolvedValueOnce([empty]);

    expect(await orchestrator.describe(handle)).not.toHaveProperty('reclaimed');
  });
});

describe('an instance that ended any other way is never reclaimed', () => {
  it('an on-demand instance terminated by our own teardown', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(AWS_SPEC);
    expect(handle.capacity).toBeUndefined();

    await orchestrator.teardown(handle, 'job_completed', AWS_ATTRIBUTION);
    const status = await orchestrator.describe(handle);

    expect(status.terminal).toBe(true);
    expect(status).not.toHaveProperty('reclaimed');
  });

  it('a Spot instance terminated by our own teardown', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    await orchestrator.teardown(handle, 'job_completed', AWS_ATTRIBUTION);
    const status = await orchestrator.describe(handle);

    expect(status.terminal).toBe(true);
    expect(status).not.toHaveProperty('reclaimed');
  });

  it('a Spot instance shutting down after our own terminate', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    ec2.holdNextTerminate = true;
    await orchestrator.teardown(handle, 'job_completed', AWS_ATTRIBUTION);
    const status = await orchestrator.describe(handle);

    expect(status).toMatchObject({ terminal: true, state: 'shutting-down' });
    expect(status).not.toHaveProperty('reclaimed');
  });

  it('a Spot instance terminated with any other state-reason code', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    ec2.reclaimSpot(handle.id, { code: 'Server.InternalError' });
    const status = await orchestrator.describe(handle);

    expect(status.terminal).toBe(true);
    expect(status).not.toHaveProperty('reclaimed');
  });

  it('a Spot instance that powered itself off at the end of its job', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    ec2.powerOff(handle.id);
    const status = await orchestrator.describe(handle);

    // The same state reason a reclaimed VM that powered off first carries; only
    // the request, which no notice moved, tells the two apart (MOTIR-12751).
    expect(ec2.instances.get(handle.id)!.stateReasonCode).toBe(INSTANCE_INITIATED_CODE);
    const requestId = ec2.instances.get(handle.id)!.spotInstanceRequestId!;
    expect(ec2.spotRequests.get(requestId)!.statusCode).toBe('instance-terminated-by-user');
    expect(status.terminal).toBe(true);
    expect(status).not.toHaveProperty('reclaimed');
  });

  it('an on-demand instance that powered itself off is never asked about a Spot request', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(AWS_SPEC);

    ec2.powerOff(handle.id);
    const status = await orchestrator.describe(handle);

    expect(status).not.toHaveProperty('reclaimed');
    expect(ec2.calls.some((c) => c.method === 'describeSpotInstanceRequests')).toBe(false);
  });

  it('an on-demand instance carrying the Spot termination code', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(AWS_SPEC);

    ec2.reclaimSpot(handle.id, { code: SPOT_TERMINATION_CODE });
    const status = await orchestrator.describe(handle);

    expect(status.terminal).toBe(true);
    expect(status).not.toHaveProperty('reclaimed');
  });
});

describe('the port carries no AWS name', () => {
  it('a reclaimed status names neither the lifecycle nor the state-reason code', async () => {
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);

    ec2.reclaimSpot(handle.id);
    const status = await orchestrator.describe(handle);
    const serialised = JSON.stringify({ status, handle });

    expect(serialised).not.toContain('Server.SpotInstanceTermination');
    expect(serialised).not.toContain('instanceLifecycle');
    expect(serialised).not.toContain('stateReasonCode');
  });
});

describe('the EC2 client reads the structured fields', () => {
  function stub(answer: unknown) {
    const factory: Ec2SdkClientFactory = () => ({
      async send() {
        return answer;
      },
    });
    return createEc2Api(
      { accessKeyId: 'AKID', secretAccessKey: 'secret', region: 'us-east-1' },
      factory,
    );
  }

  it('maps SpotInstanceRequestId, and a Spot request’s status code', async () => {
    const described = stub({
      Reservations: [
        {
          Instances: [
            { InstanceId: 'i-1', State: { Name: 'terminated' }, SpotInstanceRequestId: 'sir-1' },
          ],
        },
      ],
    });
    const { instances } = await described.describeInstances({ instanceIds: ['i-1'] });
    expect(instances[0]).toMatchObject({ spotInstanceRequestId: 'sir-1' });

    const requests = stub({
      SpotInstanceRequests: [
        {
          SpotInstanceRequestId: 'sir-1',
          State: 'closed',
          Status: { Code: 'instance-terminated-no-capacity' },
          InstanceId: 'i-1',
        },
        { SpotInstanceRequestId: 'sir-2' },
      ],
    });
    expect(await requests.describeSpotInstanceRequests(['sir-1', 'sir-2'])).toEqual([
      {
        spotInstanceRequestId: 'sir-1',
        state: 'closed',
        statusCode: 'instance-terminated-no-capacity',
        instanceId: 'i-1',
      },
      { spotInstanceRequestId: 'sir-2', state: '', statusCode: null, instanceId: null },
    ]);
    expect(await stub({}).describeSpotInstanceRequests(['sir-3'])).toEqual([]);
  });

  it('maps StateReason.Code and InstanceLifecycle', async () => {
    const ec2Api = stub({
      Reservations: [
        {
          Instances: [
            {
              InstanceId: 'i-1',
              State: { Name: 'terminated' },
              StateReason: { Code: 'Server.SpotInstanceTermination', Message: 'm' },
              InstanceLifecycle: 'spot',
            },
            { InstanceId: 'i-2', State: { Name: 'running' } },
          ],
        },
      ],
    });

    const { instances } = await ec2Api.describeInstances({ instanceIds: ['i-1', 'i-2'] });

    expect(instances[0]).toMatchObject({
      stateReasonCode: 'Server.SpotInstanceTermination',
      instanceLifecycle: 'spot',
    });
    expect(instances[1]).not.toHaveProperty('stateReasonCode');
    expect(instances[1]).not.toHaveProperty('instanceLifecycle');
  });
});
