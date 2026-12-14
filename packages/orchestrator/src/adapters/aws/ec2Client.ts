import {
  AssociateRouteTableCommand,
  AttachInternetGatewayCommand,
  AuthorizeSecurityGroupIngressCommand,
  CreateFleetCommand,
  CreateInternetGatewayCommand,
  CreateLaunchTemplateCommand,
  CreateRouteCommand,
  CreateRouteTableCommand,
  CreateSecurityGroupCommand,
  CreateSubnetCommand,
  CreateTagsCommand,
  CreateVpcCommand,
  DescribeAvailabilityZonesCommand,
  DescribeImagesCommand,
  DescribeInstanceAttributeCommand,
  DescribeInstancesCommand,
  DescribeInternetGatewaysCommand,
  DescribeRouteTablesCommand,
  DescribeSecurityGroupsCommand,
  DescribeSpotInstanceRequestsCommand,
  DeleteLaunchTemplateCommand,
  DeleteVolumeCommand,
  DescribeSubnetsCommand,
  DescribeVolumesCommand,
  DescribeVpcsCommand,
  EC2Client,
  ModifyInstanceAttributeCommand,
  GetConsoleOutputCommand,
  ModifySubnetAttributeCommand,
  RunInstancesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
  TerminateInstancesCommand,
  type Filter,
  type Image,
  type Instance,
  type ResourceType,
  type SpotInstanceRequest,
  type Tag,
  type Volume,
} from '@aws-sdk/client-ec2';

// The EC2 boundary (Story MOTIR-9270 · MOTIR-9273) — the one module that speaks
// the AWS SDK for EC2, the AWS twin of `../fly/flyMachines.ts`.
//
// `Ec2Api` is the adapter-level surface: plain shapes, no SDK type crosses it, so
// the network function, the orchestrator adapter (MOTIR-9276) and their in-memory
// fake (`test/contract/awsEc2Fake.ts`) all code against one interface. The SDK is
// imported here and nowhere outside `adapters/aws/` — the story's architecture
// guard (MOTIR-9280) holds that line.
//
// ⚠️ NO ENVIRONMENT READ. Credentials arrive as an argument, so add-shard can pass
// the short-lived credentials of a role it assumed in a new Organizations member
// account (`sessionToken`), and the composition root can pass a shard's own key.

/** Where an EC2 call goes and who it is made as. */
export interface AwsCredentialsConfig {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** Present for credentials from an assumed role (STS `AssumeRole`). */
  readonly sessionToken?: string;
  readonly region: string;
}

/** Where a client's credentials come from when they are not a fixed key: an
 *  assumed-role session the SDK asks for again before it expires (MOTIR-9460). */
export type AwsCredentialProvider = () => Promise<{
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}>;

/** A client on {@link AwsCredentialProvider} instead of a fixed key. */
export interface AwsProvidedCredentialsConfig {
  readonly credentialProvider: AwsCredentialProvider;
  readonly region: string;
}

/** A client on the SDK's DEFAULT credential chain — the process's own identity
 *  (an ECS task role, say), with no key and no assumed role (MOTIR-10794). */
export interface AwsDefaultCredentialsConfig {
  readonly defaultCredentials: true;
  readonly region: string;
}

/** One resource tag, as every create writes it and every describe returns it. */
export interface Ec2Tag {
  readonly key: string;
  readonly value: string;
}

/** One describe filter — `tag:<key>`, `vpc-id`, `state`, … as EC2 names them. */
export interface Ec2Filter {
  readonly name: string;
  readonly values: readonly string[];
}

/**
 * Any EC2 refusal or transport failure. `code` is AWS's error code
 * (`InvalidVpcID.NotFound`, `RequestLimitExceeded`) and NEVER the message: an
 * EC2 message about user-data can echo the value, and a code is what a caller
 * branches on.
 */
export class Ec2ApiError extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number | null,
    readonly retryable: boolean,
  ) {
    super(`EC2 refused a call (${code}${httpStatus === null ? '' : `, HTTP ${httpStatus}`}).`);
    this.name = 'Ec2ApiError';
  }
}

export interface Ec2AvailabilityZone {
  readonly zoneName: string;
  readonly state: string;
}

export interface Ec2Vpc {
  readonly vpcId: string;
  readonly cidrBlock: string;
  readonly tags: readonly Ec2Tag[];
}

export interface Ec2InternetGateway {
  readonly internetGatewayId: string;
  readonly attachedVpcIds: readonly string[];
  readonly tags: readonly Ec2Tag[];
}

export interface Ec2Route {
  readonly destinationCidrBlock: string | null;
  readonly gatewayId: string | null;
}

export interface Ec2RouteTable {
  readonly routeTableId: string;
  readonly vpcId: string;
  readonly routes: readonly Ec2Route[];
  readonly associatedSubnetIds: readonly string[];
  readonly tags: readonly Ec2Tag[];
}

export interface Ec2Subnet {
  readonly subnetId: string;
  readonly vpcId: string;
  readonly availabilityZone: string;
  readonly cidrBlock: string;
  readonly mapPublicIpOnLaunch: boolean;
  readonly tags: readonly Ec2Tag[];
}

export interface Ec2SecurityGroup {
  readonly groupId: string;
  readonly groupName: string;
  readonly vpcId: string;
  /** How many inbound rules the group holds — the shard's group holds none. */
  readonly ingressRuleCount: number;
  readonly tags: readonly Ec2Tag[];
}

