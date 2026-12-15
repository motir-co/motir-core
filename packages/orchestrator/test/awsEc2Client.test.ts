import { describe, expect, it } from 'vitest';
import { Ec2ApiError, createEc2Api, toEc2ApiError, type Ec2SdkClientFactory } from '../src/index';

// The SDK-backed `Ec2Api` (Story MOTIR-9270 · MOTIR-9273): the credentials the
// factory builds the client with, the request each method sends and how it reads
// the answer, and how an SDK exception becomes an `Ec2ApiError` carrying the code
// only. The SDK client is stubbed at its constructor; nothing reaches AWS.

interface Sent {
  readonly command: string;
  readonly input: Record<string, unknown>;
}

function stub(answers: Record<string, unknown> = {}) {
  const sent: Sent[] = [];
  const built: unknown[] = [];
  const factory: Ec2SdkClientFactory = (config) => {
    built.push(config);
    return {
      async send(command: unknown) {
        const c = command as { constructor: { name: string }; input: Record<string, unknown> };
        const name = c.constructor.name;
        sent.push({ command: name, input: c.input });
        const answer = answers[name];
        if (answer instanceof Error) throw answer;
        return answer ?? {};
      },
    };
  };
  return { sent, built, factory };
}

const CONFIG = { accessKeyId: 'AKID', secretAccessKey: 'secret', region: 'us-east-1' };
const TAGS = [{ key: 'motir-shard', value: 'ci-1' }];
const SDK_TAGS = [{ Key: 'motir-shard', Value: 'ci-1' }];

