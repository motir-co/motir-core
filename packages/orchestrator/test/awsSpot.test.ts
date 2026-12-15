import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AWS_PERMISSION_REFUSAL_CODE,
  AWS_QUOTA_CODES,
  AWS_SPOT_FLEET_TEMPLATE_PREFIX,
  AWS_SPOT_LIMIT_CODES,
  AWS_SPOT_OUT_OF_STOCK_CODES,
  AWS_THROTTLED_CODES,
  Ec2ApiError,
  OrchestratorCapacityError,
  OrchestratorNotConfiguredError,
  awsSpotFleetMove,
  awsSpotRefusal,
  createAwsOrchestrator,
  isAwsCapacityCode,
  type AwsOrchestratorConfig,
  type ContainerSpec,
  type Ec2Api,
} from '../src/index';
import { AwsEc2Fake } from './contract/awsEc2Fake';
import {
  AWS_AMI_ID,
  AWS_HOSTED_ENV,
  AWS_HOSTED_IMAGE,
  AWS_SHARD_TAG,
  AWS_SPEC,
} from './contract/awsHarness';

// A CI runner launched as SPOT, over the in-memory EC2. Nothing reaches AWS.
//
// MOTIR-12868: ONE instant, price-capacity-optimized EC2 Fleet over every type ×
// shard subnet, from a launch template deleted once the fleet answers — and its
// three fallbacks: no instance ⇒ on-demand at once, throttled ⇒ `throttled`, no
// grant ⇒ the walk. MOTIR-11716: that WALK — the ordered types, each type's zone
// walk on the Spot market, and the immediate on-demand fallback — now the
// permission fallback, so its tests run with the fleet's grants refused.

const ZONES = ['us-east-1a', 'us-east-1b', 'us-east-1c'];
const TYPES = ['m6i.large', 'm7i.large', 'm5.large'];

/** A value that must never surface in an error or a log line. */
const MARKER = 'MARKER-7f3c-should-never-leak';

const SPOT_SPEC: ContainerSpec = {
  ...AWS_SPEC,
  capacity: 'spot',
  env: { ...AWS_SPEC.env, ACTIONS_RUNNER_INPUT_JITCONFIG: `jit-${MARKER}` },
};

let ec2: AwsEc2Fake;
let warn: ReturnType<typeof vi.spyOn>;

function adapter(overrides: Partial<AwsOrchestratorConfig> = {}) {
  return createAwsOrchestrator({
    ec2,
    region: 'us-east-1',
    shardTag: AWS_SHARD_TAG,
    amiId: AWS_AMI_ID,
    spotInstanceTypes: TYPES,
    ...overrides,
  });
}

/** Every type of the list refused for Spot capacity in every zone. */
function refuseEverySpotType(code = 'InsufficientInstanceCapacity') {
  for (const instanceType of TYPES) ec2.refuseSpot({ instanceType, code });
}

async function refusal(promise: Promise<unknown>): Promise<Error> {
  return promise.then(
    () => {
      throw new Error('expected a refusal');
    },
    (err: Error) => err,
  );
}

function spotAttempts() {
  return ec2.launchAttempts().filter((a) => a.market === 'spot');
}

function onDemandAttempts() {
  return ec2.launchAttempts().filter((a) => a.market === 'on_demand');
}

/** Every warn line, as one string — what a log reader would see. */
function logged(): string {
  return JSON.stringify(warn.mock.calls);
}

beforeEach(() => {
  ec2 = new AwsEc2Fake();
  ec2.seedShardNetwork(AWS_SHARD_TAG, ZONES);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the permission fallback — a CI runner asking for Spot launches on the first type of the list', () => {
  beforeEach(() => ec2.denyFleet());

  it('sends ONE Spot RunInstances on the first type, one-time, terminate, no MaxPrice', async () => {
    const handle = await adapter().provision(SPOT_SPEC);

    expect(handle).toMatchObject({ provider: 'aws', region: 'us-east-1', capacity: 'spot' });
    expect(ec2.launchAttempts()).toEqual([
      expect.objectContaining({
        instanceType: 'm6i.large',
        market: 'spot',
        subnetId: `subnet-${AWS_SHARD_TAG}-us-east-1a`,
      }),
    ]);
    const request = ec2.requestOf(handle.id);
    // The adapter asks for the Spot market and nothing else Spot-shaped: the
    // one-time / terminate options and the absent MaxPrice are the client's
    // fixed mapping of `market: 'spot'` (awsEc2Client.test.ts).
    expect(request.market).toBe('spot');
    expect(request).not.toHaveProperty('maxPrice');
    expect(request.instanceInitiatedShutdownBehavior).toBe('terminate');
  });

  it('tags the instance and its volume only — never a spot-instances-request', async () => {
    await adapter().provision(SPOT_SPEC);

    const [attempt] = ec2.launchAttempts();
    expect(attempt!.taggedResources).toEqual(['instance', 'volume']);
    expect(attempt!.taggedResources).not.toContain('spot-instances-request');
  });
});