/** One EC2 instance, as a describe or a launch reports it. */
export interface Ec2Instance {
  readonly instanceId: string;
  /** `pending` · `running` · `shutting-down` · `terminated` · `stopping` · `stopped`. */
  readonly state: string;
  readonly launchTime: Date | null;
  /** AWS's free-text reason for the last transition, e.g.
   *  `User initiated (2026-10-22 12:00:00 GMT)`; null when it gives none. */
  readonly stateTransitionReason: string | null;
  /**
   * EC2's STRUCTURED reason for the last state change (`StateReason.Code`), e.g.
   * `Server.SpotInstanceTermination` or `Client.UserInitiatedShutdown`
   * (MOTIR-11728). Absent when the answer gives none. Read this, never the
   * free-text `stateTransitionReason`, to learn WHY an instance ended.
   * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_StateReason.html
   */
  readonly stateReasonCode?: string;
  /**
   * `InstanceLifecycle` (MOTIR-11728): `spot`, `scheduled`, `capacity-block` or
   * `interruptible-capacity-reservation`; absent for an on-demand instance.
   * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_Instance.html
   */
  readonly instanceLifecycle?: string;
  /**
   * `SpotInstanceRequestId` (MOTIR-12751): the one-time Spot request a Spot
   * launch made, whose status says whether EC2 interrupted the instance — read
   * with {@link Ec2Api.describeSpotInstanceRequests}. Absent on an on-demand
   * instance.
   */
  readonly spotInstanceRequestId?: string;
  readonly availabilityZone: string | null;
  readonly tags: readonly Ec2Tag[];
  /** The public IPv4 address (`PublicIpAddress`), present only while the instance
   *  runs; a new one is assigned on every start (MOTIR-9470). Absent when none. */
  readonly publicIpAddress?: string;
  /** The EBS volumes attached to it, by device name (MOTIR-9469: an agent
   *  instance's home disk). Absent when the answer listed none. */
  readonly volumes?: ReadonlyArray<{ readonly deviceName: string; readonly volumeId: string }>;
}

/**
 * One Spot Instance request as `DescribeSpotInstanceRequests` answers it
 * (MOTIR-12751). `statusCode` is the request's `Status.Code` — EC2's own record
 * of what happened to the instance, e.g. `fulfilled`,
 * `instance-terminated-no-capacity` or `instance-terminated-by-user`.
 * https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/spot-request-status.html
 */
export interface Ec2SpotInstanceRequest {
  readonly spotInstanceRequestId: string;
  /** `open` · `active` · `closed` · `cancelled` · `failed` · `disabled`. */
  readonly state: string;
  /** `Status.Code`; null when the answer gives none. */
  readonly statusCode: string | null;
  /** The instance fulfilling the request; null when it names none. */
  readonly instanceId: string | null;
}

/** One EBS volume (MOTIR-9469) — an agent instance's home disk. */
export interface Ec2Volume {
  readonly volumeId: string;
  /** `creating` · `available` · `in-use` · `deleting` · `deleted` · `error`. */
  readonly state: string;
  readonly availabilityZone: string;
  readonly sizeGb: number;
  /** The instance it is attached to, when it is. */
  readonly attachedInstanceId: string | null;
  readonly createTime: Date | null;
  readonly tags: readonly Ec2Tag[];
}

/** One EBS mapping on a launch — the runner's Docker data disk, an agent's home. */
/** An AMI as `DescribeImages` shows it to the account asking. An image shared
 *  with that account shows its name and description, but not the tags the
 *  owner wrote on it: tags are visible only in the owning account. */
export interface Ec2Image {
  readonly imageId: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly ownerId: string | null;
  /** ISO 8601, as EC2 answers it. */
  readonly creationDate: string | null;
}

export interface Ec2BlockDeviceMapping {
  readonly deviceName: string;
  readonly volumeSizeGb: number;
  readonly volumeType: 'gp3';
  readonly deleteOnTermination: boolean;
}

/** A `RunInstances` request for ONE instance, in plain shapes. Every field the
 *  fleet sets is named, so the fake can record and a test can read it. */
export interface Ec2RunInstanceInput {
  /** Idempotency key: the same token answers the same instance. */
  readonly clientToken: string;
  readonly imageId: string;
  readonly instanceType: string;
  readonly subnetId: string;
  readonly securityGroupIds: readonly string[];
  /** Already base64, as `RunInstances` takes it. */
  readonly userData: string;
  readonly metadataOptions: {
    readonly httpTokens: 'required';
    readonly httpPutResponseHopLimit: number;
    readonly httpEndpoint: 'enabled';
  };
  readonly instanceInitiatedShutdownBehavior: 'terminate' | 'stop';
  readonly blockDeviceMappings: readonly Ec2BlockDeviceMapping[];
  /** Written on the instance AND its volumes in the same call. */
  readonly tags: readonly Ec2Tag[];
  /** Also write `tags` on the launch's network interface (an index VM's, so cost
   *  tooling sees every billed resource — MOTIR-9450). A runner's launch omits it. */
  readonly tagNetworkInterface?: boolean;
  /** The instance profile the VM boots with, by name — an index VM's only
   *  (MOTIR-10123), so it can pull its image from ECR. A runner's launch omits it. */
  readonly iamInstanceProfileName?: string;
  /** The instance profile by ARN, in place of a name — the install fleet's,
   *  which its infrastructure passes as an ARN (MOTIR-10794). */
  readonly iamInstanceProfileArn?: string;
  /**
   * Launch as a Spot Instance (MOTIR-11716), sent as `InstanceMarketOptions`
   * `{ MarketType: 'spot', SpotOptions: { SpotInstanceType: 'one-time',
   * InstanceInterruptionBehavior: 'terminate' } }` with no `MaxPrice`, so the
   * price is capped at the On-Demand price. Absent = On-Demand, and the request
   * carries no market option at all. `tags` still go on the instance and its
   * volumes only: no `spot-instances-request` tag specification is ever sent,
   * so the launch needs no `ec2:CreateTags` on that resource.
   */
  readonly market?: 'spot';
}

