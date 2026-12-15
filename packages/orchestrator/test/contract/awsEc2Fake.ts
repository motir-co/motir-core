import {
  Ec2ApiError,
  type Ec2Api,
  type Ec2AvailabilityZone,
  type Ec2CreateFleetInput,
  type Ec2CreateFleetResult,
  type Ec2DescribeInstancesInput,
  type Ec2Filter,
  type Ec2Image,
  type Ec2Instance,
  type Ec2InternetGateway,
  type Ec2LaunchTemplateInput,
  type Ec2SpotInstanceRequest,
  type Ec2RouteTable,
  type Ec2RunInstanceInput,
  type Ec2SecurityGroup,
  type Ec2Subnet,
  type Ec2Tag,
  type Ec2Volume,
  type Ec2Vpc,
} from '../../src/index';

// An in-memory EC2 (Story MOTIR-9270) — the AWS twin of the Fly harness's
// in-memory Machines API. It answers the `Ec2Api` calls, holds tags, and enforces
// the describe filters the adapter relies on (`tag:<key>`, `vpc-id`, `state`), so
// a test that passes here passes for the reason it would against EC2: the
// resource was FOUND by its tag, not handed back from a variable.
//
// Every call is recorded in `calls`, which is how a test counts creates.
//
// INSTANCES (MOTIR-9276) behave as EC2's do where the adapter depends on it:
// `RunInstances` answers a repeated `ClientToken` with the instance it already
// made; a launched instance reads `running` (or stays `pending`); a terminated one
// stays describable as `terminated` until it AGES OUT, after which its id is
// `InvalidInstanceID.NotFound`; and DescribeInstances pages by `maxResults`.
//
// VOLUMES and STOP / START (MOTIR-9469) are the agent instance's: each launch
// mapping becomes an EBS volume attached to the instance (`in-use`); a stop rests
// the instance `stopped` with EC2's `StateTransitionReason`; a start refreshes its
// `LaunchTime`, as EC2 does; a terminate deletes the delete-on-termination volumes
// and DETACHES the others (`available`); and DeleteVolume refuses an attached
// volume with `VolumeInUse`. Every instant is read from `now`, so a test moves
// the clock rather than sleeping.
//
// USER-DATA and TAG WRITES (MOTIR-9479) are the upkeep's: each instance keeps the
// user-data it was launched with (raw text), DescribeInstanceAttribute reads it,
// ModifyInstanceAttribute replaces it ONLY while the instance is `stopped`
// (`IncorrectInstanceState` otherwise, as EC2 refuses), CreateTags adds or
// overwrites tags on instances and volumes, and DescribeVolumes pages like
// DescribeInstances.
//
// REACH (MOTIR-9470): a running instance has a PUBLIC ADDRESS, a new one on
// every start and none while stopped; AuthorizeSecurityGroupIngress records one
// rule per (group, port, range) and answers a repeat `InvalidPermission.Duplicate`.
// A power-off follows the launch's `InstanceInitiatedShutdownBehavior`: `stop`
// leaves the VM `stopped`, the runner's `terminate` ends it. (The index VM that
// launched with `stop` and reported through its console was retired with
// MOTIR-12037.)
//
// THE SPOT FLEET (MOTIR-12868): CreateLaunchTemplate stores the template with
// its tags (a repeated ClientToken answers the same template, a taken name is
// refused), DeleteLaunchTemplate removes it by id or name, and an instant
// CreateFleet launches ONE instance from its template into the first override
// no standing Spot refusal or out-of-stock zone refuses — a Spot instance, with
// a Spot request id — reporting every refused pool in its errors. A test can
// refuse the grants (`denyFleet`), arrange one fleet's per-pool codes
// (`answerNextFleetWith`), or refuse a whole call (`failNext`). Its instance is
// no RunInstances attempt: `launchAttempts` lists RunInstances calls only.

export interface FakeCall {
  readonly method: string;
  readonly input: unknown;
}

interface Tagged {
  tags: Ec2Tag[];
}

type Attributes = Record<string, readonly string[]>;

function matches(filters: readonly Ec2Filter[], tags: readonly Ec2Tag[], attrs: Attributes) {
  return filters.every((f) => {
    if (f.name.startsWith('tag:')) {
      const key = f.name.slice('tag:'.length);
      return tags.some((t) => t.key === key && f.values.includes(t.value));
    }
    if (f.name === 'tag-key') return tags.some((t) => f.values.includes(t.key));
    const have = attrs[f.name];
    if (!have) throw new Error(`awsEc2Fake: unsupported filter ${f.name}`);
    return have.some((v) => f.values.includes(v));
  });
}

/** One arranged RunInstances refusal: the code, and — each optional — the zone,
 *  the market and the instance type a call must match to be refused. */
interface RunRefusal {
  readonly code: string;
  readonly zone?: string;
  readonly market?: 'spot' | 'on_demand';
  readonly instanceType?: string;
}

/** The HTTP status EC2 answers each arranged code with. */
const STATUS_BY_CODE: Record<string, number> = {
  InsufficientInstanceCapacity: 500,
  RequestLimitExceeded: 503,
};

