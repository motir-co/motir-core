import {
  AWS_CONTAINER_DEPLOY_ACTIONS,
  AWS_FUNCTION_DEPLOY_ACTIONS,
  AWS_NETWORK_DEPLOY_ACTIONS,
  AWS_REGISTRY_DEPLOY_ACTIONS,
  AWS_TENANT_DEPLOY_ROLE,
  type AwsManagedPolicy,
  type AwsPolicyDocument,
  type AwsQuotaTarget,
} from '@motir/orchestrator';
import { orgSegment } from '@/lib/ciFleet/hostAccounts';
import {
  memberAccountEmail,
  memberEmailTemplateProblems,
} from '@/lib/fleetShards/awsMemberAccountPlan';

// AN ENTERPRISE TENANT'S AWS HOSTING ACCOUNT (Story MOTIR-9792 · MOTIR-9939). One
// account per organisation, in Motir's AWS Organization under the `Tenants` OU,
// where every AWS-target application of every project of that organisation runs.
// It is NOT a fleet account: it has its own record (`hosting_tenant_account`), no
// `fleet_shard` row, and nothing that places fleet jobs reads it.
//
// The name is derived from the organisation id ONLY — `tenant-<org>`, with the
// same `orgSegment` the Host account names use — so a pass interrupted after
// `CreateAccount` recomputes the same name, and with it the member email, and
// FINDS the account instead of creating a second. The email is derived on demand
// from the add-shard's template and never stored. Pure: no `db`, no
// `process.env` — the template is the caller's read.

/** Where a tenant account stands. A bring-up state is written only after the
 *  step it names has succeeded (the reconcile, `hostingTenantAccountService`).
 *  The four handover states (Story MOTIR-9800 · MOTIR-12126) are the takeover
 *  handover's: `handing_over` (its steps are running), `awaiting_standalone`
 *  (waiting on AWS's own standalone steps, which the new owner completes),
 *  `removing` (Motir's access is being removed and the account leaving the
 *  Organization) and `handed_over` (it has left). */
export type HostingTenantAccountState =
  | 'requested'
  | 'creating'
  | 'bootstrapping'
  | 'ready'
  | 'refused'
  | 'handing_over'
  | 'awaiting_standalone'
  | 'removing'
  | 'handed_over';

export const HOSTING_TENANT_ACCOUNT_STATES: readonly HostingTenantAccountState[] = [
  'requested',
  'creating',
  'bootstrapping',
  'ready',
  'refused',
  'handing_over',
  'awaiting_standalone',
  'removing',
  'handed_over',
];

/** The states the reconcile walks towards `ready` — the account's bring-up. */
export const TENANT_ACCOUNT_BRING_UP_STATES = [
  'requested',
  'creating',
  'bootstrapping',
  'refused',
] as const satisfies readonly HostingTenantAccountState[];

/** The takeover handover's states: the reconcile leaves an account in one alone. */
export const TENANT_ACCOUNT_HANDOVER_STATES = [
  'handing_over',
  'awaiting_standalone',
  'removing',
  'handed_over',
] as const satisfies readonly HostingTenantAccountState[];
export type TenantAccountHandoverState = (typeof TENANT_ACCOUNT_HANDOVER_STATES)[number];

export function isTenantAccountHandoverState(value: string): value is TenantAccountHandoverState {
  return (TENANT_ACCOUNT_HANDOVER_STATES as readonly string[]).includes(value);
}

/**
 * The takeover handover's steps, in the order they run (Story MOTIR-9800):
 * destroy the previews, create the customer's GitHub-OIDC deploy role, open each
 * production app's upstream to answer without Motir, move the account's primary
 * email, wait on AWS's own standalone steps, remove Motir's access, leave the
 * Organization, then transfer the repositories.
 */
export const TENANT_HANDOVER_STEPS = [
  'destroy_previews',
  'create_deploy_role',
  'open_upstream',
  'move_email',
  'await_standalone',
  'remove_access',
  'leave_organization',
  'transfer_repositories',
] as const;
export type TenantHandoverStep = (typeof TENANT_HANDOVER_STEPS)[number];