/**
 * A `CreateLaunchTemplate` request (MOTIR-12868): the launch a Spot CI runner's
 * instant fleet makes, in the same plain shapes as {@link Ec2RunInstanceInput} —
 * everything but the instance type and the subnet, which the fleet's overrides
 * name. `instanceTags` go on every instance it launches and on its volumes;
 * `tags` on the template itself, at creation.
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateLaunchTemplate.html
 */
export interface Ec2LaunchTemplateInput {
  /** Idempotency key: a resend with the same token creates no second template. */
  readonly clientToken: string;
  /** Unique in the account and region; 3–128 of `[a-zA-Z0-9().-/_]`. */
  readonly name: string;
  readonly imageId: string;
  readonly securityGroupIds: readonly string[];
  /** Already base64, as `RequestLaunchTemplateData.UserData` takes it. */
  readonly userData: string;
  readonly metadataOptions: Ec2RunInstanceInput['metadataOptions'];
  readonly instanceInitiatedShutdownBehavior: 'terminate' | 'stop';
  readonly blockDeviceMappings: readonly Ec2BlockDeviceMapping[];
  /** Written on each instance the template launches AND its volumes. */
  readonly instanceTags: readonly Ec2Tag[];
  /** Written on the launch template itself. */
  readonly tags: readonly Ec2Tag[];
}

/** One launch-template override of a fleet: a Spot pool, (type, subnet). */
export interface Ec2FleetOverride {
  readonly instanceType: string;
  readonly subnetId: string;
}

/**
 * A `CreateFleet` request (MOTIR-12868) for ONE instance. Only the shape the CI
 * runner's Spot launch sends can be expressed: an `instant` fleet (one
 * synchronous attempt, never a standing request) of total target capacity 1,
 * every unit Spot, placed by `price-capacity-optimized`, interrupted by
 * termination. Each fixed value is still a field, so a fake records and a test
 * reads exactly what was asked.
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateFleet.html
 */
export interface Ec2CreateFleetInput {
  /** Idempotency key: a resend with the same token answers the same fleet. */
  readonly clientToken: string;
  readonly type: 'instant';
  readonly totalTargetCapacity: 1;
  readonly defaultTargetCapacityType: 'spot';
  readonly spotAllocationStrategy: 'price-capacity-optimized';
  readonly launchTemplateId: string;
  readonly overrides: readonly Ec2FleetOverride[];
  /** Written on the fleet resource itself. */
  readonly tags: readonly Ec2Tag[];
}

/** One pool's refusal in an instant fleet's answer: the AWS error CODE, never
 *  its message, and the pool it was said of when the answer names one. */
export interface Ec2FleetError {
  readonly code: string;
  readonly instanceType: string | null;
  readonly subnetId: string | null;
}

/** An instant fleet's answer: the instances it launched — by id; EC2 answers no
 *  more — and every pool's refusal. Instances AND errors can both be present. */
export interface Ec2CreateFleetResult {
  readonly fleetId: string | null;
  readonly instanceIds: readonly string[];
  readonly errors: readonly Ec2FleetError[];
}

export interface Ec2DescribeInstancesInput {
  readonly filters?: readonly Ec2Filter[];
  readonly instanceIds?: readonly string[];
  /** Page size (EC2 takes 5–1000); not allowed together with `instanceIds`. */
  readonly maxResults?: number;
  readonly nextToken?: string;
}

/**
 * The EC2 calls the AWS fleet makes, in adapter-level shapes. Every method throws
 * {@link Ec2ApiError} on a refusal. Grown per card: the network calls here, the
 * instance calls with the adapter.
 */