export class AwsEc2Fake implements Ec2Api {
  readonly calls: FakeCall[] = [];
  zones: Ec2AvailabilityZone[] = [
    { zoneName: 'us-east-1a', state: 'available' },
    { zoneName: 'us-east-1b', state: 'available' },
    { zoneName: 'us-east-1c', state: 'available' },
  ];
  readonly vpcs = new Map<string, Ec2Vpc & Tagged>();
  readonly internetGateways = new Map<string, Ec2InternetGateway & Tagged>();
  readonly routeTables = new Map<string, Ec2RouteTable & Tagged>();
  readonly subnets = new Map<string, Ec2Subnet & Tagged>();
  readonly securityGroups = new Map<string, Ec2SecurityGroup & Tagged>();
  /** Every EBS volume that still exists, by id, with whether a terminate takes it. */
  readonly volumes = new Map<string, Ec2Volume & { deleteOnTermination: boolean }>();
  /** The clock every instant the fake stamps is read from. */
  now: () => Date = () => new Date();
  /** The next terminate leaves its instance `shutting-down`, holding its volumes,
   *  until {@link finishTermination}. */
  holdNextTerminate = false;
  /** The next stop leaves its instance `stopping` until {@link setState}. */
  holdNextStop = false;
  /** Each security group's inbound rules. */
  readonly ingressRules = new Map<
    string,
    Array<{ port: number; cidrIp: string; description: string }>
  >();
  private addressSeq = 0;
  /** Each instance's user-data, raw text, by id. */
  readonly userData = new Map<string, string>();
  /** The AMIs this account can see, by id — seeded by a test (MOTIR-10395). */
  readonly images = new Map<string, Ec2Image>();
  /** Every instance ever launched, terminated ones included, by id. */
  readonly instances = new Map<string, Ec2Instance & { request: Ec2RunInstanceInput }>();
  /** The instance each `ClientToken` made. */
  private readonly byToken = new Map<string, string>();
  /** The next launch stays `pending`. */
  leaveNextPending = false;
  /** The next launch's lag, consumed by the launch ({@link lagNextLaunch}). */
  private nextLaunchLag: { notFound: number; unmapped: number } | null = null;
  /** The by-id describes each lagging instance still has to wait out. */
  private readonly lags = new Map<string, { notFound: number; unmapped: number }>();
  /** The next RunInstances creates its instance and THEN fails — an ambiguous
   *  timeout. */
  private failNextAfterCreate: string | null = null;
  /** Every RunInstances the fake refused: where, with which token, the type and
   *  the market it asked for (MOTIR-11716). */
  readonly refusals: Array<{
    zone: string;
    clientToken: string;
    code: string;
    instanceType: string;
    market: 'spot' | 'on_demand';
  }> = [];
  /** Arranged RunInstances refusals, each consumed by the first call it matches. */
  private readonly arrangedRefusals: RunRefusal[] = [];
  /** Standing Spot refusals (MOTIR-11716): every Spot launch of the type (in the
   *  zone, when named) is refused with the code until cleared. */
  private readonly spotRefusals: Array<{ instanceType: string; zone?: string; code: string }> = [];
  /** Zones refusing every launch with InsufficientInstanceCapacity until cleared. */
  private readonly outOfStockZones = new Set<string>();
  private seq = 0;
  private readonly failures = new Map<string, string>();
  /** Each instance's serial console, as GetConsoleOutput reads it. */
  readonly consoles = new Map<string, string>();
  /** The one-time Spot request each Spot launch made, by request id (MOTIR-12751). */
  readonly spotRequests = new Map<string, Ec2SpotInstanceRequest>();
  /** Live launch templates by id, with the request that made each (MOTIR-12868). */
  readonly launchTemplates = new Map<string, Ec2LaunchTemplateInput>();
  /** Every template ever created, by id — deleted ones too. */
  private readonly everyTemplate = new Map<string, Ec2LaunchTemplateInput>();
  private readonly templatesByToken = new Map<string, string>();
  private readonly fleetsByToken = new Map<string, Ec2CreateFleetResult>();
  /** Where the runner role's missing fleet grants refuse, until {@link clear}. */
  private fleetDenial: 'createLaunchTemplate' | 'createFleet' | 'pools' | null = null;
  /** The per-pool codes the next CreateFleet answers with, launching nothing. */
  private nextFleetCodes: readonly string[] | null = null;
  /** Whether a fleet's Spot instance names its Spot request on a describe. EC2's
   *  documentation does not say (MOTIR-12868); false exercises the adapter's
   *  `instance-id` lookup. */
  fleetNamesSpotRequest = true;

  /**
   * EC2'S EVENTUAL CONSISTENCY for an instance it has just made (MOTIR-10826):
   * the next launch's instance answers its first `notFound` by-id describes with
   * `InvalidInstanceID.NotFound`, then lists without its block-device mapping
   * for `unmapped` more, and only then as it is. On 2026-11-09 real EC2 answered
   * NotFound to every describe CloudTrail showed sent the second after a launch.
   */
  lagNextLaunch(lag: { notFound?: number; unmapped?: number }): void {
    this.nextLaunchLag = { notFound: lag.notFound ?? 0, unmapped: lag.unmapped ?? 0 };
  }

  /** The next call of `method` throws an `Ec2ApiError` with `code`. */
  failNext(method: keyof Ec2Api, code = 'InternalError', httpStatus = 500): void {
    this.failures.set(method, `${code}|${httpStatus}`);
  }

  /** Forget everything: resources, instances, calls and arranged failures. */
  clear(): void {
    this.calls.length = 0;
    for (const map of [
      this.vpcs,
      this.internetGateways,
      this.routeTables,
      this.subnets,
      this.securityGroups,
      this.instances,
      this.byToken,
      this.volumes,
      this.userData,
      this.ingressRules,
      this.consoles,
      this.spotRequests,
      this.launchTemplates,
      this.everyTemplate,
      this.templatesByToken,
      this.fleetsByToken,
    ]) {
      map.clear();
    }
    this.fleetDenial = null;
    this.nextFleetCodes = null;
    this.fleetNamesSpotRequest = true;
    this.failures.clear();
    this.leaveNextPending = false;
    this.nextLaunchLag = null;
    this.lags.clear();
    this.holdNextTerminate = false;
    this.holdNextStop = false;
    this.now = () => new Date();
    this.failNextAfterCreate = null;
    this.arrangedRefusals.length = 0;
    this.spotRefusals.length = 0;
    this.outOfStockZones.clear();
    this.refusals.length = 0;
    this.seq = 0;
    this.addressSeq = 0;
  }

  /** A fresh public address, as EC2 assigns one at each start. */
  private nextAddress(): string {
    this.addressSeq += 1;
    return `203.0.113.${this.addressSeq}`;
  }