/** Where one handover step stands. `waiting_on_you` is a step waiting on the new
 *  owner (the email code, AWS's standalone steps). */
export const TENANT_HANDOVER_STEP_STATUSES = [
  'pending',
  'running',
  'waiting_on_you',
  'done',
  'failed',
] as const;
export type TenantHandoverStepStatus = (typeof TENANT_HANDOVER_STEP_STATUSES)[number];

export function isTenantHandoverStep(value: string): value is TenantHandoverStep {
  return (TENANT_HANDOVER_STEPS as readonly string[]).includes(value);
}

/** The tenant accounts' region, beside the fleet pools (MOTIR-9701). The one
 *  place to change it. */
export const TENANT_ACCOUNT_REGION = 'us-east-1';

/** How long a tenant account must hold no release and no database before the
 *  hourly sweep removes its shared network (MOTIR-13738): 7 days. A removal and a
 *  rebuild cost a waiting deploy many minutes, so an account that is between two
 *  apps, or two previews, keeps it. The one place to change it. */
export const TENANT_NETWORK_IDLE_MS = 7 * 24 * 60 * 60_000;

/**
 * Whether something that started at `startedAt` found the account's network gone:
 * none was ever built (MOTIR-13775) or the idle sweep removed it, and it does not
 * stand yet, or did only after that (MOTIR-13742). Always false for an account
 * whose network was never seen missing. GitHub's times are whole seconds, so the return is compared as one: a
 * start in the very second the network came back did not miss it.
 */
export function networkWasMissing(
  account: { networkMissingSince: Date | null; networkReadyAt: Date | null } | null,
  startedAt: Date | null,
): boolean {
  if (!account?.networkMissingSince) return false;
  if (!account.networkReadyAt) return true;
  if (!startedAt) return false;
  return startedAt.getTime() < Math.floor(account.networkReadyAt.getTime() / 1000) * 1000;
}

/** The organisational unit, directly under the Organization root, every tenant
 *  account sits in — apart from the pool and Host accounts, ready for handover. */
export const TENANT_OU_NAME = 'Tenants';

/** AWS's limit on an account name. */
export const AWS_ACCOUNT_NAME_MAX = 50;

export interface HostingTenantAccountPlan {
  /** `tenant-<org>` — what the account is created as, and found by on replay. */
  name: string;
  /** The member account's root email, from the add-shard's template; null when
   *  no usable template was passed. Never persisted. */
  memberEmail: string | null;
  region: string;
  ouName: string;
}

/** `tenant-<org>` — the tenant account's name. */
export function tenantAccountName(organizationId: string): string {
  return `tenant-${orgSegment(organizationId)}`;
}

/** What one organisation's tenant account is created as. `memberEmailTemplate` is
 *  the add-shard's `FLEET_AWS_MEMBER_EMAIL_TEMPLATE`, read by the caller. */
export function hostingTenantAccountPlan(
  organizationId: string,
  memberEmailTemplate?: string,
): HostingTenantAccountPlan {
  const name = tenantAccountName(organizationId);
  const usable =
    memberEmailTemplate !== undefined &&
    memberEmailTemplateProblems(memberEmailTemplate).length === 0;
  return {
    name,
    memberEmail: usable ? memberAccountEmail(memberEmailTemplate, name) : null,
    region: TENANT_ACCOUNT_REGION,
    ouName: TENANT_OU_NAME,
  };
}

/** The role a tenant's deploys run as in its account (MOTIR-9941), trusted only by
 *  Motir's management role. */
export const TENANT_DEPLOY_ROLE_NAME = AWS_TENANT_DEPLOY_ROLE;

/** The cost-allocation tag on a tenant account: `motir:organization=<id>`. */
export const TENANT_ORGANIZATION_TAG_KEY = 'motir:organization';

/** A quota raise the bootstrap files in a new tenant account. */
export interface TenantQuotaTarget extends AwsQuotaTarget {
  /** What the quota is, for outcomes and logs. */
  name: string;
}

/** The pre-launch quota targets of a tenant account (Story MOTIR-9792); the AWS
 *  adapter story may change them here. */