export interface Ec2Api {
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeAvailabilityZones.html */
  describeAvailabilityZones(filters: readonly Ec2Filter[]): Promise<Ec2AvailabilityZone[]>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeVpcs.html */
  describeVpcs(filters: readonly Ec2Filter[]): Promise<Ec2Vpc[]>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateVpc.html */
  createVpc(input: { cidrBlock: string; tags: readonly Ec2Tag[] }): Promise<{ vpcId: string }>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeInternetGateways.html */
  describeInternetGateways(filters: readonly Ec2Filter[]): Promise<Ec2InternetGateway[]>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateInternetGateway.html */
  createInternetGateway(input: { tags: readonly Ec2Tag[] }): Promise<{ internetGatewayId: string }>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_AttachInternetGateway.html */
  attachInternetGateway(input: { internetGatewayId: string; vpcId: string }): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeRouteTables.html */
  describeRouteTables(filters: readonly Ec2Filter[]): Promise<Ec2RouteTable[]>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateRouteTable.html */
  createRouteTable(input: {
    vpcId: string;
    tags: readonly Ec2Tag[];
  }): Promise<{ routeTableId: string }>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateRoute.html */
  createRoute(input: {
    routeTableId: string;
    destinationCidrBlock: string;
    gatewayId: string;
  }): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_AssociateRouteTable.html */
  associateRouteTable(input: { routeTableId: string; subnetId: string }): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeSubnets.html */
  describeSubnets(filters: readonly Ec2Filter[]): Promise<Ec2Subnet[]>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateSubnet.html */
  createSubnet(input: {
    vpcId: string;
    cidrBlock: string;
    availabilityZone: string;
    tags: readonly Ec2Tag[];
  }): Promise<{ subnetId: string }>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifySubnetAttribute.html */
  modifySubnetAttribute(input: { subnetId: string; mapPublicIpOnLaunch: boolean }): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeSecurityGroups.html */
  describeSecurityGroups(filters: readonly Ec2Filter[]): Promise<Ec2SecurityGroup[]>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateSecurityGroup.html */
  createSecurityGroup(input: {
    groupName: string;
    description: string;
    vpcId: string;
    tags: readonly Ec2Tag[];
  }): Promise<{ groupId: string }>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_RunInstances.html */
  runInstances(input: Ec2RunInstanceInput): Promise<Ec2Instance>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeInstances.html —
   *  an unknown id is `InvalidInstanceID.NotFound`, a malformed one
   *  `InvalidInstanceID.Malformed`, both thrown. */
  describeInstances(
    input: Ec2DescribeInstancesInput,
  ): Promise<{ instances: Ec2Instance[]; nextToken: string | null }>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeSpotInstanceRequests.html —
   *  the named Spot requests (MOTIR-12751), or — given `{ instanceId }` — those the
   *  `instance-id` filter finds for that instance (MOTIR-12868), none being an
   *  empty answer. An unknown NAMED id is `InvalidSpotInstanceRequestID.NotFound`,
   *  thrown. */
  describeSpotInstanceRequests(
    query: readonly string[] | { readonly instanceId: string },
  ): Promise<Ec2SpotInstanceRequest[]>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateLaunchTemplate.html —
   *  the template's id (MOTIR-12868). */
  createLaunchTemplate(input: Ec2LaunchTemplateInput): Promise<{ launchTemplateId: string }>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DeleteLaunchTemplate.html —
   *  the template and every version of it (MOTIR-12868), by id — or by name, when
   *  the create's outcome was never answered. A template that does not exist is
   *  `InvalidLaunchTemplateId.NotFound` / `InvalidLaunchTemplateName.NotFoundException`,
   *  thrown. */
  deleteLaunchTemplate(
    ref: { readonly launchTemplateId: string } | { readonly launchTemplateName: string },
  ): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateFleet.html —
   *  an instant fleet's instances and per-pool errors (MOTIR-12868). An answer
   *  that carries errors is RETURNED, never thrown: only a refusal of the call
   *  itself throws. */
  createFleet(input: Ec2CreateFleetInput): Promise<Ec2CreateFleetResult>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_TerminateInstances.html */
  terminateInstances(instanceIds: readonly string[]): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_StopInstances.html —
   *  stopping a stopped instance succeeds; a terminated one is `IncorrectInstanceState`. */
  stopInstances(instanceIds: readonly string[]): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_StartInstances.html —
   *  starting a running instance succeeds; a stopping one is `IncorrectInstanceState`. */
  startInstances(instanceIds: readonly string[]): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeVolumes.html —
   *  an unknown id is `InvalidVolume.NotFound`, thrown. */
  describeVolumes(input: {
    volumeIds?: readonly string[];
    filters?: readonly Ec2Filter[];
    /** Page size (EC2 takes 5–500); not allowed together with `volumeIds`. */
    maxResults?: number;
    nextToken?: string;
  }): Promise<{ volumes: Ec2Volume[]; nextToken: string | null }>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DeleteVolume.html —
   *  an attached volume is `VolumeInUse`; an unknown one `InvalidVolume.NotFound`. */
  deleteVolume(volumeId: string): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeInstanceAttribute.html —
   *  the instance's user-data as RAW text (EC2 answers it base64; this decodes),
   *  null when it has none. An unknown id is `InvalidInstanceID.NotFound`. */
  describeInstanceUserData(instanceId: string): Promise<string | null>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifyInstanceAttribute.html —
   *  replace the user-data with RAW `userData` (the SDK base64-encodes a blob
   *  attribute). EC2 allows it only on a stopped instance: `IncorrectInstanceState`. */
  modifyInstanceUserData(instanceId: string, userData: string): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateTags.html —
   *  adds or overwrites each tag on each resource. */
  createTags(resourceIds: readonly string[], tags: readonly Ec2Tag[]): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_AuthorizeSecurityGroupIngress.html —
   *  one TCP port from one IPv4 range; a rule that already exists is
   *  `InvalidPermission.Duplicate`, thrown (MOTIR-9470). */
  authorizeSecurityGroupIngress(input: {
    groupId: string;
    port: number;
    cidrIp: string;
    description: string;
  }): Promise<void>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeImages.html —
   *  the named AMIs this account can launch, its own and those shared with it.
   *  An unknown or deregistered id is `InvalidAMIID.NotFound` (or
   *  `InvalidAMIID.Unavailable`), a malformed one `InvalidAMIID.Malformed`, all
   *  thrown. */
  describeImages(imageIds: readonly string[]): Promise<Ec2Image[]>;
  /** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_GetConsoleOutput.html —
   *  the instance's serial console, decoded. By default the BUFFERED output EC2
   *  posts a few minutes after a state transition; `latest` asks a Nitro
   *  instance for its live output instead, which a STOPPED instance answers
   *  empty (MOTIR-10805). Null when EC2 holds none yet. An unknown id throws as
   *  `describeInstances` does. */
  getConsoleOutput(
    instanceId: string,
    options?: { readonly latest?: boolean },
  ): Promise<string | null>;
}

/** The slice of `EC2Client` the factory uses — what a test stubs. */
export interface Ec2SdkClient {
  send(command: unknown): Promise<unknown>;
}

/** How the factory builds its SDK client — the default is `new EC2Client(config)`. */
export type Ec2SdkClientFactory = (config: {
  region: string;
  /** Absent: the SDK's default credential chain. */
  credentials?:
    | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
    | AwsCredentialProvider;
}) => Ec2SdkClient;

const defaultClientFactory: Ec2SdkClientFactory = (config) => new EC2Client(config);

function sdkFilters(filters: readonly Ec2Filter[]): Filter[] | undefined {
  return filters.length > 0
    ? filters.map((f) => ({ Name: f.name, Values: [...f.values] }))
    : undefined;
}

function sdkTagSpecs(resourceType: ResourceType, tags: readonly Ec2Tag[]) {
  return [{ ResourceType: resourceType, Tags: tags.map((t) => ({ Key: t.key, Value: t.value })) }];
}

function tagsOf(tags: readonly Tag[] | undefined): Ec2Tag[] {
  return (tags ?? []).map((t) => ({ key: t.Key ?? '', value: t.Value ?? '' }));
}