  /**
   * Put a shard's network in place directly, with FIXED ids — what the
   * pool-account definition builds (MOTIR-9845), without its calls: a VPC, an
   * attached internet gateway, a public route table, one subnet per zone and one
   * no-inbound group, all tagged `motir-shard=<shardTag>`.
   */
  seedShardNetwork(shardTag: string, zones: readonly string[] = ['us-east-1a', 'us-east-1b']) {
    const tags = [{ key: 'motir-shard', value: shardTag }];
    const vpcId = `vpc-${shardTag}`;
    this.vpcs.set(vpcId, { vpcId, cidrBlock: '10.40.0.0/16', tags });
    zones.forEach((zone, i) => {
      const subnetId = `subnet-${shardTag}-${zone}`;
      this.subnets.set(subnetId, {
        subnetId,
        vpcId,
        availabilityZone: zone,
        cidrBlock: `10.40.${i * 16}.0/20`,
        mapPublicIpOnLaunch: true,
        tags,
      });
    });
    const internetGatewayId = `igw-${shardTag}`;
    this.internetGateways.set(internetGatewayId, {
      internetGatewayId,
      attachedVpcIds: [vpcId],
      tags,
    });
    const routeTableId = `rtb-${shardTag}`;
    this.routeTables.set(routeTableId, {
      routeTableId,
      vpcId,
      routes: [
        { destinationCidrBlock: '10.40.0.0/16', gatewayId: 'local' },
        { destinationCidrBlock: '0.0.0.0/0', gatewayId: internetGatewayId },
      ],
      associatedSubnetIds: zones.map((z) => `subnet-${shardTag}-${z}`),
      tags,
    });
    const groupId = `sg-${shardTag}`;
    this.securityGroups.set(groupId, {
      groupId,
      groupName: `motir-runner-${shardTag}`,
      vpcId,
      ingressRuleCount: 0,
      tags,
    });
    return {
      vpcId,
      internetGatewayId,
      routeTableId,
      groupId,
      subnetIds: zones.map((z) => `subnet-${shardTag}-${z}`),
    };
  }

  /**
   * Refuse the next RunInstances with an AWS error `code` — in `zone` only, when
   * named. Each call queues one refusal; the HTTP status is the one EC2 sends for
   * that code (InsufficientInstanceCapacity 500, RequestLimitExceeded 503).
   */
  failNextRunInstances(refusal: RunRefusal): void {
    this.arrangedRefusals.push(refusal);
  }

  /**
   * Refuse every SPOT RunInstances of `instanceType` — in `zone` only, when
   * named — with `code` (default InsufficientInstanceCapacity), until
   * {@link clear}. An on-demand launch of the same type is not refused.
   */
  refuseSpot(refusal: { instanceType: string; zone?: string; code?: string }): void {
    this.spotRefusals.push({ ...refusal, code: refusal.code ?? 'InsufficientInstanceCapacity' });
  }

  /**
   * The runner role lacks the Spot fleet's grants (MOTIR-12868), until
   * {@link clear}: `createLaunchTemplate` (today's role, which holds no
   * template grant) or `createFleet` refuse the call with UnauthorizedOperation;
   * `pools` answers every override with it and launches nothing, as an instant
   * fleet reports a missing RunInstances-on-template grant.
   */
  denyFleet(at: 'createLaunchTemplate' | 'createFleet' | 'pools' = 'createLaunchTemplate'): void {
    this.fleetDenial = at;
  }

  /** The next CreateFleet launches nothing and answers each override with the
   *  next of `codes`, in turn. */
  answerNextFleetWith(codes: readonly string[]): void {
    this.nextFleetCodes = codes;
  }

  /** Every CreateFleet request sent, in order. */
  fleetRequests(): Ec2CreateFleetInput[] {
    return this.calls
      .filter((c) => c.method === 'createFleet')
      .map((c) => c.input as Ec2CreateFleetInput);
  }

  /** The request that created template `launchTemplateId`, deleted or not. */
  templateRequest(launchTemplateId: string): Ec2LaunchTemplateInput {
    const template = this.everyTemplate.get(launchTemplateId);
    if (!template) throw new Error(`awsEc2Fake: no launch template ${launchTemplateId}`);
    return template;
  }

  /** The market and type of every RunInstances sent, in order — what a Spot
   *  walk tried. `market` is `spot` when the request carried the Spot option;
   *  `taggedResources` are the resource types `createEc2Api` writes a tag
   *  specification for from that request (`instance` and `volume`, plus
   *  `network-interface` when asked) — never a `spot-instances-request`. */
  launchAttempts(): Array<{
    instanceType: string;
    market: 'spot' | 'on_demand';
    subnetId: string;
    clientToken: string;
    taggedResources: string[];
  }> {
    return this.calls
      .filter((c) => c.method === 'runInstances')
      .map((c) => {
        const input = c.input as Ec2RunInstanceInput;
        return {
          instanceType: input.instanceType,
          market: input.market === 'spot' ? ('spot' as const) : ('on_demand' as const),
          subnetId: input.subnetId,
          clientToken: input.clientToken,
          taggedResources: [
            'instance',
            'volume',
            ...(input.tagNetworkInterface ? ['network-interface'] : []),
          ],
        };
      });
  }

  /** Every launch in `zone` is InsufficientInstanceCapacity until cleared. */
  setZoneOutOfStock(zone: string, outOfStock = true): void {
    if (outOfStock) this.outOfStockZones.add(zone);
    else this.outOfStockZones.delete(zone);
  }

  /** The next RunInstances makes its instance, then answers `code` as a 5xx. */
  failNextRunAfterCreate(code = 'InternalError'): void {
    this.failNextAfterCreate = code;
  }

  /** The VM powers itself off: `stopped` or `terminated`, as its launch asked. */
  powerOff(instanceId: string, { holdShuttingDown = false } = {}): void {
    const behaviour = this.instance(instanceId).request.instanceInitiatedShutdownBehavior;
    this.setState(
      instanceId,
      behaviour === 'stop' ? 'stopped' : holdShuttingDown ? 'shutting-down' : 'terminated',
      'Client.InstanceInitiatedShutdown: Instance initiated shutdown',
      INSTANCE_INITIATED_CODE,
    );
  }

  /**
   * EC2 issues a Spot INTERRUPTION NOTICE (MOTIR-12751): with terminate
   * behaviour it sets the instance's Spot request to
   * `instance-terminated-no-capacity` at once, while the instance still runs
   * for its two minutes. What ends the instance is a separate step — EC2's own
   * termination ({@link reclaimSpot}) or the VM powering itself off first
   * ({@link powerOff}), which is what leaves `Client.InstanceInitiatedShutdown`.
   */
  noticeSpotInterruption(instanceId: string, statusCode = 'instance-terminated-no-capacity'): void {
    const requestId = this.spotRequestOf(instanceId);
    if (!requestId) throw new Error(`${instanceId} is not a Spot instance`);
    this.spotRequests.set(requestId, {
      ...this.spotRequests.get(requestId)!,
      state: 'closed',
      statusCode,
    });
  }