export const TENANT_QUOTA_TARGETS: readonly TenantQuotaTarget[] = [
  {
    name: 'fargate-on-demand-vcpu',
    serviceCode: 'fargate',
    quotaCode: 'L-3032A538',
    desiredValue: 64,
  },
  {
    name: 'lambda-concurrent-executions',
    serviceCode: 'lambda',
    quotaCode: 'L-B99A9384',
    desiredValue: 1000,
  },
];

// ── THE DEPLOY ROLE'S POLICY (MOTIR-10005) ──────────────────────────────────
//
// What the six tenant stacks and the registry, function and container modules
// need, and no wider, in the tenant region only (one deny refuses every action
// elsewhere but IAM's and CloudFront's, the two global services). Built from one small statement per service and KIND of
// action, so a test can ask what is granted under which condition:
//
//   create        a taggable resource is created only carrying
//                 `motir:organization` (`aws:RequestTag`) — CloudFormation
//                 propagates the stack's tags onto every resource it creates;
//   change        a change or delete reaches only a resource carrying it
//                 (`aws:ResourceTag`);
//   child         an action on a child of a tagged parent (a function's version,
//                 alias or URL; a listener's rule; a route table's route) takes
//                 the parent's resource tag, or no tag where AWS evaluates none;
//   read          describe, list and get calls; `*` only where AWS supports no
//                 resource-level permission.
//
// No IAM user, access key, Organizations or billing action; no S3 or ACM; no ECR
// push or `ecr:GetAuthorizationToken` (the push roles hold those). Role
// management reaches only `motir-*` roles and the two `mh-*-push` roles, PassRole
// only `motir-*` roles to Lambda and ECS tasks, and the deploy role can never
// touch itself.
//
// FOUR MANAGED POLICIES, ONE PER SERVICE FAMILY (MOTIR-11878). The grants were
// one inline policy, and AWS caps a role's inline policies at 10,240 characters
// in total; MOTIR-11846 left 122 of them. A customer-managed policy holds 6,144
// characters each and a role takes ten, so the statements are split by family —
// compute, network, data, identity — and each family is measured on its own
// (`tests/ciFleet/hostingTenantDeployPolicy.test.ts`). The two denies sit in the
// identity policy; a deny in any attached policy binds the whole role.

/** The tag every tenant resource carries. */
const ORG_TAG = TENANT_ORGANIZATION_TAG_KEY;
const REGION = TENANT_ACCOUNT_REGION;

type Statement = Record<string, unknown>;
type Condition = Record<string, Record<string, unknown>>;

const REQUEST_TAG: Condition = { Null: { [`aws:RequestTag/${ORG_TAG}`]: 'false' } };
const RESOURCE_TAG: Condition = { Null: { [`aws:ResourceTag/${ORG_TAG}`]: 'false' } };

function allow(
  sid: string,
  action: readonly string[],
  resource: string | readonly string[],
  condition?: Condition,
): Statement {
  return {
    Sid: sid,
    Effect: 'Allow',
    Action: [...action],
    Resource: typeof resource === 'string' ? resource : [...resource],
    ...(condition ? { Condition: condition } : {}),
  };
}

const arn = (service: string, resource: string) => `arn:aws:${service}:${REGION}:*:${resource}`;

/** Every release's app name begins `mh-`; every stack, role and log group the
 *  templates make begins `motir-` (or `/motir/`). An ARN wildcard matches `:`
 *  too, so a function's pattern covers its versions and aliases, and a log
 *  group's covers its streams. */
const FUNCTIONS = arn('lambda', 'function:mh-*');
const STACKS = arn('cloudformation', 'stack/motir-*/*');
const LOG_GROUPS = [arn('logs', 'log-group:/aws/lambda/mh-*'), arn('logs', 'log-group:/motir/*')];
const ROLES = ['arn:aws:iam::*:role/motir-*', 'arn:aws:iam::*:role/mh-*-push'];
const GITHUB_OIDC = 'arn:aws:iam::*:oidc-provider/token.actions.githubusercontent.com';

/** Every action but IAM's and CloudFront's (global services AWS serves from
 *  us-east-1) is refused outside the tenant region, so no allow below needs to
 *  repeat it. */