/** Required string from an SDK answer; a missing id is a malformed answer. */
function required(value: string | undefined, what: string): string {
  if (!value) throw new Ec2ApiError(`MissingField.${what}`, null, false);
  return value;
}

interface SdkErrorShape {
  readonly name?: unknown;
  readonly Code?: unknown;
  readonly $metadata?: { readonly httpStatusCode?: unknown };
  readonly $retryable?: unknown;
}

/** Turn whatever the SDK threw into an {@link Ec2ApiError} carrying the code only. */
export function toEc2ApiError(err: unknown): Ec2ApiError {
  if (err instanceof Ec2ApiError) return err;
  const shape = (typeof err === 'object' && err !== null ? err : {}) as SdkErrorShape;
  const code =
    typeof shape.Code === 'string' && shape.Code
      ? shape.Code
      : typeof shape.name === 'string' && shape.name
        ? shape.name
        : 'UnknownError';
  const status =
    typeof shape.$metadata?.httpStatusCode === 'number' ? shape.$metadata.httpStatusCode : null;
  const retryable = Boolean(shape.$retryable) || status === null || status >= 500;
  return new Ec2ApiError(code, status, retryable);
}

/** An {@link Ec2Api} over `@aws-sdk/client-ec2`. `clientFactory` is the test seam. */
export function createEc2Api(
  config: AwsCredentialsConfig | AwsProvidedCredentialsConfig | AwsDefaultCredentialsConfig,
  clientFactory: Ec2SdkClientFactory = defaultClientFactory,
): Ec2Api {
  const client = clientFactory(
    'defaultCredentials' in config
      ? { region: config.region }
      : {
          region: config.region,
          credentials:
            'credentialProvider' in config
              ? config.credentialProvider
              : {
                  accessKeyId: config.accessKeyId,
                  secretAccessKey: config.secretAccessKey,
                  ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
                },
        },
  );
  async function send<T>(command: unknown): Promise<T> {
    try {
      return (await client.send(command)) as T;
    } catch (err) {
      throw toEc2ApiError(err);
    }
  }
  return { ...networkCalls(send), ...instanceCalls(send) };
}

type Send = <T>(command: unknown) => Promise<T>;

type InstanceMethod =
  | 'runInstances'
  | 'describeInstances'
  | 'describeSpotInstanceRequests'
  | 'createLaunchTemplate'
  | 'deleteLaunchTemplate'
  | 'createFleet'
  | 'terminateInstances'
  | 'stopInstances'
  | 'startInstances'
  | 'describeVolumes'
  | 'deleteVolume'
  | 'describeInstanceUserData'
  | 'modifyInstanceUserData'
  | 'createTags'
  | 'authorizeSecurityGroupIngress'
  | 'getConsoleOutput'
  | 'describeImages';
type NetworkCalls = Omit<Ec2Api, InstanceMethod>;
type InstanceCalls = Pick<Ec2Api, InstanceMethod>;

function toInstance(i: Instance): Ec2Instance {
  return {
    instanceId: required(i.InstanceId, 'InstanceId'),
    state: i.State?.Name ?? '',
    launchTime: i.LaunchTime ?? null,
    stateTransitionReason: i.StateTransitionReason || null,
    ...(i.StateReason?.Code ? { stateReasonCode: i.StateReason.Code } : {}),
    ...(i.InstanceLifecycle ? { instanceLifecycle: i.InstanceLifecycle } : {}),
    ...(i.SpotInstanceRequestId ? { spotInstanceRequestId: i.SpotInstanceRequestId } : {}),
    availabilityZone: i.Placement?.AvailabilityZone ?? null,
    tags: tagsOf(i.Tags),
    ...(i.PublicIpAddress ? { publicIpAddress: i.PublicIpAddress } : {}),
    ...(i.BlockDeviceMappings?.length
      ? {
          volumes: i.BlockDeviceMappings.flatMap((m) =>
            m.DeviceName && m.Ebs?.VolumeId
              ? [{ deviceName: m.DeviceName, volumeId: m.Ebs.VolumeId }]
              : [],
          ),
        }
      : {}),
  };
}

function toVolume(v: Volume): Ec2Volume {
  return {
    volumeId: required(v.VolumeId, 'VolumeId'),
    state: v.State ?? '',
    availabilityZone: v.AvailabilityZone ?? '',
    sizeGb: v.Size ?? 0,
    attachedInstanceId:
      v.Attachments?.find((a) => a.State === 'attached' || a.State === 'attaching')?.InstanceId ??
      null,
    createTime: v.CreateTime ?? null,
    tags: tagsOf(v.Tags),
  };
}