  /** The instance's VM powers off with `terminate` behaviour — a finished job. */
  endJob(instanceId: string, at = new Date()): void {
    this.setState(instanceId, 'terminated', userInitiated(at));
    this.releaseVolumes(instanceId);
  }

  /** Move an instance to `state`, as a person in the console or AWS would.
   *  `code` is EC2's structured `StateReason.Code` for the move (MOTIR-11728);
   *  omitted, the instance carries none. */
  setState(instanceId: string, state: string, reason: string | null = null, code?: string): void {
    // A Spot instance that ends while its request still reads `fulfilled` ended
    // by a user's hand, as EC2 records it; an interruption notice already moved
    // its request on, and nothing after it moves the request back.
    const requestId = this.spotRequestOf(instanceId);
    const request = requestId ? this.spotRequests.get(requestId) : undefined;
    if (request?.statusCode === 'fulfilled' && ['shutting-down', 'terminated'].includes(state)) {
      this.spotRequests.set(request.spotInstanceRequestId, {
        ...request,
        state: 'closed',
        statusCode: 'instance-terminated-by-user',
      });
    }
    const {
      publicIpAddress,
      stateReasonCode: _previousCode,
      ...instance
    } = this.instance(instanceId);
    // Only a running instance keeps its public address.
    this.instances.set(instanceId, {
      ...instance,
      ...(state === 'running' && publicIpAddress ? { publicIpAddress } : {}),
      ...(code ? { stateReasonCode: code } : {}),
      state,
      stateTransitionReason: reason,
    });
  }

  /**
   * EC2 RECLAIMS a Spot instance (MOTIR-11728): `terminated` — or, with
   * `holdShuttingDown`, still `shutting-down` — with EC2's Spot termination
   * state-reason code, its volumes released as any termination releases them.
   * The instance keeps the lifecycle its launch gave it, so reclaiming an
   * on-demand one yields the code without the `spot` lifecycle.
   */
  reclaimSpot(
    instanceId: string,
    { holdShuttingDown = false, code = SPOT_TERMINATION_CODE } = {},
  ): void {
    const reason = 'Server.SpotInstanceTermination: Spot instance termination';
    // A real reclaim's notice precedes it (MOTIR-12751); any other code is some
    // other end, which leaves the request to read as a user's.
    if (code === SPOT_TERMINATION_CODE && this.spotRequestOf(instanceId)) {
      this.noticeSpotInterruption(instanceId);
    }
    if (holdShuttingDown) {
      this.setState(instanceId, 'shutting-down', reason, code);
      return;
    }
    this.setState(instanceId, 'terminated', reason, code);
    this.releaseVolumes(instanceId);
  }

  /** The Spot request that launched `instanceId` — named on it, or (a fleet's
   *  instance that does not name it, MOTIR-12868) the one it fulfilled. */
  private spotRequestOf(instanceId: string): string | undefined {
    return (
      this.instance(instanceId).spotInstanceRequestId ??
      [...this.spotRequests.values()].find((r) => r.instanceId === instanceId)
        ?.spotInstanceRequestId
    );
  }

  /** The instance was launched at `launchTime`. */
  backdate(instanceId: string, launchTime: Date): void {
    this.instances.set(instanceId, { ...this.instance(instanceId), launchTime });
  }

  /** A terminated instance drops out of DescribeInstances, as EC2's do after an hour. */
  ageOut(instanceId: string): void {
    this.instances.delete(instanceId);
  }

  /** Put an instance in the fake directly — another shard's, or a hand-made one. */
  plantInstance(instance: Partial<Ec2Instance> & { tags: readonly Ec2Tag[] }): string {
    const instanceId = instance.instanceId ?? this.nextId('i');
    this.instances.set(instanceId, {
      instanceId,
      state: 'running',
      launchTime: new Date(),
      stateTransitionReason: null,
      availabilityZone: 'us-east-1a',
      ...instance,
      request: {} as Ec2RunInstanceInput,
    });
    return instanceId;
  }

  /** Put a volume in the fake directly — a disk a failed teardown or a hand
   *  create left, unattached unless `attachedInstanceId` says (MOTIR-9476). */
  plantVolume(volume: Partial<Ec2Volume> = {}): string {
    const volumeId = volume.volumeId ?? this.nextId('vol');
    this.volumes.set(volumeId, {
      volumeId,
      state: volume.attachedInstanceId ? 'in-use' : 'available',
      availabilityZone: 'us-east-1a',
      sizeGb: 50,
      attachedInstanceId: null,
      createTime: this.now(),
      tags: [],
      ...volume,
      deleteOnTermination: false,
    });
    return volumeId;
  }

  /** The volume was created at `createTime` — null for one EC2 gives no instant. */
  backdateVolume(volumeId: string, createTime: Date | null): void {
    const volume = this.volumes.get(volumeId);
    if (!volume) throw new Error(`awsEc2Fake: no volume ${volumeId}`);
    this.volumes.set(volumeId, { ...volume, createTime });
  }

  /** A terminate held by {@link holdNextTerminate} completes: terminated, and its
   *  volumes taken or detached. */
  finishTermination(instanceId: string): void {
    this.setState(instanceId, 'terminated', userInitiated(this.now()), USER_INITIATED_CODE);
    this.releaseVolumes(instanceId);
  }

  /** The instance vanished outside Motir — terminated, its home disk detached. */
  terminateOutside(instanceId: string): void {
    this.finishTermination(instanceId);
  }

  /** Volumes that still exist (and bill). */
  liveVolumeIds(): string[] {
    return [...this.volumes.keys()];
  }

  private releaseVolumes(instanceId: string): void {
    for (const [id, volume] of this.volumes) {
      if (volume.attachedInstanceId !== instanceId) continue;
      if (volume.deleteOnTermination) this.volumes.delete(id);
      else this.volumes.set(id, { ...volume, state: 'available', attachedInstanceId: null });
    }
  }

  /** Instances that still bill — every one not terminated. */
  liveInstanceIds(): string[] {
    return [...this.instances.values()]
      .filter((i) => i.state !== 'terminated')
      .map((i) => i.instanceId);
  }

  /** The RunInstances request that made `instanceId`. */
  requestOf(instanceId: string): Ec2RunInstanceInput {
    return this.instance(instanceId).request;
  }

  private instance(instanceId: string) {
    const instance = this.instances.get(instanceId);
    if (!instance) throw new Error(`awsEc2Fake: no instance ${instanceId}`);
    return instance;
  }