function regionStatements(): Statement[] {
  return [
    {
      Sid: 'OnlyTheTenantRegion',
      Effect: 'Deny',
      NotAction: ['iam:*', 'cloudfront:*'],
      Resource: '*',
      Condition: { StringNotEquals: { 'aws:RequestedRegion': REGION } },
    },
  ];
}

function cloudFormationStatements(): Statement[] {
  return [
    allow(
      'CloudFormationMotirStacks',
      [
        'cloudformation:CreateStack',
        'cloudformation:UpdateStack',
        'cloudformation:DeleteStack',
        'cloudformation:DescribeStacks',
        'cloudformation:DescribeStackEvents',
        'cloudformation:DescribeStackResources',
        'cloudformation:ListStackResources',
        'cloudformation:GetTemplate',
        'cloudformation:TagResource',
      ],
      STACKS,
    ),
    // The handover's preview teardown lists the account's stacks (MOTIR-12130);
    // ListStacks supports no resource-level permission.
    allow('CloudFormationListStacks', ['cloudformation:ListStacks'], '*'),
  ];
}

function lambdaStatements(): Statement[] {
  return [
    allow('LambdaCreate', ['lambda:CreateFunction', 'lambda:TagResource'], FUNCTIONS, REQUEST_TAG),
    allow(
      'LambdaChange',
      [
        'lambda:UpdateFunctionCode',
        'lambda:UpdateFunctionConfiguration',
        'lambda:DeleteFunction',
        'lambda:TagResource',
        'lambda:UntagResource',
        'lambda:DeleteAlias',
        'lambda:UpdateFunctionUrlConfig',
        'lambda:DeleteFunctionUrlConfig',
        'lambda:DeleteProvisionedConcurrencyConfig',
        'lambda:RemovePermission',
      ],
      FUNCTIONS,
      RESOURCE_TAG,
    ),
    allow(
      'LambdaChild',
      [
        'lambda:PublishVersion',
        'lambda:CreateAlias',
        'lambda:UpdateAlias',
        'lambda:CreateFunctionUrlConfig',
        'lambda:AddPermission',
        'lambda:PutProvisionedConcurrencyConfig',
      ],
      FUNCTIONS,
      RESOURCE_TAG,
    ),
    allow('LambdaRead', ['lambda:Get*', 'lambda:List*'], FUNCTIONS),
  ];
}

function ecsStatements(): Statement[] {
  return [
    allow(
      'EcsCreate',
      ['ecs:CreateCluster', 'ecs:CreateService', 'ecs:RegisterTaskDefinition', 'ecs:TagResource'],
      '*',
      REQUEST_TAG,
    ),
    allow(
      'EcsChange',
      [
        'ecs:UpdateService',
        'ecs:DeleteService',
        'ecs:DeleteCluster',
        'ecs:TagResource',
        'ecs:UntagResource',
      ],
      '*',
      RESOURCE_TAG,
    ),
    // A task definition revision supports no resource-level permission and no
    // condition key (MOTIR-12529), so a tag condition would refuse it always:
    // the adapter deregisters a release's revisions, and CloudFormation does
    // when it replaces or deletes a task definition.
    allow('EcsDeregister', ['ecs:DeregisterTaskDefinition'], '*'),
    allow('EcsRead', ['ecs:Describe*', 'ecs:List*'], '*'),
  ];
}