function instanceCalls(send: Send): InstanceCalls {
  return {
    async runInstances(input) {
      // Parameter names per the RunInstances reference and the SDK's
      // `RunInstancesRequest`; `MetadataOptions` per `InstanceMetadataOptionsRequest`,
      // `BlockDeviceMappings[].Ebs` per `EbsBlockDevice`.
      const out = await send<{ Instances?: Instance[] }>(
        new RunInstancesCommand({
          ClientToken: input.clientToken,
          ImageId: input.imageId,
          InstanceType: input.instanceType as never,
          MinCount: 1,
          MaxCount: 1,
          SubnetId: input.subnetId,
          SecurityGroupIds: [...input.securityGroupIds],
          UserData: input.userData,
          MetadataOptions: {
            HttpTokens: input.metadataOptions.httpTokens,
            HttpPutResponseHopLimit: input.metadataOptions.httpPutResponseHopLimit,
            HttpEndpoint: input.metadataOptions.httpEndpoint,
          },
          InstanceInitiatedShutdownBehavior: input.instanceInitiatedShutdownBehavior,
          // `InstanceMarketOptionsRequest` / `SpotMarketOptions`: one-time, ended
          // (never stopped or hibernated) on interruption, and no MaxPrice.
          ...(input.market === 'spot'
            ? {
                InstanceMarketOptions: {
                  MarketType: 'spot' as const,
                  SpotOptions: {
                    SpotInstanceType: 'one-time' as const,
                    InstanceInterruptionBehavior: 'terminate' as const,
                  },
                },
              }
            : {}),
          ...(input.iamInstanceProfileArn
            ? { IamInstanceProfile: { Arn: input.iamInstanceProfileArn } }
            : input.iamInstanceProfileName
              ? { IamInstanceProfile: { Name: input.iamInstanceProfileName } }
              : {}),
          ...(input.blockDeviceMappings.length > 0
            ? {
                BlockDeviceMappings: input.blockDeviceMappings.map((m) => ({
                  DeviceName: m.deviceName,
                  Ebs: {
                    VolumeSize: m.volumeSizeGb,
                    VolumeType: m.volumeType,
                    DeleteOnTermination: m.deleteOnTermination,
                  },
                })),
              }
            : {}),
          TagSpecifications: [
            ...sdkTagSpecs('instance', input.tags),
            ...sdkTagSpecs('volume', input.tags),
            ...(input.tagNetworkInterface ? sdkTagSpecs('network-interface', input.tags) : []),
          ],
        }),
      );
      const instance = out.Instances?.[0];
      if (!instance) throw new Ec2ApiError('MissingField.Instances', null, false);
      return toInstance(instance);
    },
    async describeInstances({ filters = [], instanceIds, maxResults, nextToken }) {
      const out = await send<{
        Reservations?: { Instances?: Instance[] }[];
        NextToken?: string;
      }>(
        new DescribeInstancesCommand({
          Filters: sdkFilters(filters),
          ...(instanceIds ? { InstanceIds: [...instanceIds] } : {}),
          ...(maxResults ? { MaxResults: maxResults } : {}),
          ...(nextToken ? { NextToken: nextToken } : {}),
        }),
      );
      return {
        instances: (out.Reservations ?? []).flatMap((r) => (r.Instances ?? []).map(toInstance)),
        nextToken: out.NextToken || null,
      };
    },
    async describeSpotInstanceRequests(query) {
      const out = await send<{ SpotInstanceRequests?: SpotInstanceRequest[] }>(
        new DescribeSpotInstanceRequestsCommand(
          'instanceId' in query
            ? { Filters: [{ Name: 'instance-id', Values: [query.instanceId] }] }
            : { SpotInstanceRequestIds: [...query] },
        ),
      );
      return (out.SpotInstanceRequests ?? []).map((r) => ({
        spotInstanceRequestId: required(r.SpotInstanceRequestId, 'SpotInstanceRequestId'),
        state: r.State ?? '',
        statusCode: r.Status?.Code || null,
        instanceId: r.InstanceId || null,
      }));
    },
    async createLaunchTemplate(input) {
      // `RequestLaunchTemplateData` mirrors RunInstances' request field for field;
      // its TagSpecifications tag what the template LAUNCHES, the outer ones the
      // template itself.
      const out = await send<{ LaunchTemplate?: { LaunchTemplateId?: string } }>(
        new CreateLaunchTemplateCommand({
          ClientToken: input.clientToken,
          LaunchTemplateName: input.name,
          LaunchTemplateData: {
            ImageId: input.imageId,
            SecurityGroupIds: [...input.securityGroupIds],
            UserData: input.userData,
            MetadataOptions: {
              HttpTokens: input.metadataOptions.httpTokens,
              HttpPutResponseHopLimit: input.metadataOptions.httpPutResponseHopLimit,
              HttpEndpoint: input.metadataOptions.httpEndpoint,
            },
            InstanceInitiatedShutdownBehavior: input.instanceInitiatedShutdownBehavior,
            ...(input.blockDeviceMappings.length > 0
              ? {
                  BlockDeviceMappings: input.blockDeviceMappings.map((m) => ({
                    DeviceName: m.deviceName,
                    Ebs: {
                      VolumeSize: m.volumeSizeGb,
                      VolumeType: m.volumeType,
                      DeleteOnTermination: m.deleteOnTermination,
                    },
                  })),
                }
              : {}),
            TagSpecifications: [
              ...sdkTagSpecs('instance', input.instanceTags),
              ...sdkTagSpecs('volume', input.instanceTags),
            ],
          },
          TagSpecifications: sdkTagSpecs('launch-template', input.tags),
        }),
      );
      return {
        launchTemplateId: required(out.LaunchTemplate?.LaunchTemplateId, 'LaunchTemplateId'),
      };
    },
    async deleteLaunchTemplate(ref) {
      await send(
        new DeleteLaunchTemplateCommand(
          'launchTemplateId' in ref
            ? { LaunchTemplateId: ref.launchTemplateId }
            : { LaunchTemplateName: ref.launchTemplateName },
        ),
      );
    },
    async createFleet(input) {
      const out = await send<{
        FleetId?: string;
        Instances?: Array<{ InstanceIds?: string[] }>;
        Errors?: Array<{
          ErrorCode?: string;
          LaunchTemplateAndOverrides?: {
            Overrides?: { InstanceType?: string; SubnetId?: string };
          };
        }>;
      }>(
        new CreateFleetCommand({
          ClientToken: input.clientToken,
          Type: input.type,
          TargetCapacitySpecification: {
            TotalTargetCapacity: input.totalTargetCapacity,
            DefaultTargetCapacityType: input.defaultTargetCapacityType,
          },
          // No MaxTotalPrice and no per-override MaxPrice: the Spot price is
          // capped at the On-Demand price, as the RunInstances Spot launch is.
          SpotOptions: {
            AllocationStrategy: input.spotAllocationStrategy,
            InstanceInterruptionBehavior: 'terminate',
          },
          LaunchTemplateConfigs: [
            {
              LaunchTemplateSpecification: {
                LaunchTemplateId: input.launchTemplateId,
                Version: '$Latest',
              },
              Overrides: input.overrides.map((o) => ({
                InstanceType: o.instanceType as never,
                SubnetId: o.subnetId,
              })),
            },
          ],
          TagSpecifications: sdkTagSpecs('fleet', input.tags),
        }),
      );
      return {
        fleetId: out.FleetId || null,
        instanceIds: (out.Instances ?? []).flatMap((i) => i.InstanceIds ?? []),
        // The CODE only: `ErrorMessage` is dropped here, so it can reach no log.
        errors: (out.Errors ?? []).map((e) => ({
          code: e.ErrorCode || 'UnknownError',
          instanceType: e.LaunchTemplateAndOverrides?.Overrides?.InstanceType ?? null,
          subnetId: e.LaunchTemplateAndOverrides?.Overrides?.SubnetId ?? null,
        })),
      };
    },
    async terminateInstances(instanceIds) {
      await send(new TerminateInstancesCommand({ InstanceIds: [...instanceIds] }));
    },
    async stopInstances(instanceIds) {
      await send(new StopInstancesCommand({ InstanceIds: [...instanceIds] }));
    },
    async startInstances(instanceIds) {
      await send(new StartInstancesCommand({ InstanceIds: [...instanceIds] }));
    },
    async describeVolumes({ volumeIds, filters = [], maxResults, nextToken }) {
      const out = await send<{ Volumes?: Volume[]; NextToken?: string }>(
        new DescribeVolumesCommand({
          Filters: sdkFilters(filters),
          ...(volumeIds ? { VolumeIds: [...volumeIds] } : {}),
          ...(maxResults ? { MaxResults: maxResults } : {}),
          ...(nextToken ? { NextToken: nextToken } : {}),
        }),
      );
      return { volumes: (out.Volumes ?? []).map(toVolume), nextToken: out.NextToken || null };
    },
    async deleteVolume(volumeId) {
      await send(new DeleteVolumeCommand({ VolumeId: volumeId }));
    },
    async describeInstanceUserData(instanceId) {
      const out = await send<{ UserData?: { Value?: string } }>(
        new DescribeInstanceAttributeCommand({ InstanceId: instanceId, Attribute: 'userData' }),
      );
      const value = out.UserData?.Value;
      return value ? Buffer.from(value, 'base64').toString('utf8') : null;
    },
    async modifyInstanceUserData(instanceId, userData) {
      // `BlobAttributeValue.Value` is a blob: the SDK base64-encodes it on the
      // wire, so it is handed the raw bytes ("If you are using an AWS SDK or
      // command line tool, base64-encoding is performed for you").
      await send(
        new ModifyInstanceAttributeCommand({
          InstanceId: instanceId,
          UserData: { Value: Buffer.from(userData, 'utf8') },
        }),
      );
    },
    async authorizeSecurityGroupIngress({ groupId, port, cidrIp, description }) {
      await send(
        new AuthorizeSecurityGroupIngressCommand({
          GroupId: groupId,
          IpPermissions: [
            {
              IpProtocol: 'tcp',
              FromPort: port,
              ToPort: port,
              IpRanges: [{ CidrIp: cidrIp, Description: description }],
            },
          ],
        }),
      );
    },
    async createTags(resourceIds, tags) {
      await send(
        new CreateTagsCommand({
          Resources: [...resourceIds],
          Tags: tags.map((t) => ({ Key: t.key, Value: t.value })),
        }),
      );
    },
    async getConsoleOutput(instanceId, options) {
      const out = await send<{ Output?: string }>(
        new GetConsoleOutputCommand({
          InstanceId: instanceId,
          ...(options?.latest ? { Latest: true } : {}),
        }),
      );
      return out.Output ? Buffer.from(out.Output, 'base64').toString('utf8') : null;
    },
    async describeImages(imageIds) {
      const out = await send<{ Images?: Image[] }>(
        new DescribeImagesCommand({ ImageIds: [...imageIds] }),
      );
      return (out.Images ?? []).map((i) => ({
        imageId: required(i.ImageId, 'ImageId'),
        name: i.Name || null,
        description: i.Description || null,
        ownerId: i.OwnerId || null,
        creationDate: i.CreationDate || null,
      }));
    },
  };
}