describe('the permission fallback — the type walk', () => {
  beforeEach(() => ec2.denyFleet());

  it('moves to the next type once every zone refused the first, each type once per zone, each attempt its own token', async () => {
    ec2.refuseSpot({ instanceType: 'm6i.large' });

    const handle = await adapter().provision(SPOT_SPEC);

    expect(handle.capacity).toBe('spot');
    expect(ec2.requestOf(handle.id).instanceType).toBe('m7i.large');
    const attempts = ec2.launchAttempts();
    expect(attempts.map((a) => [a.instanceType, a.subnetId])).toEqual([
      ['m6i.large', `subnet-${AWS_SHARD_TAG}-us-east-1a`],
      ['m6i.large', `subnet-${AWS_SHARD_TAG}-us-east-1b`],
      ['m6i.large', `subnet-${AWS_SHARD_TAG}-us-east-1c`],
      ['m7i.large', `subnet-${AWS_SHARD_TAG}-us-east-1a`],
    ]);
    expect(attempts.every((a) => a.market === 'spot')).toBe(true);
    expect(new Set(attempts.map((a) => a.clientToken)).size).toBe(attempts.length);
  });

  it('a zone-local refusal moves to the next zone of the same type first', async () => {
    ec2.refuseSpot({
      instanceType: 'm6i.large',
      zone: 'us-east-1a',
      code: 'UnfulfillableCapacity',
    });

    const handle = await adapter().provision(SPOT_SPEC);

    expect(handle.capacity).toBe('spot');
    expect(ec2.launchAttempts().map((a) => [a.instanceType, a.subnetId])).toEqual([
      ['m6i.large', `subnet-${AWS_SHARD_TAG}-us-east-1a`],
      ['m6i.large', `subnet-${AWS_SHARD_TAG}-us-east-1b`],
    ]);
  });

  it('walks the list in order to its last type', async () => {
    ec2.refuseSpot({ instanceType: 'm6i.large' });
    ec2.refuseSpot({ instanceType: 'm7i.large' });

    const handle = await adapter().provision(SPOT_SPEC);

    expect(ec2.requestOf(handle.id).instanceType).toBe('m5.large');
    expect(spotAttempts().map((a) => a.instanceType)).toEqual([
      ...Array(3).fill('m6i.large'),
      ...Array(3).fill('m7i.large'),
      'm5.large',
    ]);
  });
});