function loadBalancingStatements(): Statement[] {
  const elb = (resource: string) => arn('elasticloadbalancing', resource);
  const listeners = elb('listener/app/motir-*/*');
  const own = [elb('loadbalancer/app/motir-*/*'), listeners, elb('targetgroup/*/*')];
  return [
    allow(
      'LoadBalancingCreate',
      [
        'elasticloadbalancing:CreateLoadBalancer',
        'elasticloadbalancing:CreateListener',
        'elasticloadbalancing:CreateTargetGroup',
        'elasticloadbalancing:AddTags',
      ],
      own,
      REQUEST_TAG,
    ),
    allow(
      'LoadBalancingChange',
      [
        'elasticloadbalancing:DeleteLoadBalancer',
        'elasticloadbalancing:ModifyLoadBalancerAttributes',
        'elasticloadbalancing:SetSecurityGroups',
        'elasticloadbalancing:SetSubnets',
        'elasticloadbalancing:DeleteListener',
        'elasticloadbalancing:ModifyListener',
        'elasticloadbalancing:DeleteTargetGroup',
        'elasticloadbalancing:ModifyTargetGroup',
        'elasticloadbalancing:ModifyTargetGroupAttributes',
        'elasticloadbalancing:AddTags',
        'elasticloadbalancing:RemoveTags',
      ],
      own,
      RESOURCE_TAG,
    ),
    // A listener rule is a child of the shared listener, yet it carries tags of its
    // own: CloudFormation propagates the stack tags to it (MOTIR-12798), so it is
    // tagged on create under the request tag and re-tagged under its own tag.
    allow(
      'LoadBalancingRuleTagCreate',
      ['elasticloadbalancing:AddTags'],
      elb('listener-rule/app/motir-*/*'),
      REQUEST_TAG,
    ),
    allow(
      'LoadBalancingRuleTagChange',
      ['elasticloadbalancing:AddTags', 'elasticloadbalancing:RemoveTags'],
      elb('listener-rule/app/motir-*/*'),
      RESOURCE_TAG,
    ),
    allow(
      'LoadBalancingChild',
      [
        'elasticloadbalancing:CreateRule',
        'elasticloadbalancing:ModifyRule',
        'elasticloadbalancing:DeleteRule',
        'elasticloadbalancing:SetRulePriorities',
      ],
      [listeners, elb('listener-rule/app/motir-*/*')],
    ),
    allow('LoadBalancingRead', ['elasticloadbalancing:Describe*'], '*'),
  ];
}

function ec2Statements(): Statement[] {
  return [
    allow(
      'NetworkCreate',
      [
        'ec2:CreateVpc',
        'ec2:CreateSubnet',
        'ec2:CreateInternetGateway',
        'ec2:CreateNatGateway',
        'ec2:AllocateAddress',
        'ec2:CreateRouteTable',
        'ec2:CreateSecurityGroup',
        'ec2:CreateTags',
      ],
      '*',
      REQUEST_TAG,
    ),
    allow(
      'NetworkChange',
      [
        'ec2:DeleteVpc',
        'ec2:ModifyVpcAttribute',
        'ec2:DeleteSubnet',
        'ec2:ModifySubnetAttribute',
        'ec2:AttachInternetGateway',
        'ec2:DetachInternetGateway',
        'ec2:DeleteInternetGateway',
        'ec2:DeleteNatGateway',
        'ec2:ReleaseAddress',
        'ec2:DeleteRouteTable',
        'ec2:DeleteSecurityGroup',
        'ec2:AuthorizeSecurityGroupIngress',
        'ec2:AuthorizeSecurityGroupEgress',
        'ec2:RevokeSecurityGroupIngress',
        'ec2:RevokeSecurityGroupEgress',
        'ec2:CreateTags',
        'ec2:DeleteTags',
      ],
      '*',
      RESOURCE_TAG,
    ),
    // A subnet, route table, security group or NAT gateway is authorised against
    // its new resource AND its existing parents — the VPC, the NAT gateway's
    // subnet and Elastic IP — which take no request tag (MOTIR-12529). The new
    // resource is NetworkCreate's; the parents must carry the organisation tag.
    allow(
      'NetworkCreateInParent',
      [
        'ec2:CreateSubnet',
        'ec2:CreateRouteTable',
        'ec2:CreateSecurityGroup',
        'ec2:CreateNatGateway',
      ],
      [arn('ec2', 'vpc/*'), arn('ec2', 'subnet/*'), arn('ec2', 'elastic-ip/*')],
      RESOURCE_TAG,
    ),
    // Authorising an ingress or egress rule also creates the rule itself, a
    // security-group-rule that has no tags yet and that the stacks never tag:
    // it is a child of the tagged security group, which NetworkChange's
    // resource tag still guards (MOTIR-12529).
    allow(
      'NetworkSecurityGroupRule',
      ['ec2:AuthorizeSecurityGroupIngress', 'ec2:AuthorizeSecurityGroupEgress'],
      arn('ec2', 'security-group-rule/*'),
    ),
    // Routes and subnet associations are children of a tagged route table.
    allow(
      'NetworkChild',
      [
        'ec2:CreateRoute',
        'ec2:ReplaceRoute',
        'ec2:DeleteRoute',
        'ec2:AssociateRouteTable',
        'ec2:DisassociateRouteTable',
      ],
      '*',
      RESOURCE_TAG,
    ),
    // Lambda checks a VPC-attached function's security groups with its
    // creator's rights (ec2:GetSecurityGroupsForVpc, beside the Describe calls).
    allow('NetworkRead', ['ec2:Describe*', 'ec2:GetSecurityGroupsForVpc'], '*'),
  ];
}