function networkCalls(send: Send): NetworkCalls {
  return {
    async describeAvailabilityZones(filters) {
      const out = await send<{ AvailabilityZones?: { ZoneName?: string; State?: string }[] }>(
        new DescribeAvailabilityZonesCommand({ Filters: sdkFilters(filters) }),
      );
      return (out.AvailabilityZones ?? []).map((z) => ({
        zoneName: required(z.ZoneName, 'ZoneName'),
        state: z.State ?? '',
      }));
    },
    async describeVpcs(filters) {
      const out = await send<{ Vpcs?: { VpcId?: string; CidrBlock?: string; Tags?: Tag[] }[] }>(
        new DescribeVpcsCommand({ Filters: sdkFilters(filters) }),
      );
      return (out.Vpcs ?? []).map((v) => ({
        vpcId: required(v.VpcId, 'VpcId'),
        cidrBlock: v.CidrBlock ?? '',
        tags: tagsOf(v.Tags),
      }));
    },
    async createVpc({ cidrBlock, tags }) {
      const out = await send<{ Vpc?: { VpcId?: string } }>(
        new CreateVpcCommand({ CidrBlock: cidrBlock, TagSpecifications: sdkTagSpecs('vpc', tags) }),
      );
      return { vpcId: required(out.Vpc?.VpcId, 'VpcId') };
    },
    async describeInternetGateways(filters) {
      const out = await send<{
        InternetGateways?: {
          InternetGatewayId?: string;
          Attachments?: { VpcId?: string }[];
          Tags?: Tag[];
        }[];
      }>(new DescribeInternetGatewaysCommand({ Filters: sdkFilters(filters) }));
      return (out.InternetGateways ?? []).map((g) => ({
        internetGatewayId: required(g.InternetGatewayId, 'InternetGatewayId'),
        attachedVpcIds: (g.Attachments ?? []).flatMap((a) => (a.VpcId ? [a.VpcId] : [])),
        tags: tagsOf(g.Tags),
      }));
    },
    async createInternetGateway({ tags }) {
      const out = await send<{ InternetGateway?: { InternetGatewayId?: string } }>(
        new CreateInternetGatewayCommand({
          TagSpecifications: sdkTagSpecs('internet-gateway', tags),
        }),
      );
      return {
        internetGatewayId: required(out.InternetGateway?.InternetGatewayId, 'InternetGatewayId'),
      };
    },
    async attachInternetGateway({ internetGatewayId, vpcId }) {
      await send(
        new AttachInternetGatewayCommand({ InternetGatewayId: internetGatewayId, VpcId: vpcId }),
      );
    },
    async describeRouteTables(filters) {
      const out = await send<{
        RouteTables?: {
          RouteTableId?: string;
          VpcId?: string;
          Routes?: { DestinationCidrBlock?: string; GatewayId?: string }[];
          Associations?: { SubnetId?: string }[];
          Tags?: Tag[];
        }[];
      }>(new DescribeRouteTablesCommand({ Filters: sdkFilters(filters) }));
      return (out.RouteTables ?? []).map((t) => ({
        routeTableId: required(t.RouteTableId, 'RouteTableId'),
        vpcId: t.VpcId ?? '',
        routes: (t.Routes ?? []).map((r) => ({
          destinationCidrBlock: r.DestinationCidrBlock ?? null,
          gatewayId: r.GatewayId ?? null,
        })),
        associatedSubnetIds: (t.Associations ?? []).flatMap((a) =>
          a.SubnetId ? [a.SubnetId] : [],
        ),
        tags: tagsOf(t.Tags),
      }));
    },
    async createRouteTable({ vpcId, tags }) {
      const out = await send<{ RouteTable?: { RouteTableId?: string } }>(
        new CreateRouteTableCommand({
          VpcId: vpcId,
          TagSpecifications: sdkTagSpecs('route-table', tags),
        }),
      );
      return { routeTableId: required(out.RouteTable?.RouteTableId, 'RouteTableId') };
    },
    async createRoute({ routeTableId, destinationCidrBlock, gatewayId }) {
      await send(
        new CreateRouteCommand({
          RouteTableId: routeTableId,
          DestinationCidrBlock: destinationCidrBlock,
          GatewayId: gatewayId,
        }),
      );
    },
    async associateRouteTable({ routeTableId, subnetId }) {
      await send(
        new AssociateRouteTableCommand({ RouteTableId: routeTableId, SubnetId: subnetId }),
      );
    },
    async describeSubnets(filters) {
      const out = await send<{
        Subnets?: {
          SubnetId?: string;
          VpcId?: string;
          AvailabilityZone?: string;
          CidrBlock?: string;
          MapPublicIpOnLaunch?: boolean;
          Tags?: Tag[];
        }[];
      }>(new DescribeSubnetsCommand({ Filters: sdkFilters(filters) }));
      return (out.Subnets ?? []).map((s) => ({
        subnetId: required(s.SubnetId, 'SubnetId'),
        vpcId: s.VpcId ?? '',
        availabilityZone: s.AvailabilityZone ?? '',
        cidrBlock: s.CidrBlock ?? '',
        mapPublicIpOnLaunch: s.MapPublicIpOnLaunch === true,
        tags: tagsOf(s.Tags),
      }));
    },
    async createSubnet({ vpcId, cidrBlock, availabilityZone, tags }) {
      const out = await send<{ Subnet?: { SubnetId?: string } }>(
        new CreateSubnetCommand({
          VpcId: vpcId,
          CidrBlock: cidrBlock,
          AvailabilityZone: availabilityZone,
          TagSpecifications: sdkTagSpecs('subnet', tags),
        }),
      );
      return { subnetId: required(out.Subnet?.SubnetId, 'SubnetId') };
    },
    async modifySubnetAttribute({ subnetId, mapPublicIpOnLaunch }) {
      await send(
        new ModifySubnetAttributeCommand({
          SubnetId: subnetId,
          MapPublicIpOnLaunch: { Value: mapPublicIpOnLaunch },
        }),
      );
    },
    async describeSecurityGroups(filters) {
      const out = await send<{
        SecurityGroups?: {
          GroupId?: string;
          GroupName?: string;
          VpcId?: string;
          IpPermissions?: unknown[];
          Tags?: Tag[];
        }[];
      }>(new DescribeSecurityGroupsCommand({ Filters: sdkFilters(filters) }));
      return (out.SecurityGroups ?? []).map((g) => ({
        groupId: required(g.GroupId, 'GroupId'),
        groupName: g.GroupName ?? '',
        vpcId: g.VpcId ?? '',
        ingressRuleCount: (g.IpPermissions ?? []).length,
        tags: tagsOf(g.Tags),
      }));
    },
    async createSecurityGroup({ groupName, description, vpcId, tags }) {
      // A new group carries AWS's default allow-all EGRESS rule and no ingress
      // rule; the shard's group keeps exactly that, so nothing is authorized or
      // revoked after the create.
      const out = await send<{ GroupId?: string }>(
        new CreateSecurityGroupCommand({
          GroupName: groupName,
          Description: description,
          VpcId: vpcId,
          TagSpecifications: sdkTagSpecs('security-group', tags),
        }),
      );
      return { groupId: required(out.GroupId, 'GroupId') };
    },
  };
}