describe('the permission fallback — no Spot to be had: ONE on-demand launch, at once', () => {
  beforeEach(() => ec2.denyFleet());

  it('every type refused in every zone → one on-demand provision on the adapter type, no timer awaited', async () => {
    vi.useFakeTimers();
    refuseEverySpotType();

    // Nothing advances the fake clock: a sleep anywhere in the walk would hang here.
    const handle = await adapter({ instanceType: 'm6i.large' }).provision(SPOT_SPEC);

    expect(vi.getTimerCount()).toBe(0);
    expect(handle.capacity).toBe('on_demand');
    expect(spotAttempts()).toHaveLength(TYPES.length * ZONES.length);
    expect(onDemandAttempts()).toEqual([
      expect.objectContaining({
        instanceType: 'm6i.large',
        subnetId: `subnet-${AWS_SHARD_TAG}-us-east-1a`,
      }),
    ]);
    expect(ec2.requestOf(handle.id)).not.toHaveProperty('market');
    expect(logged()).toContain('no Spot capacity of any type');
  });

  it.each(AWS_SPOT_LIMIT_CODES)(
    'the account Spot limit (%s) skips every remaining type and zone',
    async (code) => {
      ec2.failNextRunInstances({ code, market: 'spot' });

      const handle = await adapter().provision(SPOT_SPEC);

      expect(handle.capacity).toBe('on_demand');
      expect(spotAttempts()).toHaveLength(1);
      expect(onDemandAttempts()).toHaveLength(1);
      expect(logged()).toContain(code);
    },
  );

  it.each(['AuthFailure.ServiceLinkedRoleCreationNotPermitted', 'SpotMaxPriceTooLow', 'Unknown'])(
    'a Spot refusal that is no capacity code (%s) launches on-demand, logging the code only',
    async (code) => {
      ec2.failNextRunInstances({ code, market: 'spot' });

      const handle = await adapter().provision(SPOT_SPEC);

      expect(handle.capacity).toBe('on_demand');
      expect(spotAttempts()).toHaveLength(1);
      expect(onDemandAttempts()).toHaveLength(1);
      expect(logged()).toContain(code);
      expect(logged()).not.toContain(MARKER);
    },
  );

  it("never surfaces AWS's message, the user-data or the JIT config — in a log line or a thrown error", async () => {
    const userData = { seen: '' };
    const leaky: Ec2Api = new Proxy(ec2, {
      get(target, prop, receiver) {
        if (prop !== 'runInstances') return Reflect.get(target, prop, receiver);
        return async (input: Parameters<Ec2Api['runInstances']>[0]) => {
          userData.seen = input.userData;
          // A failure that is not an Ec2ApiError, its message echoing the request.
          if (input.market === 'spot') throw new Error(`AWS said ${MARKER} ${input.userData}`);
          throw new Ec2ApiError('VcpuLimitExceeded', 400, false);
        };
      },
    });

    const err = await refusal(adapter({ ec2: leaky }).provision(SPOT_SPEC));

    expect(err).toBeInstanceOf(OrchestratorCapacityError);
    expect(err).toMatchObject({ reason: 'quota_exceeded' });
    const surfaced = `${err.message} ${JSON.stringify(err)} ${logged()}`;
    expect(surfaced).toContain('UnknownError');
    expect(surfaced).not.toContain(MARKER);
    expect(userData.seen).not.toBe('');
    expect(surfaced).not.toContain(userData.seen);
    expect(surfaced).not.toContain('jit-');
  });

  it('a Spot attempt that keeps failing transiently is resent with its OWN token, then launches on-demand', async () => {
    const tokens: string[] = [];
    let failures = 0;
    const flaky: Ec2Api = new Proxy(ec2, {
      get(target, prop, receiver) {
        if (prop !== 'runInstances') return Reflect.get(target, prop, receiver);
        return async (input: Parameters<Ec2Api['runInstances']>[0]) => {
          if (input.market === 'spot') {
            tokens.push(input.clientToken);
            failures += 1;
            throw new Ec2ApiError('InternalError', 500, true);
          }
          return target.runInstances(input);
        };
      },
    });

    const handle = await adapter({ ec2: flaky }).provision(SPOT_SPEC);

    expect(failures).toBe(3);
    expect(new Set(tokens).size).toBe(1);
    expect(handle.capacity).toBe('on_demand');
  });
});

describe('the permission fallback — throttling is the account’s: one attempt, no on-demand call', () => {
  beforeEach(() => ec2.denyFleet());

  it.each(AWS_THROTTLED_CODES)('%s → throttled after one Spot attempt', async (code) => {
    ec2.failNextRunInstances({ code, market: 'spot' });

    const err = await refusal(adapter().provision(SPOT_SPEC));

    expect(err).toBeInstanceOf(OrchestratorCapacityError);
    expect(err).toMatchObject({ reason: 'throttled', providerCode: code, zone: 'us-east-1a' });
    expect(ec2.count('runInstances')).toBe(1);
    expect(onDemandAttempts()).toEqual([]);
    expect(ec2.liveInstanceIds()).toEqual([]);
  });
});

describe("the permission fallback — the on-demand fallback's own refusals are today's", () => {
  beforeEach(() => ec2.denyFleet());

  it.each([
    ...AWS_QUOTA_CODES.map((code) => [code, 'quota_exceeded'] as const),
    ['RequestLimitExceeded', 'throttled'] as const,
  ])('%s on the fallback → %s, as without Spot', async (code, reason) => {
    refuseEverySpotType();
    ec2.failNextRunInstances({ code, market: 'on_demand' });

    const err = await refusal(adapter().provision(SPOT_SPEC));

    expect(err).toBeInstanceOf(OrchestratorCapacityError);
    expect(err).toMatchObject({ provider: 'aws', reason, providerCode: code, retryable: true });
    expect(onDemandAttempts()).toHaveLength(1);
  });

  it('every zone out of stock → out_of_stock after the on-demand zone walk', async () => {
    for (const zone of ZONES) ec2.setZoneOutOfStock(zone);

    const err = await refusal(adapter().provision(SPOT_SPEC));

    expect(err).toBeInstanceOf(OrchestratorCapacityError);
    expect(err).toMatchObject({
      reason: 'out_of_stock',
      providerCode: 'InsufficientInstanceCapacity',
    });
    expect(spotAttempts()).toHaveLength(TYPES.length * ZONES.length);
    expect(onDemandAttempts()).toHaveLength(ZONES.length);
  });
});

// ── THE SPOT FLEET (MOTIR-12868) ─────────────────────────────────────────────

const SUBNETS = ZONES.map((zone) => `subnet-${AWS_SHARD_TAG}-${zone}`);
const SHARD_TAGS = [{ key: 'motir-shard', value: AWS_SHARD_TAG }];