/** The network's front door (MOTIR-11846): one CloudFront distribution and its
 *  VPC origin per account. CloudFront ARNs carry no region. */
function cloudFrontStatements(): Statement[] {
  return [
    // A create names no resource yet; a distribution created with tags is also
    // a TagResource on the new resource.
    allow(
      'FrontDoorCreate',
      ['cloudfront:CreateDistribution', 'cloudfront:CreateVpcOrigin', 'cloudfront:TagResource'],
      '*',
      REQUEST_TAG,
    ),
    // TagResource on a resource that exists is the create statement's, which
    // asks for the tag in the request.
    allow(
      'FrontDoorChange',
      ['cloudfront:Update*', 'cloudfront:Delete*', 'cloudfront:UntagResource'],
      '*',
      RESOURCE_TAG,
    ),
    // A distribution's create and update read its VPC origin and the managed
    // cache and origin-request policies its behaviour names.
    allow('FrontDoorRead', ['cloudfront:Get*', 'cloudfront:List*'], '*'),
  ];
}

function rdsStatements(): Statement[] {
  return [
    allow(
      'DatabaseCreate',
      [
        'rds:CreateDBCluster',
        'rds:CreateDBInstance',
        'rds:CreateDBSubnetGroup',
        'rds:AddTagsToResource',
      ],
      '*',
      REQUEST_TAG,
    ),
    allow(
      'DatabaseChange',
      [
        'rds:ModifyDBCluster',
        'rds:DeleteDBCluster',
        'rds:CreateDBClusterSnapshot',
        'rds:EnableHttpEndpoint',
        'rds:DisableHttpEndpoint',
        'rds:ModifyDBInstance',
        'rds:DeleteDBInstance',
        'rds:ModifyDBSubnetGroup',
        'rds:DeleteDBSubnetGroup',
        'rds:AddTagsToResource',
        'rds:RemoveTagsFromResource',
      ],
      '*',
      RESOURCE_TAG,
    ),
    // The final snapshot the database stack's `DeletionPolicy: Snapshot` takes
    // when it is deleted or replaced (MOTIR-12529). The new snapshot carries no
    // tag yet, so it is granted by name; the cluster it is taken of still needs
    // the organisation tag (DatabaseChange).
    allow(
      'DatabaseFinalSnapshot',
      ['rds:CreateDBClusterSnapshot', 'rds:DeleteDBCluster'],
      arn('rds', 'cluster-snapshot:*'),
    ),
    // The Data API: SQL on a tagged cluster, authorised by its tagged secret.
    allow(
      'DatabaseDataApi',
      ['rds-data:ExecuteStatement', 'rds-data:BatchExecuteStatement'],
      arn('rds', 'cluster:*'),
      RESOURCE_TAG,
    ),
    allow('DatabaseRead', ['rds:Describe*', 'rds:ListTagsForResource'], '*'),
  ];
}