describe('createEc2Api', () => {
  it('hands a credential provider to the SDK as is, for an assumed-role session (MOTIR-9460)', () => {
    const provided = stub();
    const credentialProvider = async () => ({
      accessKeyId: 'ASIA',
      secretAccessKey: 's',
      sessionToken: 't',
    });
    createEc2Api({ credentialProvider, region: 'us-east-1' }, provided.factory);
    expect(provided.built[0]).toEqual({ region: 'us-east-1', credentials: credentialProvider });
  });

  it('passes a session token through when one is given, and omits it otherwise', () => {
    const withToken = stub();
    createEc2Api({ ...CONFIG, sessionToken: 'session' }, withToken.factory);
    expect(withToken.built).toEqual([
      {
        region: 'us-east-1',
        credentials: { accessKeyId: 'AKID', secretAccessKey: 'secret', sessionToken: 'session' },
      },
    ]);

    const without = stub();
    createEc2Api(CONFIG, without.factory);
    expect(without.built).toEqual([
      { region: 'us-east-1', credentials: { accessKeyId: 'AKID', secretAccessKey: 'secret' } },
    ]);
  });

  it('builds a real SDK client by default', () => {
    expect(() => createEc2Api(CONFIG)).not.toThrow();
  });

  it('sends each create with its tags in TagSpecifications and reads the id back', async () => {
    const { sent, factory } = stub({
      CreateVpcCommand: { Vpc: { VpcId: 'vpc-1' } },
      CreateInternetGatewayCommand: { InternetGateway: { InternetGatewayId: 'igw-1' } },
      CreateRouteTableCommand: { RouteTable: { RouteTableId: 'rtb-1' } },
      CreateSubnetCommand: { Subnet: { SubnetId: 'subnet-1' } },
      CreateSecurityGroupCommand: { GroupId: 'sg-1' },
    });
    const ec2 = createEc2Api(CONFIG, factory);

    expect(await ec2.createVpc({ cidrBlock: '10.40.0.0/16', tags: TAGS })).toEqual({
      vpcId: 'vpc-1',
    });
    expect(await ec2.createInternetGateway({ tags: TAGS })).toEqual({ internetGatewayId: 'igw-1' });
    expect(await ec2.createRouteTable({ vpcId: 'vpc-1', tags: TAGS })).toEqual({
      routeTableId: 'rtb-1',
    });
    expect(
      await ec2.createSubnet({
        vpcId: 'vpc-1',
        cidrBlock: '10.40.0.0/20',
        availabilityZone: 'us-east-1a',
        tags: TAGS,
      }),
    ).toEqual({ subnetId: 'subnet-1' });
    expect(
      await ec2.createSecurityGroup({
        groupName: 'motir-runner-ci-1',
        description: 'd',
        vpcId: 'vpc-1',
        tags: TAGS,
      }),
    ).toEqual({ groupId: 'sg-1' });

    expect(sent.map((s) => [s.command, s.input['TagSpecifications']])).toEqual([
      ['CreateVpcCommand', [{ ResourceType: 'vpc', Tags: SDK_TAGS }]],
      ['CreateInternetGatewayCommand', [{ ResourceType: 'internet-gateway', Tags: SDK_TAGS }]],
      ['CreateRouteTableCommand', [{ ResourceType: 'route-table', Tags: SDK_TAGS }]],
      ['CreateSubnetCommand', [{ ResourceType: 'subnet', Tags: SDK_TAGS }]],
      ['CreateSecurityGroupCommand', [{ ResourceType: 'security-group', Tags: SDK_TAGS }]],
    ]);
  });

  it('sends the attach, route, associate and modify calls as EC2 names their fields', async () => {
    const { sent, factory } = stub();
    const ec2 = createEc2Api(CONFIG, factory);

    await ec2.attachInternetGateway({ internetGatewayId: 'igw-1', vpcId: 'vpc-1' });
    await ec2.createRoute({
      routeTableId: 'rtb-1',
      destinationCidrBlock: '0.0.0.0/0',
      gatewayId: 'igw-1',
    });
    await ec2.associateRouteTable({ routeTableId: 'rtb-1', subnetId: 'subnet-1' });
    await ec2.modifySubnetAttribute({ subnetId: 'subnet-1', mapPublicIpOnLaunch: true });

    expect(sent).toEqual([
      {
        command: 'AttachInternetGatewayCommand',
        input: { InternetGatewayId: 'igw-1', VpcId: 'vpc-1' },
      },
      {
        command: 'CreateRouteCommand',
        input: { RouteTableId: 'rtb-1', DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1' },
      },
      {
        command: 'AssociateRouteTableCommand',
        input: { RouteTableId: 'rtb-1', SubnetId: 'subnet-1' },
      },
      {
        command: 'ModifySubnetAttributeCommand',
        input: { SubnetId: 'subnet-1', MapPublicIpOnLaunch: { Value: true } },
      },
    ]);
  });

  it('maps every describe answer into plain shapes, passing the filters through', async () => {
    const { sent, factory } = stub({
      DescribeAvailabilityZonesCommand: {
        AvailabilityZones: [
          { ZoneName: 'us-east-1a', State: 'available' },
          { ZoneName: 'us-east-1b' },
        ],
      },
      DescribeVpcsCommand: {
        Vpcs: [{ VpcId: 'vpc-1', CidrBlock: '10.40.0.0/16', Tags: SDK_TAGS }, { VpcId: 'vpc-2' }],
      },
      DescribeInternetGatewaysCommand: {
        InternetGateways: [
          { InternetGatewayId: 'igw-1', Attachments: [{ VpcId: 'vpc-1' }, {}], Tags: SDK_TAGS },
          { InternetGatewayId: 'igw-2' },
        ],
      },
      DescribeRouteTablesCommand: {
        RouteTables: [
          {
            RouteTableId: 'rtb-1',
            VpcId: 'vpc-1',
            Routes: [{ DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1' }, {}],
            Associations: [{ SubnetId: 'subnet-1' }, { Main: true }],
            Tags: [{}],
          },
          { RouteTableId: 'rtb-2' },
        ],
      },
      DescribeSubnetsCommand: {
        Subnets: [
          {
            SubnetId: 'subnet-1',
            VpcId: 'vpc-1',
            AvailabilityZone: 'us-east-1a',
            CidrBlock: '10.40.0.0/20',
            MapPublicIpOnLaunch: true,
          },
          { SubnetId: 'subnet-2' },
        ],
      },
      DescribeSecurityGroupsCommand: {
        SecurityGroups: [
          { GroupId: 'sg-1', GroupName: 'g', VpcId: 'vpc-1', IpPermissions: [{}], Tags: SDK_TAGS },
          { GroupId: 'sg-2' },
        ],
      },
    });
    const ec2 = createEc2Api(CONFIG, factory);
    const filter = [{ name: 'tag:motir-shard', values: ['ci-1'] }];

    expect(await ec2.describeAvailabilityZones([])).toEqual([
      { zoneName: 'us-east-1a', state: 'available' },
      { zoneName: 'us-east-1b', state: '' },
    ]);
    expect(await ec2.describeVpcs(filter)).toEqual([
      { vpcId: 'vpc-1', cidrBlock: '10.40.0.0/16', tags: TAGS },
      { vpcId: 'vpc-2', cidrBlock: '', tags: [] },
    ]);
    expect(await ec2.describeInternetGateways(filter)).toEqual([
      { internetGatewayId: 'igw-1', attachedVpcIds: ['vpc-1'], tags: TAGS },
      { internetGatewayId: 'igw-2', attachedVpcIds: [], tags: [] },
    ]);
    expect(await ec2.describeRouteTables(filter)).toEqual([
      {
        routeTableId: 'rtb-1',
        vpcId: 'vpc-1',
        routes: [
          { destinationCidrBlock: '0.0.0.0/0', gatewayId: 'igw-1' },
          { destinationCidrBlock: null, gatewayId: null },
        ],
        associatedSubnetIds: ['subnet-1'],
        tags: [{ key: '', value: '' }],
      },
      { routeTableId: 'rtb-2', vpcId: '', routes: [], associatedSubnetIds: [], tags: [] },
    ]);
    expect(await ec2.describeSubnets(filter)).toEqual([
      {
        subnetId: 'subnet-1',
        vpcId: 'vpc-1',
        availabilityZone: 'us-east-1a',
        cidrBlock: '10.40.0.0/20',
        mapPublicIpOnLaunch: true,
        tags: [],
      },
      {
        subnetId: 'subnet-2',
        vpcId: '',
        availabilityZone: '',
        cidrBlock: '',
        mapPublicIpOnLaunch: false,
        tags: [],
      },
    ]);
    expect(await ec2.describeSecurityGroups(filter)).toEqual([
      { groupId: 'sg-1', groupName: 'g', vpcId: 'vpc-1', ingressRuleCount: 1, tags: TAGS },
      { groupId: 'sg-2', groupName: '', vpcId: '', ingressRuleCount: 0, tags: [] },
    ]);

    expect(sent[0]!.input['Filters']).toBeUndefined();
    expect(sent[1]!.input['Filters']).toEqual([{ Name: 'tag:motir-shard', Values: ['ci-1'] }]);
  });

  it('refuses an answer that is missing the id it exists to return', async () => {
    const ec2 = createEc2Api(CONFIG, stub({ CreateVpcCommand: {} }).factory);
    await expect(ec2.createVpc({ cidrBlock: '10.40.0.0/16', tags: [] })).rejects.toMatchObject({
      code: 'MissingField.VpcId',
    });
    const empty = createEc2Api(CONFIG, stub().factory);
    expect(await empty.describeVpcs([])).toEqual([]);
    expect(await empty.describeAvailabilityZones([])).toEqual([]);
    expect(await empty.describeInternetGateways([])).toEqual([]);
    expect(await empty.describeRouteTables([])).toEqual([]);
    expect(await empty.describeSubnets([])).toEqual([]);
    expect(await empty.describeSecurityGroups([])).toEqual([]);
  });

  it('turns an SDK exception into an Ec2ApiError carrying the code and never the message', async () => {
    const sdkError = Object.assign(new Error('Invalid user data: SECRET-MARKER'), {
      name: 'InvalidParameterValue',
      $metadata: { httpStatusCode: 400 },
    });
    const ec2 = createEc2Api(CONFIG, stub({ DescribeVpcsCommand: sdkError }).factory);

    const thrown = await ec2.describeVpcs([]).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(Ec2ApiError);
    expect(thrown).toMatchObject({
      code: 'InvalidParameterValue',
      httpStatus: 400,
      retryable: false,
    });
    expect((thrown as Error).message).not.toContain('SECRET-MARKER');
  });
});

describe('toEc2ApiError', () => {
  it('prefers the query-protocol Code, then the name, and marks 5xx and transport as retryable', () => {
    expect(
      toEc2ApiError({
        Code: 'RequestLimitExceeded',
        name: 'X',
        $metadata: { httpStatusCode: 503 },
      }),
    ).toMatchObject({
      code: 'RequestLimitExceeded',
      httpStatus: 503,
      retryable: true,
    });
    expect(toEc2ApiError({ name: 'TimeoutError' })).toMatchObject({
      code: 'TimeoutError',
      httpStatus: null,
      retryable: true,
    });
    expect(
      toEc2ApiError({ name: 'Throttling', $retryable: {}, $metadata: { httpStatusCode: 400 } }),
    ).toMatchObject({
      retryable: true,
    });
    expect(toEc2ApiError('a string')).toMatchObject({ code: 'UnknownError' });
    const already = new Ec2ApiError('X', 400, false);
    expect(toEc2ApiError(already)).toBe(already);
  });
});

describe('createEc2Api — the instance calls (MOTIR-9276)', () => {
  const LAUNCH = {
    clientToken: 'token-1',
    imageId: 'ami-1',
    instanceType: 'm6i.large',
    subnetId: 'subnet-1',
    securityGroupIds: ['sg-1'],
    userData: 'QUJD',
    metadataOptions: {
      httpTokens: 'required',
      httpPutResponseHopLimit: 1,
      httpEndpoint: 'enabled',
    },
    instanceInitiatedShutdownBehavior: 'terminate',
    blockDeviceMappings: [
      { deviceName: '/dev/sdb', volumeSizeGb: 20, volumeType: 'gp3', deleteOnTermination: true },
    ],
    tags: TAGS,
  } as const;

  it('sends RunInstances with every launch field, tagging the instance and its volumes', async () => {
    const launchTime = new Date('2026-10-24T10:00:00.000Z');
    const { sent, factory } = stub({
      RunInstancesCommand: {
        Instances: [
          {
            InstanceId: 'i-1',
            State: { Name: 'pending' },
            LaunchTime: launchTime,
            StateTransitionReason: '',
            Placement: { AvailabilityZone: 'us-east-1a' },
            Tags: SDK_TAGS,
          },
        ],
      },
    });
    const instance = await createEc2Api(CONFIG, factory).runInstances(LAUNCH);

    expect(instance).toEqual({
      instanceId: 'i-1',
      state: 'pending',
      launchTime,
      stateTransitionReason: null,
      availabilityZone: 'us-east-1a',
      tags: TAGS,
    });
    expect(sent[0]).toEqual({
      command: 'RunInstancesCommand',
      input: {
        ClientToken: 'token-1',
        ImageId: 'ami-1',
        InstanceType: 'm6i.large',
        MinCount: 1,
        MaxCount: 1,
        SubnetId: 'subnet-1',
        SecurityGroupIds: ['sg-1'],
        UserData: 'QUJD',
        MetadataOptions: {
          HttpTokens: 'required',
          HttpPutResponseHopLimit: 1,
          HttpEndpoint: 'enabled',
        },
        InstanceInitiatedShutdownBehavior: 'terminate',
        BlockDeviceMappings: [
          {
            DeviceName: '/dev/sdb',
            Ebs: { VolumeSize: 20, VolumeType: 'gp3', DeleteOnTermination: true },
          },
        ],
        TagSpecifications: [
          { ResourceType: 'instance', Tags: SDK_TAGS },
          { ResourceType: 'volume', Tags: SDK_TAGS },
        ],
      },
    });
    expect(sent[0]!.input).not.toHaveProperty('IamInstanceProfile');
    expect(sent[0]!.input).not.toHaveProperty('KeyName');
    expect(sent[0]!.input).not.toHaveProperty('InstanceMarketOptions');
  });

  it('omits BlockDeviceMappings when there is no Docker disk, and refuses an empty answer', async () => {
    const { sent, factory } = stub({ RunInstancesCommand: { Instances: [] } });
    await expect(
      createEc2Api(CONFIG, factory).runInstances({ ...LAUNCH, blockDeviceMappings: [] }),
    ).rejects.toMatchObject({ code: 'MissingField.Instances' });
    expect(sent[0]!.input).not.toHaveProperty('BlockDeviceMappings');
  });

  it('asks for Spot as a one-time, terminate-on-interruption market with no MaxPrice, tagging no Spot request (MOTIR-11716)', async () => {
    const { sent, factory } = stub({
      RunInstancesCommand: { Instances: [{ InstanceId: 'i-1', State: { Name: 'pending' } }] },
    });
    await createEc2Api(CONFIG, factory).runInstances({ ...LAUNCH, market: 'spot' });

    expect(sent[0]!.input).toMatchObject({
      InstanceType: 'm6i.large',
      InstanceMarketOptions: {
        MarketType: 'spot',
        SpotOptions: { SpotInstanceType: 'one-time', InstanceInterruptionBehavior: 'terminate' },
      },
    });
    expect(sent[0]!.input).not.toHaveProperty('InstanceMarketOptions.SpotOptions.MaxPrice');
    const input = sent[0]!.input as { TagSpecifications: Array<{ ResourceType: string }> };
    expect(input.TagSpecifications.map((t) => t.ResourceType)).toEqual(['instance', 'volume']);
  });

  it('sends an instance profile by name only when the launch names one (MOTIR-10123)', async () => {
    const { sent, factory } = stub({
      RunInstancesCommand: { Instances: [{ InstanceId: 'i-1', State: { Name: 'pending' } }] },
    });
    await createEc2Api(CONFIG, factory).runInstances({
      ...LAUNCH,
      iamInstanceProfileName: 'motir-fleet-index',
    });
    expect(sent[0]!.input).toMatchObject({ IamInstanceProfile: { Name: 'motir-fleet-index' } });
    expect(sent[0]!.input).not.toHaveProperty('IamInstanceProfile.Arn');
  });

  it('describes instances across reservations, passing ids, filters and paging through', async () => {
    const { sent, factory } = stub({
      DescribeInstancesCommand: {
        Reservations: [
          { Instances: [{ InstanceId: 'i-1', State: { Name: 'running' } }] },
          { Instances: [{ InstanceId: 'i-2' }] },
          {},
        ],
        NextToken: 'page-2',
      },
    });
    const ec2 = createEc2Api(CONFIG, factory);

    const page = await ec2.describeInstances({
      filters: [{ name: 'instance-state-name', values: ['running'] }],
      maxResults: 5,
      nextToken: 'page-1',
    });
    await ec2.describeInstances({ instanceIds: ['i-1'] });

    expect(page.nextToken).toBe('page-2');
    expect(page.instances.map((i) => [i.instanceId, i.state, i.launchTime])).toEqual([
      ['i-1', 'running', null],
      ['i-2', '', null],
    ]);
    expect(sent[0]!.input).toEqual({
      Filters: [{ Name: 'instance-state-name', Values: ['running'] }],
      MaxResults: 5,
      NextToken: 'page-1',
    });
    expect(sent[1]!.input).toEqual({ Filters: undefined, InstanceIds: ['i-1'] });
  });

  it('reads a last page as nextToken null, and terminates by id', async () => {
    const { sent, factory } = stub({ DescribeInstancesCommand: {} });
    const ec2 = createEc2Api(CONFIG, factory);
    expect(await ec2.describeInstances({})).toEqual({ instances: [], nextToken: null });
    await ec2.terminateInstances(['i-1']);
    expect(sent[1]).toEqual({
      command: 'TerminateInstancesCommand',
      input: { InstanceIds: ['i-1'] },
    });
  });

  it('reads the BUFFERED console output by default, the live one on request, decoded, and null when EC2 holds none yet', async () => {
    const line = 'MOTIR_INDEX_BOOT: image_pull_failed\n';
    const { sent, factory } = stub({
      GetConsoleOutputCommand: { Output: Buffer.from(line).toString('base64') },
    });
    const ec2 = createEc2Api(CONFIG, factory);
    expect(await ec2.getConsoleOutput('i-1')).toBe(line);
    // A stopped instance answers `Latest` empty, so the default must not send it
    // (MOTIR-10805).
    expect(sent[0]).toEqual({ command: 'GetConsoleOutputCommand', input: { InstanceId: 'i-1' } });
    expect(await ec2.getConsoleOutput('i-1', { latest: true })).toBe(line);
    expect(sent[1]).toEqual({
      command: 'GetConsoleOutputCommand',
      input: { InstanceId: 'i-1', Latest: true },
    });

    const empty = createEc2Api(CONFIG, stub({ GetConsoleOutputCommand: {} }).factory);
    expect(await empty.getConsoleOutput('i-1')).toBeNull();
  });
});

describe('createEc2Api — the Spot fleet calls (MOTIR-12868)', () => {
  const TEMPLATE = {
    clientToken: 'tok-1',
    name: 'motir-runner-spot-tok-1',
    imageId: 'ami-1',
    securityGroupIds: ['sg-1'],
    userData: 'QUJD',
    metadataOptions: {
      httpTokens: 'required',
      httpPutResponseHopLimit: 1,
      httpEndpoint: 'enabled',
    },
    instanceInitiatedShutdownBehavior: 'terminate',
    blockDeviceMappings: [
      { deviceName: '/dev/sdb', volumeSizeGb: 20, volumeType: 'gp3', deleteOnTermination: true },
    ],
    instanceTags: [...TAGS, { key: 'Name', value: 'motir-runner-1' }],
    tags: TAGS,
  } as const;
  const FLEET = {
    clientToken: 'tok-1',
    type: 'instant',
    totalTargetCapacity: 1,
    defaultTargetCapacityType: 'spot',
    spotAllocationStrategy: 'price-capacity-optimized',
    launchTemplateId: 'lt-1',
    overrides: [
      { instanceType: 'm6i.large', subnetId: 'subnet-a' },
      { instanceType: 'm7i.large', subnetId: 'subnet-b' },
    ],
    tags: TAGS,
  } as const;

  it('creates the template with the launch inside it, tagging what it launches apart from the template itself', async () => {
    const { sent, factory } = stub({
      CreateLaunchTemplateCommand: { LaunchTemplate: { LaunchTemplateId: 'lt-1' } },
    });

    expect(await createEc2Api(CONFIG, factory).createLaunchTemplate(TEMPLATE)).toEqual({
      launchTemplateId: 'lt-1',
    });
    expect(sent[0]).toEqual({
      command: 'CreateLaunchTemplateCommand',
      input: {
        ClientToken: 'tok-1',
        LaunchTemplateName: 'motir-runner-spot-tok-1',
        LaunchTemplateData: {
          ImageId: 'ami-1',
          SecurityGroupIds: ['sg-1'],
          UserData: 'QUJD',
          MetadataOptions: {
            HttpTokens: 'required',
            HttpPutResponseHopLimit: 1,
            HttpEndpoint: 'enabled',
          },
          InstanceInitiatedShutdownBehavior: 'terminate',
          BlockDeviceMappings: [
            {
              DeviceName: '/dev/sdb',
              Ebs: { VolumeSize: 20, VolumeType: 'gp3', DeleteOnTermination: true },
            },
          ],
          TagSpecifications: [
            {
              ResourceType: 'instance',
              Tags: [...SDK_TAGS, { Key: 'Name', Value: 'motir-runner-1' }],
            },
            {
              ResourceType: 'volume',
              Tags: [...SDK_TAGS, { Key: 'Name', Value: 'motir-runner-1' }],
            },
          ],
        },
        TagSpecifications: [{ ResourceType: 'launch-template', Tags: SDK_TAGS }],
      },
    });
  });

  it('omits the block devices when there is no Docker disk, and refuses an answer with no id', async () => {
    const { sent, factory } = stub({ CreateLaunchTemplateCommand: {} });
    await expect(
      createEc2Api(CONFIG, factory).createLaunchTemplate({ ...TEMPLATE, blockDeviceMappings: [] }),
    ).rejects.toMatchObject({ code: 'MissingField.LaunchTemplateId' });
    expect(sent[0]!.input).not.toHaveProperty('LaunchTemplateData.BlockDeviceMappings');
  });

  it('deletes a template by id, or by name', async () => {
    const { sent, factory } = stub();
    const api = createEc2Api(CONFIG, factory);
    await api.deleteLaunchTemplate({ launchTemplateId: 'lt-1' });
    await api.deleteLaunchTemplate({ launchTemplateName: 'motir-runner-spot-tok-1' });
    expect(sent).toEqual([
      { command: 'DeleteLaunchTemplateCommand', input: { LaunchTemplateId: 'lt-1' } },
      {
        command: 'DeleteLaunchTemplateCommand',
        input: { LaunchTemplateName: 'motir-runner-spot-tok-1' },
      },
    ]);
  });

  it('asks for one instant Spot unit, price-capacity-optimized, terminate on interruption, no price cap, over every override', async () => {
    const { sent, factory } = stub({
      CreateFleetCommand: {
        FleetId: 'fleet-1',
        Instances: [{ InstanceIds: ['i-1'] }],
        Errors: [
          {
            ErrorCode: 'InsufficientInstanceCapacity',
            ErrorMessage: 'MARKER should never surface',
            LaunchTemplateAndOverrides: {
              Overrides: { InstanceType: 'm6i.large', SubnetId: 'subnet-a' },
            },
          },
        ],
      },
    });

    const answer = await createEc2Api(CONFIG, factory).createFleet(FLEET);

    expect(sent[0]).toEqual({
      command: 'CreateFleetCommand',
      input: {
        ClientToken: 'tok-1',
        Type: 'instant',
        TargetCapacitySpecification: { TotalTargetCapacity: 1, DefaultTargetCapacityType: 'spot' },
        SpotOptions: {
          AllocationStrategy: 'price-capacity-optimized',
          InstanceInterruptionBehavior: 'terminate',
        },
        LaunchTemplateConfigs: [
          {
            LaunchTemplateSpecification: { LaunchTemplateId: 'lt-1', Version: '$Latest' },
            Overrides: [
              { InstanceType: 'm6i.large', SubnetId: 'subnet-a' },
              { InstanceType: 'm7i.large', SubnetId: 'subnet-b' },
            ],
          },
        ],
        TagSpecifications: [{ ResourceType: 'fleet', Tags: SDK_TAGS }],
      },
    });
    expect(answer).toEqual({
      fleetId: 'fleet-1',
      instanceIds: ['i-1'],
      errors: [
        { code: 'InsufficientInstanceCapacity', instanceType: 'm6i.large', subnetId: 'subnet-a' },
      ],
    });
    expect(JSON.stringify(answer)).not.toContain('MARKER');
  });

  it('returns an answer of errors alone, naming no pool when EC2 names none — it never throws one', async () => {
    const { factory } = stub({ CreateFleetCommand: { Errors: [{}] } });
    expect(await createEc2Api(CONFIG, factory).createFleet(FLEET)).toEqual({
      fleetId: null,
      instanceIds: [],
      errors: [{ code: 'UnknownError', instanceType: null, subnetId: null }],
    });
    const empty = stub({ CreateFleetCommand: { Instances: [{}] } });
    expect(await createEc2Api(CONFIG, empty.factory).createFleet(FLEET)).toEqual({
      fleetId: null,
      instanceIds: [],
      errors: [],
    });
  });

  it('a refused call throws, carrying the code only', async () => {
    const refused = Object.assign(new Error('MARKER'), {
      name: 'UnauthorizedOperation',
      $metadata: { httpStatusCode: 403 },
    });
    const { factory } = stub({ CreateFleetCommand: refused });
    await expect(createEc2Api(CONFIG, factory).createFleet(FLEET)).rejects.toMatchObject({
      code: 'UnauthorizedOperation',
      httpStatus: 403,
      retryable: false,
    });
  });

  it('finds the Spot requests an instance fulfilled by the instance-id filter', async () => {
    const { sent, factory } = stub({
      DescribeSpotInstanceRequestsCommand: {
        SpotInstanceRequests: [
          {
            SpotInstanceRequestId: 'sir-1',
            State: 'closed',
            Status: { Code: 'instance-terminated-no-capacity' },
            InstanceId: 'i-1',
          },
        ],
      },
    });
    const requests = await createEc2Api(CONFIG, factory).describeSpotInstanceRequests({
      instanceId: 'i-1',
    });
    expect(sent[0]!.input).toEqual({ Filters: [{ Name: 'instance-id', Values: ['i-1'] }] });
    expect(requests).toEqual([
      {
        spotInstanceRequestId: 'sir-1',
        state: 'closed',
        statusCode: 'instance-terminated-no-capacity',
        instanceId: 'i-1',
      },
    ]);
  });
});

describe('createEc2Api — describeImages (MOTIR-10395)', () => {
  it('reads the named AMIs as the account sees them, with what an absent field is', async () => {
    const { sent, factory } = stub({
      DescribeImagesCommand: {
        Images: [
          {
            ImageId: 'ami-1',
            Name: 'motir-ci-runner-2.329.0-202611050900-4a9cb14',
            Description: 'Motir CI runner (commit 4a9cb14b54e2366d2a30ad19ac4b924dddca6d31)',
            OwnerId: '111122223333',
            CreationDate: '2026-11-05T09:00:00.000Z',
          },
          { ImageId: 'ami-2', Name: '', Description: '' },
        ],
      },
    });
    const ec2 = createEc2Api(CONFIG, factory);
    expect(await ec2.describeImages(['ami-1', 'ami-2'])).toEqual([
      {
        imageId: 'ami-1',
        name: 'motir-ci-runner-2.329.0-202611050900-4a9cb14',
        description: 'Motir CI runner (commit 4a9cb14b54e2366d2a30ad19ac4b924dddca6d31)',
        ownerId: '111122223333',
        creationDate: '2026-11-05T09:00:00.000Z',
      },
      { imageId: 'ami-2', name: null, description: null, ownerId: null, creationDate: null },
    ]);
    expect(sent[0]).toEqual({
      command: 'DescribeImagesCommand',
      input: { ImageIds: ['ami-1', 'ami-2'] },
    });

    const none = createEc2Api(CONFIG, stub({ DescribeImagesCommand: {} }).factory);
    expect(await none.describeImages(['ami-1'])).toEqual([]);
  });

  it('a refusal is an Ec2ApiError carrying the code', async () => {
    const refusal = Object.assign(new Error('no'), {
      name: 'UnauthorizedOperation',
      $metadata: { httpStatusCode: 403 },
    });
    const ec2 = createEc2Api(CONFIG, stub({ DescribeImagesCommand: refusal }).factory);
    await expect(ec2.describeImages(['ami-1'])).rejects.toMatchObject({
      code: 'UnauthorizedOperation',
      httpStatus: 403,
    });
  });
});

describe('createEc2Api — the persistent calls (MOTIR-9469)', () => {
  it('stops and starts by id, and reads an instance’s attached volumes by device', async () => {
    const { sent, factory } = stub({
      DescribeInstancesCommand: {
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-1',
                State: { Name: 'running' },
                BlockDeviceMappings: [
                  { DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-root' } },
                  { DeviceName: '/dev/sdf', Ebs: { VolumeId: 'vol-home' } },
                  { DeviceName: '/dev/sdg' },
                ],
              },
              { InstanceId: 'i-2', BlockDeviceMappings: [] },
            ],
          },
        ],
      },
    });
    const ec2 = createEc2Api(CONFIG, factory);
    await ec2.stopInstances(['i-1']);
    await ec2.startInstances(['i-1']);
    const { instances } = await ec2.describeInstances({ instanceIds: ['i-1'] });
    expect(sent.slice(0, 2)).toEqual([
      { command: 'StopInstancesCommand', input: { InstanceIds: ['i-1'] } },
      { command: 'StartInstancesCommand', input: { InstanceIds: ['i-1'] } },
    ]);
    expect(instances[0]!.volumes).toEqual([
      { deviceName: '/dev/xvda', volumeId: 'vol-root' },
      { deviceName: '/dev/sdf', volumeId: 'vol-home' },
    ]);
    expect(instances[1]!.volumes).toBeUndefined();
  });

  it('describes volumes by id or filter, reading the attachment, and deletes by id', async () => {
    const created = new Date('2026-10-24T10:00:00Z');
    const { sent, factory } = stub({
      DescribeVolumesCommand: {
        Volumes: [
          {
            VolumeId: 'vol-1',
            State: 'in-use',
            AvailabilityZone: 'us-east-1a',
            Size: 10,
            CreateTime: created,
            Attachments: [
              { InstanceId: 'i-old', State: 'detached' },
              { InstanceId: 'i-1', State: 'attached' },
            ],
            Tags: SDK_TAGS,
          },
          { VolumeId: 'vol-2' },
        ],
      },
    });
    const ec2 = createEc2Api(CONFIG, factory);
    expect((await ec2.describeVolumes({ volumeIds: ['vol-1'] })).volumes).toEqual([
      {
        volumeId: 'vol-1',
        state: 'in-use',
        availabilityZone: 'us-east-1a',
        sizeGb: 10,
        attachedInstanceId: 'i-1',
        createTime: created,
        tags: TAGS,
      },
      {
        volumeId: 'vol-2',
        state: '',
        availabilityZone: '',
        sizeGb: 0,
        attachedInstanceId: null,
        createTime: null,
        tags: [],
      },
    ]);
    await ec2.describeVolumes({
      filters: [{ name: 'tag:motir-shard', values: ['ci-1'] }],
      maxResults: 5,
      nextToken: 'p1',
    });
    await ec2.deleteVolume('vol-1');
    expect(sent.slice(0, 3)).toEqual([
      { command: 'DescribeVolumesCommand', input: { Filters: undefined, VolumeIds: ['vol-1'] } },
      {
        command: 'DescribeVolumesCommand',
        input: {
          Filters: [{ Name: 'tag:motir-shard', Values: ['ci-1'] }],
          MaxResults: 5,
          NextToken: 'p1',
        },
      },
      { command: 'DeleteVolumeCommand', input: { VolumeId: 'vol-1' } },
    ]);
  });

  it('pages volumes, reading a last page as nextToken null', async () => {
    const { factory } = stub({ DescribeVolumesCommand: { NextToken: 'p2' } });
    expect(await createEc2Api(CONFIG, factory).describeVolumes({})).toEqual({
      volumes: [],
      nextToken: 'p2',
    });
    const last = stub({ DescribeVolumesCommand: {} });
    expect(await createEc2Api(CONFIG, last.factory).describeVolumes({})).toEqual({
      volumes: [],
      nextToken: null,
    });
  });
});