/** Every template the launch created is gone again. */
function noTemplateLeft() {
  expect([...ec2.launchTemplates.keys()]).toEqual([]);
}

/** No call that could end a fleet — and so its instances — was ever made. */
function noFleetEnded() {
  expect(
    ec2.calls.map((c) => c.method).filter((m) => /fleet/i.test(m) && m !== 'createFleet'),
  ).toEqual([]);
}

describe('a CI runner asking for Spot launches through ONE instant EC2 Fleet', () => {
  it('sends one instant, price-capacity-optimized CreateFleet of one Spot unit over every type × shard subnet, and no RunInstances', async () => {
    const at = new Date('2026-12-14T12:00:00Z');
    const handle = await adapter({ now: () => at }).provision(SPOT_SPEC);

    expect(handle).toEqual({
      provider: 'aws',
      id: expect.stringMatching(/^i-/),
      region: 'us-east-1',
      createdAt: at,
      capacity: 'spot',
    });
    const [fleet, ...more] = ec2.fleetRequests();
    expect(more).toEqual([]);
    expect(fleet).toMatchObject({
      type: 'instant',
      totalTargetCapacity: 1,
      defaultTargetCapacityType: 'spot',
      spotAllocationStrategy: 'price-capacity-optimized',
      tags: SHARD_TAGS,
    });
    expect(fleet!.overrides).toEqual(
      TYPES.flatMap((instanceType) => SUBNETS.map((subnetId) => ({ instanceType, subnetId }))),
    );
    expect(ec2.count('runInstances')).toBe(0);
    expect(ec2.instances.get(handle.id)).toMatchObject({ instanceLifecycle: 'spot' });
  });

  it('launches from a template carrying exactly what a RunInstances launch sends for the same spec, plus the shard tag on the template', async () => {
    const spec: ContainerSpec = { ...SPOT_SPEC, dockerVolumeGb: 40 };
    const sent = await adapter().provision({ ...spec, capacity: 'on_demand' });
    const reference = ec2.requestOf(sent.id);
    ec2.clear();
    ec2.seedShardNetwork(AWS_SHARD_TAG, ZONES);

    await adapter({ clientToken: () => 'tok-1' }).provision(spec);

    const fleet = ec2.fleetRequests()[0]!;
    const template = ec2.templateRequest(fleet.launchTemplateId);
    expect(template).toEqual({
      clientToken: 'tok-1',
      name: `${AWS_SPOT_FLEET_TEMPLATE_PREFIX}tok-1`,
      imageId: reference.imageId,
      securityGroupIds: reference.securityGroupIds,
      userData: reference.userData,
      metadataOptions: {
        httpTokens: 'required',
        httpPutResponseHopLimit: 1,
        httpEndpoint: 'enabled',
      },
      instanceInitiatedShutdownBehavior: 'terminate',
      blockDeviceMappings: [
        { deviceName: '/dev/sdb', volumeSizeGb: 40, volumeType: 'gp3', deleteOnTermination: true },
      ],
      instanceTags: reference.tags,
      tags: SHARD_TAGS,
    });
    expect(template.metadataOptions).toEqual(reference.metadataOptions);
    expect(template.blockDeviceMappings).toEqual(reference.blockDeviceMappings);
    expect(template.instanceTags).toContainEqual(SHARD_TAGS[0]);
    expect(fleet.clientToken).toBe('tok-1');
  });

  it('EC2 picks among the pools: a refused type is never the one launched', async () => {
    ec2.refuseSpot({ instanceType: 'm6i.large' });

    const handle = await adapter().provision(SPOT_SPEC);

    expect(handle.capacity).toBe('spot');
    expect(ec2.requestOf(handle.id).instanceType).toBe('m7i.large');
    expect(ec2.count('createFleet')).toBe(1);
    expect(ec2.count('runInstances')).toBe(0);
  });

  it('resends a call that failed in transit with the SAME token, so no second template or fleet is made', async () => {
    let templateFailures = 0;
    let fleetFailures = 0;
    const flaky: Ec2Api = new Proxy(ec2, {
      get(target, prop, receiver) {
        if (prop === 'createLaunchTemplate') {
          return async (input: Parameters<Ec2Api['createLaunchTemplate']>[0]) => {
            const answer = await target.createLaunchTemplate(input);
            if (templateFailures++ === 0) throw new Ec2ApiError('InternalError', 500, true);
            return answer;
          };
        }
        if (prop === 'createFleet') {
          return async (input: Parameters<Ec2Api['createFleet']>[0]) => {
            const answer = await target.createFleet(input);
            if (fleetFailures++ === 0) throw new Ec2ApiError('InternalError', 500, true);
            return answer;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const handle = await adapter({ ec2: flaky }).provision(SPOT_SPEC);

    expect(handle.capacity).toBe('spot');
    const templates = ec2.calls.filter((c) => c.method === 'createLaunchTemplate');
    expect(templates).toHaveLength(2);
    expect(new Set(templates.map((c) => JSON.stringify(c.input))).size).toBe(1);
    expect(new Set(ec2.fleetRequests().map((f) => f.clientToken)).size).toBe(1);
    expect(ec2.liveInstanceIds()).toEqual([handle.id]);
    noTemplateLeft();
  });
});

describe('the template is deleted once the fleet answers — every path — and no fleet is ever ended', () => {
  it.each([
    ['an instance', () => {}, 'spot'],
    ['no instance', () => ec2.answerNextFleetWith(['InsufficientInstanceCapacity']), 'on_demand'],
    ['the grants refused on the fleet call', () => ec2.denyFleet('createFleet'), 'spot'],
    ['the grants refused per pool', () => ec2.denyFleet('pools'), 'spot'],
    [
      'a CreateFleet that throws',
      () => ec2.failNext('createFleet', 'InvalidParameterValue', 400),
      'on_demand',
    ],
  ] as const)('%s', async (_label, arrange, capacity) => {
    arrange();

    const handle = await adapter().provision(SPOT_SPEC);

    expect(handle.capacity).toBe(capacity);
    expect(ec2.count('createLaunchTemplate')).toBe(1);
    expect(ec2.count('deleteLaunchTemplate')).toBe(1);
    noTemplateLeft();
    noFleetEnded();
  });

  it('throttled', async () => {
    ec2.failNext('createFleet', 'RequestLimitExceeded', 503);

    await refusal(adapter().provision(SPOT_SPEC));

    expect(ec2.count('deleteLaunchTemplate')).toBe(1);
    noTemplateLeft();
    noFleetEnded();
  });

  it('a template EC2 refused to create is not deleted: there is none', async () => {
    ec2.denyFleet('createLaunchTemplate');

    await adapter().provision(SPOT_SPEC);

    expect(ec2.count('deleteLaunchTemplate')).toBe(0);
  });

  it('a template whose create was never answered is deleted by its name', async () => {
    const lost: Ec2Api = new Proxy(ec2, {
      get(target, prop, receiver) {
        if (prop !== 'createLaunchTemplate') return Reflect.get(target, prop, receiver);
        return async (input: Parameters<Ec2Api['createLaunchTemplate']>[0]) => {
          await target.createLaunchTemplate(input);
          throw new Ec2ApiError('InternalError', 500, true);
        };
      },
    });

    const handle = await adapter({ ec2: lost, clientToken: () => 'tok-2' }).provision(SPOT_SPEC);

    expect(handle.capacity).toBe('on_demand');
    expect(ec2.calls.filter((c) => c.method === 'deleteLaunchTemplate')).toEqual([
      {
        method: 'deleteLaunchTemplate',
        input: { launchTemplateName: `${AWS_SPOT_FLEET_TEMPLATE_PREFIX}tok-2` },
      },
    ]);
    noTemplateLeft();
  });

  it('a template already gone is no failure, and is not logged', async () => {
    const lost: Ec2Api = new Proxy(ec2, {
      get(target, prop, receiver) {
        if (prop !== 'createLaunchTemplate') return Reflect.get(target, prop, receiver);
        return async () => {
          throw new Ec2ApiError('InternalError', 500, true);
        };
      },
    });

    await adapter({ ec2: lost }).provision(SPOT_SPEC);

    expect(ec2.count('deleteLaunchTemplate')).toBe(1);
    expect(logged()).not.toContain('could not be deleted');
  });

  it('a delete that fails is logged by its code and the template id only, and the launch still answers', async () => {
    ec2.failNext('deleteLaunchTemplate', 'UnauthorizedOperation', 403);

    const handle = await adapter().provision(SPOT_SPEC);

    expect(handle.capacity).toBe('spot');
    const launchTemplateId = ec2.fleetRequests()[0]!.launchTemplateId;
    const line = warn.mock.calls.find((c: unknown[]) =>
      String(c[0]).includes('could not be deleted'),
    )!;
    expect(line[1]).toEqual({
      shardTag: AWS_SHARD_TAG,
      launchTemplateId,
      code: 'UnauthorizedOperation',
    });
    expect(logged()).not.toContain(MARKER);
  });
});

describe('a template delete that fails with no EC2 error', () => {
  it('is logged as UnknownError, and the launch still answers', async () => {
    const broken: Ec2Api = new Proxy(ec2, {
      get(target, prop, receiver) {
        if (prop !== 'deleteLaunchTemplate') return Reflect.get(target, prop, receiver);
        return async () => {
          throw new Error(`socket hang up ${MARKER}`);
        };
      },
    });

    const handle = await adapter({ ec2: broken }).provision(SPOT_SPEC);

    expect(handle.capacity).toBe('spot');
    const line = warn.mock.calls.find((c: unknown[]) =>
      String(c[0]).includes('could not be deleted'),
    )!;
    expect(line[1]).toMatchObject({ code: 'UnknownError' });
    expect(logged()).not.toContain(MARKER);
  });
});

describe('a fleet that launched nothing: ONE on-demand launch, at once', () => {
  it.each([...AWS_SPOT_OUT_OF_STOCK_CODES, ...AWS_SPOT_LIMIT_CODES, 'SomeCodeNobodyMapped'])(
    '%s from every pool → one on-demand launch through the zone walk',
    async (code) => {
      vi.useFakeTimers();
      ec2.answerNextFleetWith([code]);

      const handle = await adapter({ instanceType: 'm6i.large' }).provision(SPOT_SPEC);

      expect(vi.getTimerCount()).toBe(0);
      expect(handle.capacity).toBe('on_demand');
      expect(spotAttempts()).toEqual([]);
      expect(onDemandAttempts()).toEqual([
        expect.objectContaining({ instanceType: 'm6i.large', subnetId: SUBNETS[0] }),
      ]);
      expect(logged()).toContain('launched nothing');
      expect(logged()).toContain(code);
    },
  );

  it('every pool out of Spot → on-demand', async () => {
    refuseEverySpotType();

    const handle = await adapter().provision(SPOT_SPEC);

    expect(handle.capacity).toBe('on_demand');
    expect(spotAttempts()).toEqual([]);
    expect(onDemandAttempts()).toHaveLength(1);
  });

  it('every zone out of stock → out_of_stock after the on-demand zone walk, with no Spot walk', async () => {
    for (const zone of ZONES) ec2.setZoneOutOfStock(zone);

    const err = await refusal(adapter().provision(SPOT_SPEC));

    expect(err).toMatchObject({
      reason: 'out_of_stock',
      providerCode: 'InsufficientInstanceCapacity',
    });
    expect(spotAttempts()).toEqual([]);
    expect(onDemandAttempts()).toHaveLength(ZONES.length);
  });

  it('a call refused with a code that is no capacity, throttle or grant → on-demand', async () => {
    ec2.failNext('createLaunchTemplate', 'InvalidParameterValue', 400);

    const handle = await adapter().provision(SPOT_SPEC);

    expect(handle.capacity).toBe('on_demand');
    expect(ec2.count('createFleet')).toBe(0);
  });

  it('a failure that is no EC2 error → on-demand, logged as UnknownError', async () => {
    const broken: Ec2Api = new Proxy(ec2, {
      get(target, prop, receiver) {
        if (prop !== 'createFleet') return Reflect.get(target, prop, receiver);
        return async (input: Parameters<Ec2Api['createFleet']>[0]) => {
          throw new Error(`socket hang up ${MARKER} ${JSON.stringify(input)}`);
        };
      },
    });

    const handle = await adapter({ ec2: broken }).provision(SPOT_SPEC);

    expect(handle.capacity).toBe('on_demand');
    expect(logged()).toContain('UnknownError');
    expect(logged()).not.toContain(MARKER);
    noTemplateLeft();
  });

  it('a pool whose subnet is gone forgets the cached network', async () => {
    const orchestrator = adapter();
    ec2.answerNextFleetWith(['InvalidSubnetID.NotFound']);
    await orchestrator.provision(SPOT_SPEC);
    const reads = ec2.count('describeSubnets');

    await orchestrator.provision(SPOT_SPEC);

    expect(ec2.count('describeSubnets')).toBe(reads + 1);
  });
});

describe('a throttled fleet is the account’s: no on-demand call', () => {
  it.each([
    [
      'CreateLaunchTemplate refused',
      () => ec2.failNext('createLaunchTemplate', 'RequestLimitExceeded', 503),
    ],
    ['CreateFleet refused', () => ec2.failNext('createFleet', 'RequestLimitExceeded', 503)],
    [
      'a pool answering it',
      () => ec2.answerNextFleetWith(['InsufficientInstanceCapacity', 'RequestLimitExceeded']),
    ],
  ] as const)('%s → throttled', async (_label, arrange) => {
    arrange();

    const err = await refusal(adapter().provision(SPOT_SPEC));

    expect(err).toBeInstanceOf(OrchestratorCapacityError);
    expect(err).toMatchObject({
      reason: 'throttled',
      providerCode: 'RequestLimitExceeded',
      zone: null,
    });
    expect(ec2.count('runInstances')).toBe(0);
    expect(ec2.liveInstanceIds()).toEqual([]);
  });
});

describe('the role without the fleet grants runs today’s walk', () => {
  it.each([
    ['CreateLaunchTemplate', () => ec2.denyFleet('createLaunchTemplate')],
    ['CreateFleet', () => ec2.denyFleet('createFleet')],
    ['every pool', () => ec2.denyFleet('pools')],
    [
      'one pool among capacity codes',
      () => ec2.answerNextFleetWith(['InsufficientInstanceCapacity', 'UnauthorizedOperation']),
    ],
  ] as const)('UnauthorizedOperation on %s → the per-type Spot walk', async (_label, arrange) => {
    arrange();
    const types = vi.fn(async () => TYPES);

    const handle = await adapter({ spotInstanceTypes: types }).provision(SPOT_SPEC);

    expect(handle.capacity).toBe('spot');
    expect(spotAttempts()).toEqual([
      expect.objectContaining({ instanceType: 'm6i.large', subnetId: SUBNETS[0] }),
    ]);
    // The list is read once per launch, whichever way it launched.
    expect(types).toHaveBeenCalledTimes(1);
    const lines = warn.mock.calls.filter((c: unknown[]) =>
      String(c[0]).includes('cannot launch a Spot fleet'),
    );
    expect(lines).toEqual([
      [expect.any(String), { shardTag: AWS_SHARD_TAG, code: AWS_PERMISSION_REFUSAL_CODE }],
    ]);
  });

  it('a walk that finds no Spot either → on-demand', async () => {
    ec2.denyFleet();
    refuseEverySpotType();

    const handle = await adapter().provision(SPOT_SPEC);

    expect(handle.capacity).toBe('on_demand');
    expect(spotAttempts()).toHaveLength(TYPES.length * ZONES.length);
    expect(onDemandAttempts()).toHaveLength(1);
  });
});

describe('no AWS message and no user-data reaches a log line', () => {
  it('every object the new path logs carries codes, types, subnets or ids — never a message', async () => {
    ec2.answerNextFleetWith(['InsufficientInstanceCapacity']);
    await adapter().provision(SPOT_SPEC);
    ec2.denyFleet('pools');
    await adapter().provision(SPOT_SPEC);
    ec2.failNext('deleteLaunchTemplate', 'UnauthorizedOperation', 403);
    await adapter().provision(SPOT_SPEC);

    const objects = warn.mock.calls.map((c: unknown[]) => c[1] as Record<string, unknown>);
    expect(objects.length).toBeGreaterThanOrEqual(3);
    for (const object of objects) {
      expect(object).not.toHaveProperty('message');
      expect(object).not.toHaveProperty('errorMessage');
    }
    expect(logged()).not.toContain(MARKER);
    expect(logged()).not.toContain('jit-');
  });
});

describe('a fleet-launched Spot instance is still told apart when EC2 reclaims it', () => {
  it.each([true, false])(
    'naming its Spot request: %s — the Spot termination reason, the shutdown-first interruption, and a finished job',
    async (namesRequest) => {
      ec2.fleetNamesSpotRequest = namesRequest;
      const orchestrator = adapter();

      const reclaimedOutright = await orchestrator.provision(SPOT_SPEC);
      ec2.reclaimSpot(reclaimedOutright.id);
      expect(await orchestrator.describe(reclaimedOutright)).toMatchObject({ reclaimed: true });

      const poweredOffFirst = await orchestrator.provision(SPOT_SPEC);
      ec2.noticeSpotInterruption(poweredOffFirst.id);
      ec2.powerOff(poweredOffFirst.id);
      expect(await orchestrator.describe(poweredOffFirst)).toMatchObject({ reclaimed: true });

      const finished = await orchestrator.provision(SPOT_SPEC);
      ec2.powerOff(finished.id);
      expect(await orchestrator.describe(finished)).not.toHaveProperty('reclaimed');
    },
  );
});

describe('a fleet instance whose Spot request cannot be found by instance id', () => {
  it('a failed read answers not reclaimed, logged with no request id', async () => {
    ec2.fleetNamesSpotRequest = false;
    const orchestrator = adapter();
    const handle = await orchestrator.provision(SPOT_SPEC);
    ec2.powerOff(handle.id);
    ec2.failNext('describeSpotInstanceRequests', 'UnauthorizedOperation', 403);

    const status = await orchestrator.describe(handle);

    expect(status).not.toHaveProperty('reclaimed');
    const line = warn.mock.calls.find((c: unknown[]) =>
      String(c[0]).includes('could not read a Spot request'),
    )!;
    expect(line[1]).toMatchObject({
      instanceId: handle.id,
      spotInstanceRequestId: null,
      detail: 'UnauthorizedOperation',
    });
  });
});

describe('the Spot fleet move table', () => {
  it('reads the grant refusal first, then a throttle, then everything else as on-demand', () => {
    expect(awsSpotFleetMove(['RequestLimitExceeded', AWS_PERMISSION_REFUSAL_CODE])).toBe('walk');
    for (const code of AWS_THROTTLED_CODES) {
      expect(awsSpotFleetMove(['InsufficientInstanceCapacity', code])).toBe('throttled');
    }
    expect(awsSpotFleetMove([...AWS_SPOT_OUT_OF_STOCK_CODES, ...AWS_SPOT_LIMIT_CODES])).toBe(
      'on_demand',
    );
    expect(awsSpotFleetMove([])).toBe('on_demand');
    expect(awsSpotFleetMove(['unauthorizedoperation'])).toBe('on_demand');
  });
});

describe('nothing else is ever Spot', () => {
  const HOSTED_SPEC: ContainerSpec = {
    ...AWS_SPEC,
    workload: 'hosted_agent',
    workflowJobId: null,
    image: AWS_HOSTED_IMAGE,
    env: AWS_HOSTED_ENV,
    capacity: 'spot',
  };

  it.each([
    ['a CI runner with no capacity', AWS_SPEC],
    ['a CI runner asking on_demand', { ...AWS_SPEC, capacity: 'on_demand' as const }],
    ['a hosted agent asking spot', HOSTED_SPEC],
  ])('%s sends no market option, on the type it always sent', async (_label, spec) => {
    const types = vi.fn(async () => TYPES);

    const handle = await adapter({
      instanceType: 'm6i.large',
      spotInstanceTypes: types,
    }).provision(spec);

    expect(ec2.count('runInstances')).toBe(1);
    const request = ec2.requestOf(handle.id);
    expect(request.instanceType).toBe('m6i.large');
    expect(request).not.toHaveProperty('market');
    expect(handle).not.toHaveProperty('capacity');
    expect(types).not.toHaveBeenCalled();
  });

  it('an agent instance asking spot is refused before any EC2 call, as today', async () => {
    const spec: ContainerSpec = { ...HOSTED_SPEC, workload: 'agent_instance' };

    await expect(adapter().provision(spec)).rejects.toBeInstanceOf(OrchestratorNotConfiguredError);
    expect(ec2.count('runInstances')).toBe(0);
  });
});

describe('the Spot type list', () => {
  it('is read once per Spot launch when given as a read', async () => {
    const types = vi.fn(async () => ['m7i.large']);
    const orchestrator = adapter({ spotInstanceTypes: types });

    const first = await orchestrator.provision(SPOT_SPEC);
    const second = await orchestrator.provision(SPOT_SPEC);

    expect(types).toHaveBeenCalledTimes(2);
    expect(ec2.requestOf(first.id).instanceType).toBe('m7i.large');
    expect(ec2.requestOf(second.id).instanceType).toBe('m7i.large');
  });

  it.each([
    ['unset', { spotInstanceTypes: undefined }],
    ['empty', { spotInstanceTypes: [] }],
  ])('%s → straight to on-demand, with no Spot attempt and no log', async (_label, overrides) => {
    const handle = await adapter(overrides).provision(SPOT_SPEC);

    expect(handle.capacity).toBe('on_demand');
    expect(spotAttempts()).toEqual([]);
    expect(onDemandAttempts()).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a read that fails → on-demand, logged without its error', async () => {
    const handle = await adapter({
      spotInstanceTypes: async () => {
        throw new Error(MARKER);
      },
    }).provision(SPOT_SPEC);

    expect(handle.capacity).toBe('on_demand');
    expect(spotAttempts()).toEqual([]);
    expect(logged()).toContain('could not be read');
    expect(logged()).not.toContain(MARKER);
  });
});

describe('the Spot refusal table', () => {
  it('matches each code exactly', () => {
    for (const code of AWS_SPOT_OUT_OF_STOCK_CODES) expect(awsSpotRefusal(code)).toBe('next_zone');
    for (const code of AWS_SPOT_LIMIT_CODES) expect(awsSpotRefusal(code)).toBe('spot_limit');
    for (const code of AWS_THROTTLED_CODES) expect(awsSpotRefusal(code)).toBe('throttled');
    expect(awsSpotRefusal('insufficientinstancecapacity')).toBe('not_capacity');
    expect(awsSpotRefusal('VcpuLimitExceeded')).toBe('not_capacity');
  });

  it('counts every capacity code of either market as never resent', () => {
    for (const code of [
      ...AWS_QUOTA_CODES,
      ...AWS_THROTTLED_CODES,
      ...AWS_SPOT_OUT_OF_STOCK_CODES,
      ...AWS_SPOT_LIMIT_CODES,
    ]) {
      expect(isAwsCapacityCode(code)).toBe(true);
    }
    expect(isAwsCapacityCode('InternalError')).toBe(false);
  });
});