function ecrStatements(): Statement[] {
  const repositories = arn('ecr', 'repository/mh/*');
  return [
    allow('RegistryCreate', ['ecr:CreateRepository', 'ecr:TagResource'], repositories, REQUEST_TAG),
    allow(
      'RegistryChange',
      [
        'ecr:DeleteRepository',
        'ecr:PutImageScanningConfiguration',
        'ecr:SetRepositoryPolicy',
        'ecr:TagResource',
        'ecr:UntagResource',
      ],
      repositories,
      RESOURCE_TAG,
    ),
    // Lambda reads the image a function runs with its creator's rights.
    allow(
      'RegistryRead',
      [
        'ecr:DescribeRepositories',
        'ecr:ListTagsForResource',
        'ecr:GetRepositoryPolicy',
        // CloudFormation's repository read, after every create (MOTIR-12529).
        'ecr:GetLifecyclePolicy',
        'ecr:BatchGetImage',
        'ecr:GetDownloadUrlForLayer',
        // The deploy resolves a release's tag to the digest it runs (MOTIR-12784).
        'ecr:DescribeImages',
      ],
      repositories,
    ),
  ];
}

function secretsStatements(): Statement[] {
  const secrets = arn('secretsmanager', 'secret:motir/*');
  return [
    allow(
      'SecretsCreate',
      ['secretsmanager:CreateSecret', 'secretsmanager:TagResource'],
      secrets,
      REQUEST_TAG,
    ),
    allow(
      'SecretsChange',
      [
        'secretsmanager:GetSecretValue',
        'secretsmanager:PutSecretValue',
        'secretsmanager:DescribeSecret',
        'secretsmanager:UpdateSecret',
        'secretsmanager:DeleteSecret',
        'secretsmanager:TagResource',
        'secretsmanager:UntagResource',
      ],
      secrets,
      RESOURCE_TAG,
    ),
    // A generated secret's value; supports no resource.
    allow('SecretsRandom', ['secretsmanager:GetRandomPassword'], '*'),
  ];
}

function logsAndMetricsStatements(): Statement[] {
  return [
    allow(
      'LogsCreate',
      ['logs:CreateLogGroup', 'logs:TagResource', 'logs:TagLogGroup'],
      LOG_GROUPS,
      REQUEST_TAG,
    ),
    allow(
      'LogsChange',
      [
        'logs:DeleteLogGroup',
        'logs:PutRetentionPolicy',
        'logs:DeleteRetentionPolicy',
        'logs:TagResource',
        'logs:UntagResource',
        'logs:TagLogGroup',
        'logs:UntagLogGroup',
      ],
      LOG_GROUPS,
      RESOURCE_TAG,
    ),
    allow(
      'LogsRead',
      [
        'logs:DescribeLogGroups',
        'logs:ListTagsForResource',
        'logs:ListTagsLogGroup',
        // CloudFormation's log group read, after every create (MOTIR-12529).
        'logs:DescribeResourcePolicies',
        'logs:DescribeIndexPolicies',
        'logs:GetDataProtectionPolicy',
      ],
      '*',
    ),
    // A release's own output, read by the logs view and the health read
    // (MOTIR-12104) — the hosting log groups only, never *.
    allow('LogsEventsRead', ['logs:FilterLogEvents'], LOG_GROUPS),
    // A function's billed duration; metrics support no resource.
    allow('MetricsRead', ['cloudwatch:GetMetricData', 'cloudwatch:GetMetricStatistics'], '*'),
    // The container shape's usage accrual, one parameter per release.
    allow(
      'UsageParameters',
      ['ssm:GetParameter', 'ssm:PutParameter', 'ssm:DeleteParameter', 'ssm:AddTagsToResource'],
      arn('ssm', 'parameter/motir/hosting/*'),
    ),
  ];
}