  /** How many recorded calls of `method` there were. */
  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  /** Every recorded call whose name starts with a mutating verb. */
  mutations(): FakeCall[] {
    return this.calls.filter((c) =>
      /^(create|attach|associate|modify|authorize|run|terminate|stop|start|delete)/.test(c.method),
    );
  }

  protected record(method: string, input: unknown): void {
    this.calls.push({ method, input });
    const failure = this.failures.get(method);
    if (failure) {
      this.failures.delete(method);
      const [code, status] = failure.split('|');
      throw new Ec2ApiError(code!, Number(status), Number(status) >= 500);
    }
  }

  /** Start this fake's ids at `start`, so two fakes standing in for two accounts
   *  never mint the same instance id — EC2's ids are unique across accounts. */
  idsFrom(start: number): void {
    this.seq = start;
  }

  protected nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq.toString(16).padStart(8, '0')}`;
  }

  async describeAvailabilityZones(filters: readonly Ec2Filter[]) {
    this.record('describeAvailabilityZones', filters);
    return this.zones.filter((z) => matches(filters, [], { state: [z.state] }));
  }

  async describeVpcs(filters: readonly Ec2Filter[]) {
    this.record('describeVpcs', filters);
    return [...this.vpcs.values()].filter((v) => matches(filters, v.tags, { 'vpc-id': [v.vpcId] }));
  }

  async createVpc(input: { cidrBlock: string; tags: readonly Ec2Tag[] }) {
    this.record('createVpc', input);
    const vpcId = this.nextId('vpc');
    this.vpcs.set(vpcId, { vpcId, cidrBlock: input.cidrBlock, tags: [...input.tags] });
    return { vpcId };
  }

  async describeInternetGateways(filters: readonly Ec2Filter[]) {
    this.record('describeInternetGateways', filters);
    return [...this.internetGateways.values()].filter((g) =>
      matches(filters, g.tags, { 'attachment.vpc-id': g.attachedVpcIds }),
    );
  }

  async createInternetGateway(input: { tags: readonly Ec2Tag[] }) {
    this.record('createInternetGateway', input);
    const internetGatewayId = this.nextId('igw');
    this.internetGateways.set(internetGatewayId, {
      internetGatewayId,
      attachedVpcIds: [],
      tags: [...input.tags],
    });
    return { internetGatewayId };
  }

  async attachInternetGateway(input: { internetGatewayId: string; vpcId: string }) {
    this.record('attachInternetGateway', input);
    const gateway = this.internetGateways.get(input.internetGatewayId);
    if (!gateway) throw new Ec2ApiError('InvalidInternetGatewayID.NotFound', 400, false);
    if (gateway.attachedVpcIds.length > 0)
      throw new Ec2ApiError('Resource.AlreadyAssociated', 400, false);
    this.internetGateways.set(input.internetGatewayId, {
      ...gateway,
      attachedVpcIds: [input.vpcId],
    });
  }

  async describeRouteTables(filters: readonly Ec2Filter[]) {
    this.record('describeRouteTables', filters);
    return [...this.routeTables.values()].filter((t) =>
      matches(filters, t.tags, { 'vpc-id': [t.vpcId] }),
    );
  }

  async createRouteTable(input: { vpcId: string; tags: readonly Ec2Tag[] }) {
    this.record('createRouteTable', input);
    const routeTableId = this.nextId('rtb');
    this.routeTables.set(routeTableId, {
      routeTableId,
      vpcId: input.vpcId,
      routes: [{ destinationCidrBlock: '10.40.0.0/16', gatewayId: 'local' }],
      associatedSubnetIds: [],
      tags: [...input.tags],
    });
    return { routeTableId };
  }

  async createRoute(input: {
    routeTableId: string;
    destinationCidrBlock: string;
    gatewayId: string;
  }) {
    this.record('createRoute', input);
    const table = this.routeTables.get(input.routeTableId)!;
    this.routeTables.set(input.routeTableId, {
      ...table,
      routes: [
        ...table.routes,
        { destinationCidrBlock: input.destinationCidrBlock, gatewayId: input.gatewayId },
      ],
    });
  }

  async associateRouteTable(input: { routeTableId: string; subnetId: string }) {
    this.record('associateRouteTable', input);
    const table = this.routeTables.get(input.routeTableId)!;
    this.routeTables.set(input.routeTableId, {
      ...table,
      associatedSubnetIds: [...table.associatedSubnetIds, input.subnetId],
    });
  }

  async describeSubnets(filters: readonly Ec2Filter[]) {
    this.record('describeSubnets', filters);
    return [...this.subnets.values()].filter((s) =>
      matches(filters, s.tags, {
        'vpc-id': [s.vpcId],
        'subnet-id': [s.subnetId],
        'availability-zone': [s.availabilityZone],
      }),
    );
  }

  async createSubnet(input: {
    vpcId: string;
    cidrBlock: string;
    availabilityZone: string;
    tags: readonly Ec2Tag[];
  }) {
    this.record('createSubnet', input);
    const subnetId = this.nextId('subnet');
    this.subnets.set(subnetId, {
      subnetId,
      vpcId: input.vpcId,
      availabilityZone: input.availabilityZone,
      cidrBlock: input.cidrBlock,
      mapPublicIpOnLaunch: false,
      tags: [...input.tags],
    });
    return { subnetId };
  }

  async modifySubnetAttribute(input: { subnetId: string; mapPublicIpOnLaunch: boolean }) {
    this.record('modifySubnetAttribute', input);
    const subnet = this.subnets.get(input.subnetId)!;
    this.subnets.set(input.subnetId, { ...subnet, mapPublicIpOnLaunch: input.mapPublicIpOnLaunch });
  }

  async describeSecurityGroups(filters: readonly Ec2Filter[]) {
    this.record('describeSecurityGroups', filters);
    return [...this.securityGroups.values()].filter((g) =>
      matches(filters, g.tags, { 'vpc-id': [g.vpcId], 'group-id': [g.groupId] }),
    );
  }

  async createSecurityGroup(input: {
    groupName: string;
    description: string;
    vpcId: string;
    tags: readonly Ec2Tag[];
  }) {
    this.record('createSecurityGroup', input);
    const groupId = this.nextId('sg');
    this.securityGroups.set(groupId, {
      groupId,
      groupName: input.groupName,
      vpcId: input.vpcId,
      ingressRuleCount: 0,
      tags: [...input.tags],
    });
    return { groupId };
  }

  async runInstances(input: Ec2RunInstanceInput) {
    this.record('runInstances', input);
    const existing = this.byToken.get(input.clientToken);
    if (existing) {
      const { volumes: _volumes, ...again } = this.view(existing);
      return again;
    }
    if (!this.subnets.has(input.subnetId)) {
      throw new Ec2ApiError('InvalidSubnetID.NotFound', 400, false);
    }
    const subnet = this.subnets.get(input.subnetId)!;
    const zone = subnet.availabilityZone;
    const market = input.market === 'spot' ? ('spot' as const) : ('on_demand' as const);
    const arranged = this.arrangedRefusals.findIndex(
      (r) =>
        (!r.zone || r.zone === zone) &&
        (!r.market || r.market === market) &&
        (!r.instanceType || r.instanceType === input.instanceType),
    );
    const spotRefusal =
      market === 'spot'
        ? this.spotRefusals.find(
            (r) => r.instanceType === input.instanceType && (!r.zone || r.zone === zone),
          )
        : undefined;
    const code =
      arranged >= 0
        ? this.arrangedRefusals.splice(arranged, 1)[0]!.code
        : spotRefusal
          ? spotRefusal.code
          : this.outOfStockZones.has(zone)
            ? 'InsufficientInstanceCapacity'
            : null;
    if (code) {
      this.refusals.push({
        zone,
        clientToken: input.clientToken,
        code,
        instanceType: input.instanceType,
        market,
      });
      const status = STATUS_BY_CODE[code] ?? 400;
      throw new Ec2ApiError(code, status, status >= 500);
    }
    const instanceId = this.makeInstance(input, zone, market, true);
    this.byToken.set(input.clientToken, instanceId);
    if (this.failNextAfterCreate) {
      const code = this.failNextAfterCreate;
      this.failNextAfterCreate = null;
      throw new Ec2ApiError(code, 500, true);
    }
    // EC2's own answer to a launch: `pending`, whatever it is a moment later,
    // and no block-device mapping — CloudTrail shows `blockDeviceMapping: {}`
    // on every real launch (MOTIR-10826), so the disk's id is a describe's.
    const { volumes: _volumes, ...answered } = this.view(instanceId);
    return { ...answered, state: 'pending' };
  }

  /** Create the instance a launch asked for, with its volumes, user-data and —
   *  for Spot — its one-time Spot request, named on it when `namesRequest`. */
  private makeInstance(
    input: Ec2RunInstanceInput,
    zone: string,
    market: 'spot' | 'on_demand',
    namesRequest: boolean,
  ): string {
    const instanceId = this.nextId('i');
    // A Spot launch through RunInstances makes a one-time Spot request
    // (MOTIR-12751), which DescribeInstances names on the instance.
    const spotInstanceRequestId = market === 'spot' ? this.nextId('sir') : undefined;
    if (spotInstanceRequestId) {
      this.spotRequests.set(spotInstanceRequestId, {
        spotInstanceRequestId,
        state: 'active',
        statusCode: 'fulfilled',
        instanceId,
      });
    }
    const volumes = input.blockDeviceMappings.map((mapping) => {
      const volumeId = this.nextId('vol');
      this.volumes.set(volumeId, {
        volumeId,
        state: 'in-use',
        availabilityZone: zone,
        sizeGb: mapping.volumeSizeGb,
        attachedInstanceId: instanceId,
        createTime: this.now(),
        tags: [...input.tags],
        deleteOnTermination: mapping.deleteOnTermination,
      });
      return { deviceName: mapping.deviceName, volumeId };
    });
    const pending = this.leaveNextPending;
    this.instances.set(instanceId, {
      instanceId,
      state: pending ? 'pending' : 'running',
      ...(pending ? {} : { publicIpAddress: this.nextAddress() }),
      launchTime: this.now(),
      stateTransitionReason: null,
      availabilityZone: zone,
      // EC2 reports a Spot launch's lifecycle on every describe (MOTIR-11728).
      ...(market === 'spot' ? { instanceLifecycle: 'spot' } : {}),
      ...(spotInstanceRequestId && namesRequest ? { spotInstanceRequestId } : {}),
      tags: [...input.tags],
      ...(volumes.length > 0 ? { volumes } : {}),
      request: input,
    });
    this.leaveNextPending = false;
    if (this.nextLaunchLag) this.lags.set(instanceId, this.nextLaunchLag);
    this.nextLaunchLag = null;
    this.userData.set(instanceId, Buffer.from(input.userData, 'base64').toString('utf8'));
    return instanceId;
  }

  async createLaunchTemplate(input: Ec2LaunchTemplateInput) {
    this.record('createLaunchTemplate', input);
    if (this.fleetDenial === 'createLaunchTemplate') {
      throw new Ec2ApiError('UnauthorizedOperation', 403, false);
    }
    const again = this.templatesByToken.get(input.clientToken);
    if (again) return { launchTemplateId: again };
    if ([...this.launchTemplates.values()].some((t) => t.name === input.name)) {
      throw new Ec2ApiError('InvalidLaunchTemplateName.AlreadyExistsException', 400, false);
    }
    const launchTemplateId = this.nextId('lt');
    this.launchTemplates.set(launchTemplateId, input);
    this.everyTemplate.set(launchTemplateId, input);
    this.templatesByToken.set(input.clientToken, launchTemplateId);
    return { launchTemplateId };
  }

  async deleteLaunchTemplate(
    ref: { readonly launchTemplateId: string } | { readonly launchTemplateName: string },
  ) {
    this.record('deleteLaunchTemplate', ref);
    const id =
      'launchTemplateId' in ref
        ? this.launchTemplates.has(ref.launchTemplateId)
          ? ref.launchTemplateId
          : undefined
        : [...this.launchTemplates].find(([, t]) => t.name === ref.launchTemplateName)?.[0];
    if (!id) {
      throw new Ec2ApiError(
        'launchTemplateId' in ref
          ? 'InvalidLaunchTemplateId.NotFound'
          : 'InvalidLaunchTemplateName.NotFoundException',
        400,
        false,
      );
    }
    this.launchTemplates.delete(id);
  }

  async createFleet(input: Ec2CreateFleetInput): Promise<Ec2CreateFleetResult> {
    this.record('createFleet', input);
    if (this.fleetDenial === 'createFleet') {
      throw new Ec2ApiError('UnauthorizedOperation', 403, false);
    }
    const again = this.fleetsByToken.get(input.clientToken);
    if (again) return again;
    const template = this.launchTemplates.get(input.launchTemplateId);
    if (!template) throw new Ec2ApiError('InvalidLaunchTemplateId.NotFound', 400, false);
    const arranged = this.fleetDenial === 'pools' ? ['UnauthorizedOperation'] : this.nextFleetCodes;
    this.nextFleetCodes = null;
    const errors: Array<{ code: string; instanceType: string; subnetId: string }> = [];
    let instanceId: string | null = null;
    input.overrides.forEach(({ instanceType, subnetId }, i) => {
      if (instanceId) return;
      const subnet = this.subnets.get(subnetId);
      const zone = subnet?.availabilityZone;
      const code = arranged
        ? arranged[i % arranged.length]!
        : !zone
          ? 'InvalidSubnetID.NotFound'
          : (this.spotRefusals.find(
              (r) => r.instanceType === instanceType && (!r.zone || r.zone === zone),
            )?.code ?? (this.outOfStockZones.has(zone) ? 'InsufficientInstanceCapacity' : null));
      if (code) {
        errors.push({ code, instanceType, subnetId });
        return;
      }
      instanceId = this.makeInstance(
        {
          clientToken: input.clientToken,
          imageId: template.imageId,
          instanceType,
          subnetId,
          securityGroupIds: template.securityGroupIds,
          userData: template.userData,
          metadataOptions: template.metadataOptions,
          instanceInitiatedShutdownBehavior: template.instanceInitiatedShutdownBehavior,
          blockDeviceMappings: template.blockDeviceMappings,
          tags: template.instanceTags,
          market: 'spot',
        },
        zone!,
        'spot',
        this.fleetNamesSpotRequest,
      );
    });
    const answer = {
      fleetId: this.nextId('fleet'),
      instanceIds: instanceId ? [instanceId] : [],
      errors,
    };
    this.fleetsByToken.set(input.clientToken, answer);
    return answer;
  }

  async describeInstances(input: Ec2DescribeInstancesInput) {
    this.record('describeInstances', input);
    if (input.instanceIds) {
      if (input.maxResults) throw new Ec2ApiError('InvalidParameterCombination', 400, false);
      for (const id of input.instanceIds) {
        if (!/^i-[0-9a-f]+$/.test(id))
          throw new Ec2ApiError('InvalidInstanceID.Malformed', 400, false);
        if (!this.instances.has(id))
          throw new Ec2ApiError('InvalidInstanceID.NotFound', 400, false);
        const lag = this.lags.get(id);
        if (lag && lag.notFound > 0) {
          lag.notFound -= 1;
          throw new Ec2ApiError('InvalidInstanceID.NotFound', 400, false);
        }
      }
    }
    const unmapped = new Set(
      (input.instanceIds ?? []).filter((id) => {
        const lag = this.lags.get(id);
        if (!lag || lag.unmapped === 0) return false;
        lag.unmapped -= 1;
        return true;
      }),
    );
    const matching = [...this.instances.values()]
      .filter((i) => !input.instanceIds || input.instanceIds.includes(i.instanceId))
      .filter((i) =>
        matches(input.filters ?? [], i.tags, {
          'instance-state-name': [i.state],
          'instance-id': [i.instanceId],
        }),
      )
      .map((i) => {
        const view = this.view(i.instanceId);
        if (!unmapped.has(i.instanceId)) return view;
        const { volumes: _volumes, ...listed } = view;
        return listed;
      });
    const start = input.nextToken ? Number(input.nextToken) : 0;
    const size = input.maxResults ?? matching.length;
    const end = start + size;
    return {
      instances: matching.slice(start, end),
      nextToken: end < matching.length ? String(end) : null,
    };
  }

  async describeSpotInstanceRequests(query: readonly string[] | { readonly instanceId: string }) {
    this.record('describeSpotInstanceRequests', query);
    if ('instanceId' in query) {
      return [...this.spotRequests.values()]
        .filter((r) => r.instanceId === query.instanceId)
        .map((r) => ({ ...r }));
    }
    const requestIds = query;
    return requestIds.map((id) => {
      const request = this.spotRequests.get(id);
      if (!request) throw new Ec2ApiError('InvalidSpotInstanceRequestID.NotFound', 400, false);
      return { ...request };
    });
  }

  async terminateInstances(instanceIds: readonly string[]) {
    this.record('terminateInstances', instanceIds);
    for (const id of instanceIds) {
      if (!this.instances.has(id)) throw new Ec2ApiError('InvalidInstanceID.NotFound', 400, false);
    }
    for (const id of instanceIds) {
      const instance = this.instances.get(id)!;
      if (instance.state === 'terminated') continue;
      if (this.holdNextTerminate) {
        this.holdNextTerminate = false;
        this.setState(id, 'shutting-down', userInitiated(this.now()), USER_INITIATED_CODE);
        continue;
      }
      this.finishTermination(id);
    }
  }

  async stopInstances(instanceIds: readonly string[]) {
    this.record('stopInstances', instanceIds);
    for (const id of instanceIds) {
      const instance = this.instances.get(id);
      if (!instance) throw new Ec2ApiError('InvalidInstanceID.NotFound', 400, false);
      if (['terminated', 'shutting-down'].includes(instance.state)) {
        throw new Ec2ApiError('IncorrectInstanceState', 400, false);
      }
    }
    for (const id of instanceIds) {
      const instance = this.instances.get(id)!;
      if (instance.state === 'stopped' || instance.state === 'stopping') continue;
      if (this.holdNextStop) {
        this.holdNextStop = false;
        this.setState(id, 'stopping', null);
        continue;
      }
      this.setState(id, 'stopped', userInitiated(this.now()));
    }
  }

  async startInstances(instanceIds: readonly string[]) {
    this.record('startInstances', instanceIds);
    for (const id of instanceIds) {
      const instance = this.instances.get(id);
      if (!instance) throw new Ec2ApiError('InvalidInstanceID.NotFound', 400, false);
      if (['terminated', 'shutting-down', 'stopping'].includes(instance.state)) {
        throw new Ec2ApiError('IncorrectInstanceState', 400, false);
      }
    }
    for (const id of instanceIds) {
      const instance = this.instances.get(id)!;
      if (instance.state !== 'stopped') continue;
      // EC2 refreshes LaunchTime on every start: it is the CURRENT run's start.
      this.instances.set(id, {
        ...instance,
        state: 'running',
        publicIpAddress: this.nextAddress(),
        launchTime: this.now(),
        stateTransitionReason: null,
      });
    }
  }

  async describeVolumes(input: {
    volumeIds?: readonly string[];
    filters?: readonly Ec2Filter[];
    maxResults?: number;
    nextToken?: string;
  }) {
    this.record('describeVolumes', input);
    if (input.volumeIds && input.maxResults) {
      throw new Ec2ApiError('InvalidParameterCombination', 400, false);
    }
    for (const id of input.volumeIds ?? []) {
      if (!this.volumes.has(id)) throw new Ec2ApiError('InvalidVolume.NotFound', 400, false);
    }
    const matching = [...this.volumes.values()]
      .filter((v) => !input.volumeIds || input.volumeIds.includes(v.volumeId))
      .filter((v) =>
        matches(input.filters ?? [], v.tags, {
          status: [v.state],
          'attachment.instance-id': v.attachedInstanceId ? [v.attachedInstanceId] : [],
          'availability-zone': [v.availabilityZone],
        }),
      )
      .map(({ deleteOnTermination: _d, ...v }) => ({ ...v, tags: [...v.tags] }));
    const start = input.nextToken ? Number(input.nextToken) : 0;
    const end = start + (input.maxResults ?? matching.length);
    return {
      volumes: matching.slice(start, end),
      nextToken: end < matching.length ? String(end) : null,
    };
  }

  async describeInstanceUserData(instanceId: string) {
    this.record('describeInstanceUserData', instanceId);
    if (!this.instances.has(instanceId)) {
      throw new Ec2ApiError('InvalidInstanceID.NotFound', 400, false);
    }
    return this.userData.get(instanceId) || null;
  }

  async modifyInstanceUserData(instanceId: string, userData: string) {
    this.record('modifyInstanceUserData', { instanceId, userData });
    const instance = this.instances.get(instanceId);
    if (!instance) throw new Ec2ApiError('InvalidInstanceID.NotFound', 400, false);
    if (instance.state !== 'stopped') throw new Ec2ApiError('IncorrectInstanceState', 400, false);
    this.userData.set(instanceId, userData);
  }

  async authorizeSecurityGroupIngress(input: {
    groupId: string;
    port: number;
    cidrIp: string;
    description: string;
  }) {
    this.record('authorizeSecurityGroupIngress', input);
    const group = this.securityGroups.get(input.groupId);
    if (!group) throw new Ec2ApiError('InvalidGroup.NotFound', 400, false);
    const rules = this.ingressRules.get(input.groupId) ?? [];
    if (rules.some((r) => r.port === input.port && r.cidrIp === input.cidrIp)) {
      throw new Ec2ApiError('InvalidPermission.Duplicate', 400, false);
    }
    rules.push({ port: input.port, cidrIp: input.cidrIp, description: input.description });
    this.ingressRules.set(input.groupId, rules);
    this.securityGroups.set(input.groupId, { ...group, ingressRuleCount: rules.length });
  }

  async createTags(resourceIds: readonly string[], tags: readonly Ec2Tag[]) {
    this.record('createTags', { resourceIds, tags });
    const merge = (have: readonly Ec2Tag[]) => [
      ...have.filter((t) => !tags.some((n) => n.key === t.key)),
      ...tags,
    ];
    for (const id of resourceIds) {
      const instance = this.instances.get(id);
      const volume = this.volumes.get(id);
      if (instance) this.instances.set(id, { ...instance, tags: merge(instance.tags) });
      else if (volume) this.volumes.set(id, { ...volume, tags: merge(volume.tags) });
      else throw new Ec2ApiError('InvalidID', 400, false);
    }
  }

  async deleteVolume(volumeId: string) {
    this.record('deleteVolume', volumeId);
    const volume = this.volumes.get(volumeId);
    if (!volume) throw new Ec2ApiError('InvalidVolume.NotFound', 400, false);
    if (volume.attachedInstanceId) throw new Ec2ApiError('VolumeInUse', 400, false);
    this.volumes.delete(volumeId);
  }

  async getConsoleOutput(instanceId: string, options?: { readonly latest?: boolean }) {
    this.record('getConsoleOutput', instanceId);
    if (!this.instances.has(instanceId)) {
      throw new Ec2ApiError('InvalidInstanceID.NotFound', 400, false);
    }
    // A live read reaches only a RUNNING instance's serial port; a stopped one
    // answers empty, as EC2 does (MOTIR-10805).
    if (options?.latest) {
      return this.instance(instanceId).state === 'running'
        ? (this.consoles.get(instanceId) ?? null)
        : null;
    }
    return this.consoles.get(instanceId) ?? null;
  }

  async describeImages(imageIds: readonly string[]) {
    this.record('describeImages', [...imageIds]);
    // EC2 refuses the whole call when one named id is unknown.
    const missing = imageIds.find((id) => !this.images.has(id));
    if (missing) throw new Ec2ApiError('InvalidAMIID.NotFound', 400, false);
    return imageIds.map((id) => ({ ...this.images.get(id)! }));
  }

  /** What DescribeInstances reports — the instance without its recorded request. */
  private view(instanceId: string): Ec2Instance {
    const { request: _request, ...instance } = this.instance(instanceId);
    return { ...instance, tags: [...instance.tags] };
  }
}

/** EC2's `StateReason.Code` for a Spot reclaim (MOTIR-11728). */
export const SPOT_TERMINATION_CODE = 'Server.SpotInstanceTermination';

/** EC2's `StateReason.Code` for a VM that powered itself off (MOTIR-12751). */
export const INSTANCE_INITIATED_CODE = 'Client.InstanceInitiatedShutdown';

/** EC2's `StateReason.Code` for a terminate sent through the API. */
export const USER_INITIATED_CODE = 'Client.UserInitiatedShutdown';

/** EC2's `StateTransitionReason` for a user-initiated transition. */
export function userInitiated(at: Date): string {
  return `User initiated (${at.toISOString().slice(0, 19).replace('T', ' ')} GMT)`;
}