describe('createEc2Api — the upkeep calls (MOTIR-9479)', () => {
  it('reads the user-data decoded, and an instance without one as null', async () => {
    const { sent, factory } = stub({
      DescribeInstanceAttributeCommand: {
        UserData: { Value: Buffer.from('#!/bin/bash\n').toString('base64') },
      },
    });
    expect(await createEc2Api(CONFIG, factory).describeInstanceUserData('i-1')).toBe(
      '#!/bin/bash\n',
    );
    expect(sent[0]).toEqual({
      command: 'DescribeInstanceAttributeCommand',
      input: { InstanceId: 'i-1', Attribute: 'userData' },
    });
    const none = stub({ DescribeInstanceAttributeCommand: { UserData: {} } });
    expect(await createEc2Api(CONFIG, none.factory).describeInstanceUserData('i-1')).toBeNull();
  });

  it('writes the user-data as raw bytes, and tags resources', async () => {
    const { sent, factory } = stub({});
    const ec2 = createEc2Api(CONFIG, factory);
    await ec2.modifyInstanceUserData('i-1', '#!/bin/bash\n');
    await ec2.createTags(['i-1'], [{ key: 'motir_image', value: 'img' }]);
    expect(sent[0]!.command).toBe('ModifyInstanceAttributeCommand');
    const input = sent[0]!.input as { InstanceId: string; UserData: { Value: Uint8Array } };
    expect(input.InstanceId).toBe('i-1');
    expect(Buffer.from(input.UserData.Value).toString('utf8')).toBe('#!/bin/bash\n');
    expect(sent[1]).toEqual({
      command: 'CreateTagsCommand',
      input: { Resources: ['i-1'], Tags: [{ Key: 'motir_image', Value: 'img' }] },
    });
  });
});