function iamStatements(): Statement[] {
  return [
    allow(
      'ReleaseRoles',
      [
        'iam:CreateRole',
        'iam:DeleteRole',
        'iam:GetRole',
        'iam:UpdateAssumeRolePolicy',
        'iam:PutRolePolicy',
        'iam:GetRolePolicy',
        'iam:DeleteRolePolicy',
        'iam:TagRole',
        'iam:UntagRole',
        'iam:ListRolePolicies',
        'iam:ListAttachedRolePolicies',
      ],
      ROLES,
    ),
    allow('PassReleaseRoles', ['iam:PassRole'], 'arn:aws:iam::*:role/motir-*', {
      StringEquals: { 'iam:PassedToService': ['lambda.amazonaws.com', 'ecs-tasks.amazonaws.com'] },
    }),
    allow(
      'GithubOidcProvider',
      [
        'iam:CreateOpenIDConnectProvider',
        'iam:GetOpenIDConnectProvider',
        'iam:TagOpenIDConnectProvider',
        // A rollback or delete of the network stack removes it (MOTIR-12529).
        'iam:UntagOpenIDConnectProvider',
        'iam:DeleteOpenIDConnectProvider',
      ],
      GITHUB_OIDC,
    ),
    allow(
      'ServiceLinkedRoles',
      ['iam:CreateServiceLinkedRole'],
      'arn:aws:iam::*:role/aws-service-role/*',
      {
        StringEquals: {
          'iam:AWSServiceName': [
            'ecs.amazonaws.com',
            'elasticloadbalancing.amazonaws.com',
            'rds.amazonaws.com',
            // The front door's VPC origin (AWSServiceRoleForCloudFrontVPCOrigin).
            'vpcorigin.cloudfront.amazonaws.com',
          ],
        },
      },
    ),
    {
      Sid: 'NeverTheDeployRoleItself',
      Effect: 'Deny',
      Action: 'iam:*',
      Resource: `arn:aws:iam::*:role/${TENANT_DEPLOY_ROLE_NAME}`,
    },
  ];
}

/** The actions the tenant modules call outside CloudFormation, as each module
 *  exports them (network, registry, function shape, container shape). */
export const TENANT_MODULE_ACTIONS: readonly string[] = [
  ...new Set([
    ...AWS_NETWORK_DEPLOY_ACTIONS,
    ...AWS_REGISTRY_DEPLOY_ACTIONS,
    ...AWS_FUNCTION_DEPLOY_ACTIONS,
    ...AWS_CONTAINER_DEPLOY_ACTIONS,
  ]),
];

/** A family of the deploy role's grants: its policy's name suffix, what it
 *  covers, and its statements. */
interface TenantDeployFamily {
  family: 'compute' | 'network' | 'data' | 'identity';
  covers: string;
  statements: () => Statement[];
}

const TENANT_DEPLOY_FAMILIES: readonly TenantDeployFamily[] = [
  {
    family: 'compute',
    covers: 'CloudFormation stacks, Lambda functions, ECS and the image registry',
    statements: () => [
      ...cloudFormationStatements(),
      ...lambdaStatements(),
      ...ecsStatements(),
      ...ecrStatements(),
    ],
  },
  {
    family: 'network',
    covers: 'the VPC, its load balancer and the CloudFront front door',
    statements: () => [...ec2Statements(), ...loadBalancingStatements(), ...cloudFrontStatements()],
  },
  {
    family: 'data',
    covers: 'the database, secrets, logs, metrics and usage parameters',
    statements: () => [...rdsStatements(), ...secretsStatements(), ...logsAndMetricsStatements()],
  },
  {
    family: 'identity',
    covers: 'release roles, the GitHub OIDC provider and the role-wide denies',
    statements: () => [...regionStatements(), ...iamStatements()],
  },
];

/** The deploy role's managed policies (see above), `motir-tenant-deploy-<family>`
 *  each — the set `ensureTenantDeployRole` converges the role on. */
export function tenantDeployPolicies(): AwsManagedPolicy[] {
  return TENANT_DEPLOY_FAMILIES.map(({ family, covers, statements }) => ({
    name: `${TENANT_DEPLOY_ROLE_NAME}-${family}`,
    description: `Motir tenant deploys: ${covers}.`,
    document: { Version: '2012-10-17', Statement: statements() },
  }));
}

/** Every statement of the deploy role, across its managed policies, as one
 *  document: what the role may do in total, for reading the grants as data.
 *  Never installed as one policy. */
export function tenantDeployPolicyDocument(): AwsPolicyDocument {
  return {
    Version: '2012-10-17',
    Statement: tenantDeployPolicies().flatMap((policy) => policy.document.Statement),
  };
}

/** Is `value` one of the tenant account states? */
export function isHostingTenantAccountState(value: string): value is HostingTenantAccountState {
  return (HOSTING_TENANT_ACCOUNT_STATES as readonly string[]).includes(value);
}
