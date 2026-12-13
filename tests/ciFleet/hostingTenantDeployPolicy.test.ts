// MOTIR-10005 — the tenant deploy role's policy, read as data: its four managed
// policies (MOTIR-11878) read together as what the role may do, and each
// measured on its own against IAM's managed-policy size limit. A permission
// that is too narrow fails only on a live stack, and one that is too wide breaks
// the tenant boundary silently, so both directions are asserted here: what the
// six templates and the four modules need is granted, under the right tag
// condition for its kind of action, and nothing a tenant deploy must never reach
// is. No AWS call.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AWS_CONTAINER_DEPLOY_ACTIONS,
  AWS_FUNCTION_DEPLOY_ACTIONS,
  AWS_MANAGED_POLICY_MAX_CHARS,
  AWS_NETWORK_DEPLOY_ACTIONS,
  AWS_REGISTRY_DEPLOY_ACTIONS,
  AWS_ROLE_MANAGED_POLICIES_MAX,
  AWS_TENANT_STACKS_DIR,
  managedPolicySetProblems,
} from '@motir/orchestrator';
import {
  TENANT_ACCOUNT_REGION,
  TENANT_DEPLOY_ROLE_NAME,
  TENANT_MODULE_ACTIONS,
  tenantDeployPolicies,
  tenantDeployPolicyDocument,
} from '@/lib/ciFleet/hostingTenantAccounts';

interface Statement {
  Sid?: string;
  Effect: 'Allow' | 'Deny';
  Action?: string | string[];
  NotAction?: string | string[];
  Resource: string | string[];
  Condition?: Record<string, Record<string, unknown>>;
}

const POLICIES = tenantDeployPolicies();
const DOCUMENT = tenantDeployPolicyDocument();
const STATEMENTS = DOCUMENT.Statement as unknown as Statement[];
const ALLOWS = STATEMENTS.filter((s) => s.Effect === 'Allow');

const list = (value: string | string[] | undefined) => (value === undefined ? [] : [value].flat());

/** IAM's wildcard match, case-insensitive for actions: `*` is any run of
 *  characters (`:` included), `?` one. */
function iamMatches(pattern: string, value: string, caseless = false): boolean {
  const source = pattern
    .split('')
    .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${source}$`, caseless ? 'i' : '').test(value);
}

/** The allow statements granting `action`. */
function grantsOf(action: string): Statement[] {
  return ALLOWS.filter((s) => list(s.Action).some((p) => iamMatches(p, action, true)));
}

/** Does any allow grant `action` on `resource`? */
function grantedOn(action: string, resource: string): boolean {
  return grantsOf(action).some((s) => list(s.Resource).some((r) => iamMatches(r, resource)));
}

const REQUEST_TAG = 'aws:RequestTag/motir:organization';
const RESOURCE_TAG = 'aws:ResourceTag/motir:organization';
const tagKeys = (s: Statement) => Object.keys(s.Condition?.['Null'] ?? {});

/** Each template resource type and an action CloudFormation calls to create it
 *  under the deploy role. A new resource type fails until it is mapped here. */
const RESOURCE_TYPE_ACTIONS: Record<string, string> = {
  'AWS::CloudFront::Distribution': 'cloudfront:CreateDistribution',
  'AWS::CloudFront::VpcOrigin': 'cloudfront:CreateVpcOrigin',
  'AWS::EC2::EIP': 'ec2:AllocateAddress',
  'AWS::EC2::InternetGateway': 'ec2:CreateInternetGateway',
  'AWS::EC2::NatGateway': 'ec2:CreateNatGateway',
  'AWS::EC2::Route': 'ec2:CreateRoute',
  'AWS::EC2::RouteTable': 'ec2:CreateRouteTable',
  'AWS::EC2::SecurityGroup': 'ec2:CreateSecurityGroup',
  'AWS::EC2::SecurityGroupIngress': 'ec2:AuthorizeSecurityGroupIngress',
  'AWS::EC2::Subnet': 'ec2:CreateSubnet',
  'AWS::EC2::SubnetRouteTableAssociation': 'ec2:AssociateRouteTable',
  'AWS::EC2::VPC': 'ec2:CreateVpc',
  'AWS::EC2::VPCGatewayAttachment': 'ec2:AttachInternetGateway',
  'AWS::ECR::Repository': 'ecr:CreateRepository',
  'AWS::ECS::Cluster': 'ecs:CreateCluster',
  'AWS::ECS::Service': 'ecs:CreateService',
  'AWS::ECS::TaskDefinition': 'ecs:RegisterTaskDefinition',
  'AWS::ElasticLoadBalancingV2::Listener': 'elasticloadbalancing:CreateListener',
  'AWS::ElasticLoadBalancingV2::ListenerRule': 'elasticloadbalancing:CreateRule',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'elasticloadbalancing:CreateLoadBalancer',
  'AWS::ElasticLoadBalancingV2::TargetGroup': 'elasticloadbalancing:CreateTargetGroup',
  'AWS::IAM::OIDCProvider': 'iam:CreateOpenIDConnectProvider',
  'AWS::IAM::Role': 'iam:CreateRole',
  'AWS::Lambda::Alias': 'lambda:CreateAlias',
  'AWS::Lambda::Function': 'lambda:CreateFunction',
  'AWS::Lambda::Permission': 'lambda:AddPermission',
  'AWS::Lambda::Url': 'lambda:CreateFunctionUrlConfig',
  'AWS::Lambda::Version': 'lambda:PublishVersion',
  'AWS::Logs::LogGroup': 'logs:CreateLogGroup',
  'AWS::RDS::DBCluster': 'rds:CreateDBCluster',
  'AWS::RDS::DBInstance': 'rds:CreateDBInstance',
  'AWS::RDS::DBSubnetGroup': 'rds:CreateDBSubnetGroup',
  'AWS::SecretsManager::Secret': 'secretsmanager:CreateSecret',
  'AWS::SecretsManager::SecretTargetAttachment': 'secretsmanager:UpdateSecret',
};

function templateResourceTypes(): string[] {
  const files = readdirSync(AWS_TENANT_STACKS_DIR).filter((f) => f.endsWith('.yaml'));
  expect(files, `no templates in ${AWS_TENANT_STACKS_DIR}`).toHaveLength(6);
  const types = new Set<string>();
  for (const file of files) {
    const text = readFileSync(join(AWS_TENANT_STACKS_DIR, file), 'utf8');
    for (const match of text.matchAll(/^\s+Type: (AWS::[\w:]+)\s*$/gm)) types.add(match[1]!);
  }
  return [...types].sort();
}

describe('the tenant deploy policy — what it grants', () => {
  it("grants an action of every resource type's service in the six templates", () => {
    const types = templateResourceTypes();
    expect(types.length).toBeGreaterThan(20);
    for (const type of types) {
      const action = RESOURCE_TYPE_ACTIONS[type];
      expect(action, `${type} is not mapped to an action`).toBeDefined();
      expect(grantsOf(action!), `${type} needs ${action}`).not.toHaveLength(0);
    }
  });

  it('grants every action the network, registry, function and container modules export', () => {
    const exported = [
      ...AWS_NETWORK_DEPLOY_ACTIONS,
      ...AWS_REGISTRY_DEPLOY_ACTIONS,
      ...AWS_FUNCTION_DEPLOY_ACTIONS,
      ...AWS_CONTAINER_DEPLOY_ACTIONS,
    ];
    expect(new Set(TENANT_MODULE_ACTIONS)).toEqual(new Set(exported));
    for (const action of exported) {
      expect(grantsOf(action), `${action} is not granted`).not.toHaveLength(0);
    }
  });

  it('grants RDS, the Data API, CloudWatch metric reads and the other stack services', () => {
    for (const action of [
      'rds:CreateDBCluster',
      'rds-data:ExecuteStatement',
      'rds-data:BatchExecuteStatement',
      'cloudformation:CreateStack',
      'lambda:UpdateFunctionCode',
      'ecs:UpdateService',
      'elasticloadbalancing:CreateLoadBalancer',
      'ecr:CreateRepository',
      'secretsmanager:GetSecretValue',
      'logs:CreateLogGroup',
      'cloudwatch:GetMetricData',
      'cloudwatch:GetMetricStatistics',
    ]) {
      expect(grantsOf(action), action).not.toHaveLength(0);
    }
  });

  it('refuses every non-IAM action outside the tenant region', () => {
    const regional = STATEMENTS.filter((s) => s.Effect === 'Deny' && s.NotAction !== undefined);
    expect(regional).toEqual([
      {
        Sid: 'OnlyTheTenantRegion',
        Effect: 'Deny',
        NotAction: ['iam:*', 'cloudfront:*'],
        Resource: '*',
        Condition: { StringNotEquals: { 'aws:RequestedRegion': TENANT_ACCOUNT_REGION } },
      },
    ]);
  });
});

// MOTIR-11878: the grants are four customer-managed policies, never one inline
// policy, so each is measured against IAM's 6,144-character managed limit.
describe('the tenant deploy policy — its managed policies', () => {
  it('is four policies, motir-tenant-deploy-<family>, within the ten a role may hold', () => {
    expect(POLICIES.map((p) => p.name)).toEqual([
      `${TENANT_DEPLOY_ROLE_NAME}-compute`,
      `${TENANT_DEPLOY_ROLE_NAME}-network`,
      `${TENANT_DEPLOY_ROLE_NAME}-data`,
      `${TENANT_DEPLOY_ROLE_NAME}-identity`,
    ]);
    expect(POLICIES.length).toBeLessThanOrEqual(AWS_ROLE_MANAGED_POLICIES_MAX);
    expect(managedPolicySetProblems(POLICIES)).toEqual([]);
    for (const policy of POLICIES) {
      expect(policy.description, policy.name).toMatch(/^Motir tenant deploys: .+\.$/);
      expect(policy.document.Version).toBe('2012-10-17');
      expect(policy.document.Statement.length, policy.name).toBeGreaterThan(0);
    }
  });

  it.each(tenantDeployPolicies().map((p) => [p.name, p] as const))(
    '%s fits the 6,144-character limit AWS sets on a managed policy',
    (_name, policy) => {
      expect(AWS_MANAGED_POLICY_MAX_CHARS).toBe(6_144);
      expect(JSON.stringify(policy.document).length).toBeLessThanOrEqual(6_144);
    },
  );

  it('splits the statements by service family, each statement in exactly one policy', () => {
    const familyOf = (sid: string) =>
      POLICIES.filter((p) => p.document.Statement.some((s) => s['Sid'] === sid)).map((p) =>
        p.name.replace(`${TENANT_DEPLOY_ROLE_NAME}-`, ''),
      );
    const sids = STATEMENTS.map((s) => s.Sid!);
    expect(new Set(sids).size).toBe(sids.length);
    expect(DOCUMENT.Statement).toEqual(POLICIES.flatMap((p) => p.document.Statement));
    const expected: Array<[string, string]> = [
      ['CloudFormationMotirStacks', 'compute'],
      ['LambdaCreate', 'compute'],
      ['EcsChange', 'compute'],
      ['RegistryCreate', 'compute'],
      ['NetworkCreate', 'network'],
      ['LoadBalancingChange', 'network'],
      ['FrontDoorCreate', 'network'],
      ['DatabaseCreate', 'data'],
      ['SecretsChange', 'data'],
      ['LogsCreate', 'data'],
      ['UsageParameters', 'data'],
      ['OnlyTheTenantRegion', 'identity'],
      ['ReleaseRoles', 'identity'],
      ['NeverTheDeployRoleItself', 'identity'],
    ];
    for (const [sid, family] of expected) expect(familyOf(sid), sid).toEqual([family]);
  });

  it('names a policy over the limit, a set over ten and a repeated name as problems', () => {
    const big = {
      name: 'big',
      description: 'd',
      document: {
        Version: '2012-10-17' as const,
        Statement: [{ Effect: 'Allow', Action: 'x'.repeat(6_200), Resource: '*' }],
      },
    };
    const small = { ...big, name: 'small', document: { ...big.document, Statement: [] } };
    expect(managedPolicySetProblems([big])).toEqual([
      expect.stringMatching(/^big is \d+ characters, over 6144$/),
    ]);
    expect(managedPolicySetProblems([small, small])).toEqual(['small is named twice']);
    const eleven = Array.from({ length: 11 }, (_, i) => ({ ...small, name: `p${i}` }));
    expect(managedPolicySetProblems(eleven)).toEqual(['11 policies, over the 10 a role may hold']);
  });
});

describe('the tenant deploy policy — its tag conditions', () => {
  it('covers the secrets with tag conditions, never a change or read on * unconditioned', () => {
    const secret = `arn:aws:secretsmanager:${TENANT_ACCOUNT_REGION}:111122223333:secret:motir/repo/x-AbCd`;
    for (const action of [
      'secretsmanager:CreateSecret',
      'secretsmanager:GetSecretValue',
      'secretsmanager:PutSecretValue',
      'secretsmanager:DescribeSecret',
      'secretsmanager:TagResource',
      'secretsmanager:DeleteSecret',
    ]) {
      expect(grantedOn(action, secret), action).toBe(true);
    }
    for (const s of grantsOf('secretsmanager:CreateSecret')) {
      if (list(s.Action).includes('secretsmanager:CreateSecret')) {
        expect(tagKeys(s)).toEqual([REQUEST_TAG]);
      }
    }
    for (const action of ['secretsmanager:GetSecretValue', 'secretsmanager:DeleteSecret']) {
      for (const s of grantsOf(action)) expect(tagKeys(s), action).toEqual([RESOURCE_TAG]);
    }
  });

  it('allows the Data API only on clusters carrying the organisation tag', () => {
    for (const s of grantsOf('rds-data:ExecuteStatement')) {
      expect(tagKeys(s)).toEqual([RESOURCE_TAG]);
      expect(list(s.Resource).every((r) => r.includes(':cluster:'))).toBe(true);
    }
  });

  it('allows on * unconditioned only describe, list, get and read-only calls', () => {
    const unconditioned = ALLOWS.filter(
      (s) => list(s.Resource).includes('*') && s.Condition === undefined,
    );
    for (const s of unconditioned) {
      for (const action of list(s.Action)) {
        // The one write: a task definition revision supports no resource-level
        // permission and no condition key, so any condition would refuse it
        // always (MOTIR-12529).
        if (action === 'ecs:DeregisterTaskDefinition') continue;
        expect(action, s.Sid).toMatch(
          /^[\w-]+:(Describe|List|Get)[\w*]*$|^secretsmanager:GetRandomPassword$/,
        );
        expect(action).not.toBe('secretsmanager:GetSecretValue');
      }
    }
  });

  it('puts create actions under the request tag and change actions under the resource tag', () => {
    const expected: Array<[string, string, string]> = [
      ['LambdaCreate', 'lambda:CreateFunction', REQUEST_TAG],
      ['LambdaChange', 'lambda:UpdateFunctionConfiguration', RESOURCE_TAG],
      ['EcsCreate', 'ecs:CreateService', REQUEST_TAG],
      ['EcsChange', 'ecs:UpdateService', RESOURCE_TAG],
      ['DatabaseCreate', 'rds:CreateDBCluster', REQUEST_TAG],
      ['DatabaseChange', 'rds:DeleteDBCluster', RESOURCE_TAG],
      ['LoadBalancingCreate', 'elasticloadbalancing:CreateLoadBalancer', REQUEST_TAG],
      ['LoadBalancingChange', 'elasticloadbalancing:DeleteLoadBalancer', RESOURCE_TAG],
      ['FrontDoorCreate', 'cloudfront:CreateDistribution', REQUEST_TAG],
      ['FrontDoorCreate', 'cloudfront:CreateVpcOrigin', REQUEST_TAG],
      ['FrontDoorChange', 'cloudfront:UpdateDistribution', RESOURCE_TAG],
      ['FrontDoorChange', 'cloudfront:DeleteVpcOrigin', RESOURCE_TAG],
    ];
    for (const [sid, action, tag] of expected) {
      const statement = ALLOWS.find((s) => s.Sid === sid);
      expect(statement, sid).toBeDefined();
      expect(
        list(statement!.Action).some((p) => iamMatches(p, action, true)),
        `${sid} grants ${action}`,
      ).toBe(true);
      expect(tagKeys(statement!)).toEqual([tag]);
    }
  });

  it('never puts a child-resource action under a request tag', () => {
    for (const action of [
      'lambda:PublishVersion',
      'lambda:CreateAlias',
      'lambda:UpdateAlias',
      'lambda:CreateFunctionUrlConfig',
      'lambda:AddPermission',
      'lambda:PutProvisionedConcurrencyConfig',
      'elasticloadbalancing:CreateRule',
      'elasticloadbalancing:ModifyRule',
      'elasticloadbalancing:DeleteRule',
      'ec2:CreateRoute',
      'ec2:AssociateRouteTable',
    ]) {
      const grants = grantsOf(action);
      expect(grants, action).not.toHaveLength(0);
      for (const s of grants) expect(tagKeys(s), action).not.toContain(REQUEST_TAG);
    }
  });

  it('limits CloudFormation to stacks named motir-*', () => {
    // ListStacks names no stack and supports no resource-level permission; it
    // is the handover's preview teardown (MOTIR-12130), alone on `*`.
    const listing = ALLOWS.filter((s) => s.Sid === 'CloudFormationListStacks');
    expect(listing).toEqual([
      expect.objectContaining({ Action: ['cloudformation:ListStacks'], Resource: '*' }),
    ]);
    const grants = ALLOWS.filter(
      (s) =>
        s.Sid !== 'CloudFormationListStacks' &&
        list(s.Action).some((a) => a.startsWith('cloudformation:')),
    );
    expect(grants).not.toHaveLength(0);
    for (const s of grants) {
      expect(list(s.Resource)).toEqual([
        `arn:aws:cloudformation:${TENANT_ACCOUNT_REGION}:*:stack/motir-*/*`,
      ]);
    }
    const stack = (name: string) =>
      `arn:aws:cloudformation:${TENANT_ACCOUNT_REGION}:111122223333:stack/${name}/abc`;
    expect(grantedOn('cloudformation:CreateStack', stack('motir-release-mh-x'))).toBe(true);
    expect(grantedOn('cloudformation:CreateStack', stack('someone-else'))).toBe(false);
  });
});

describe('the tenant deploy policy — the load balancer (MOTIR-11878)', () => {
  const elb = (resource: string) =>
    `arn:aws:elasticloadbalancing:${TENANT_ACCOUNT_REGION}:*:${resource}`;

  it('lists every load-balancer change action explicitly, with no wildcard', () => {
    const change = ALLOWS.find((s) => s.Sid === 'LoadBalancingChange')!;
    expect(list(change.Action)).toEqual([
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
    ]);
    expect(tagKeys(change)).toEqual([RESOURCE_TAG]);
    for (const s of ALLOWS) {
      for (const action of list(s.Action).filter((a) => a.startsWith('elasticloadbalancing:'))) {
        expect(action === 'elasticloadbalancing:Describe*' || !action.includes('*'), action).toBe(
          true,
        );
      }
    }
  });

  it('tags a listener rule on create and re-tags it, each under its tag condition (MOTIR-12798)', () => {
    const rule = elb('listener-rule/app/motir-*/*');
    const create = ALLOWS.find((s) => s.Sid === 'LoadBalancingRuleTagCreate')!;
    expect(list(create.Action)).toEqual(['elasticloadbalancing:AddTags']);
    expect(list(create.Resource)).toEqual([rule]);
    expect(tagKeys(create)).toEqual([REQUEST_TAG]);
    const change = ALLOWS.find((s) => s.Sid === 'LoadBalancingRuleTagChange')!;
    expect(list(change.Action)).toEqual([
      'elasticloadbalancing:AddTags',
      'elasticloadbalancing:RemoveTags',
    ]);
    expect(list(change.Resource)).toEqual([rule]);
    expect(tagKeys(change)).toEqual([RESOURCE_TAG]);
    const arnOfRule = `arn:aws:elasticloadbalancing:${TENANT_ACCOUNT_REGION}:111122223333:listener-rule/app/motir-net/abc/def`;
    expect(grantedOn('elasticloadbalancing:AddTags', arnOfRule)).toBe(true);
    expect(grantedOn('elasticloadbalancing:AddTags', arnOfRule.replace('motir-net', 'other'))).toBe(
      false,
    );
  });

  it('names the load balancer, listener, rule and target group ARNs one by one', () => {
    for (const sid of ['LoadBalancingCreate', 'LoadBalancingChange']) {
      expect(list(ALLOWS.find((s) => s.Sid === sid)!.Resource), sid).toEqual([
        elb('loadbalancer/app/motir-*/*'),
        elb('listener/app/motir-*/*'),
        elb('targetgroup/*/*'),
      ]);
    }
    expect(list(ALLOWS.find((s) => s.Sid === 'LoadBalancingChild')!.Resource)).toEqual([
      elb('listener/app/motir-*/*'),
      elb('listener-rule/app/motir-*/*'),
    ]);
    const lb = `arn:aws:elasticloadbalancing:${TENANT_ACCOUNT_REGION}:111122223333:loadbalancer/app/motir-net/abc`;
    expect(grantedOn('elasticloadbalancing:DeleteLoadBalancer', lb)).toBe(true);
    expect(
      grantedOn('elasticloadbalancing:DeleteLoadBalancer', lb.replace('motir-net', 'other')),
    ).toBe(false);
    // An action the deploys never call is no longer granted by a wildcard.
    expect(grantsOf('elasticloadbalancing:DeleteSharedTrustStoreAssociation')).toEqual([]);
    expect(grantsOf('elasticloadbalancing:ModifyTrustStore')).toEqual([]);
  });
});

describe('the tenant deploy policy — the front door (MOTIR-11846)', () => {
  const distribution = 'arn:aws:cloudfront::111122223333:distribution/E1ABCDEF';
  const vpcOrigin = 'arn:aws:cloudfront::111122223333:vpcorigin/vo_1';

  it('reads the managed policies and changes only its own tagged distribution and VPC origin', () => {
    for (const action of [
      'cloudfront:UpdateDistribution',
      'cloudfront:DeleteDistribution',
      'cloudfront:GetDistribution',
      'cloudfront:TagResource',
    ]) {
      expect(grantedOn(action, distribution), action).toBe(true);
    }
    for (const action of [
      'cloudfront:UpdateVpcOrigin',
      'cloudfront:DeleteVpcOrigin',
      'cloudfront:GetVpcOrigin',
    ]) {
      expect(grantedOn(action, vpcOrigin), action).toBe(true);
    }
    expect(
      grantedOn(
        'cloudfront:GetCachePolicy',
        'arn:aws:cloudfront::111122223333:cache-policy/4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
      ),
    ).toBe(true);
    // A change reaches only a resource carrying the organisation tag, which
    // the managed policies and anything Motir did not create do not.
    for (const action of ['cloudfront:UpdateDistribution', 'cloudfront:DeleteVpcOrigin']) {
      for (const s of grantsOf(action)) expect(tagKeys(s), action).toEqual([RESOURCE_TAG]);
    }
    for (const action of ['cloudfront:CreateDistribution', 'cloudfront:CreateVpcOrigin']) {
      for (const s of grantsOf(action)) expect(tagKeys(s), action).toEqual([REQUEST_TAG]);
    }
    expect(grantsOf('cloudfront:CreateInvalidation')).toHaveLength(0);
    expect(grantsOf('cloudfront:CreateCachePolicy')).toHaveLength(0);
  });

  it('exempts CloudFront, a global service, from the tenant-region deny', () => {
    const deny = STATEMENTS.find((s) => s.Sid === 'OnlyTheTenantRegion')!;
    expect(list(deny.NotAction)).toContain('cloudfront:*');
  });
});

describe('the tenant deploy policy — its narrow IAM', () => {
  it('grants the log-event read only on the hosting log groups (MOTIR-12104)', () => {
    expect(AWS_FUNCTION_DEPLOY_ACTIONS).toContain('logs:FilterLogEvents');
    expect(AWS_CONTAINER_DEPLOY_ACTIONS).toContain('logs:FilterLogEvents');
    const grants = grantsOf('logs:FilterLogEvents');
    expect(grants).toHaveLength(1);
    expect(list(grants[0]!.Resource)).toEqual([
      `arn:aws:logs:${TENANT_ACCOUNT_REGION}:*:log-group:/aws/lambda/mh-*`,
      `arn:aws:logs:${TENANT_ACCOUNT_REGION}:*:log-group:/motir/*`,
    ]);
  });

  it('grants SSM only on the usage parameters', () => {
    for (const action of [
      'ssm:GetParameter',
      'ssm:PutParameter',
      'ssm:DeleteParameter',
      'ssm:AddTagsToResource',
    ]) {
      const grants = grantsOf(action);
      expect(grants, action).not.toHaveLength(0);
      for (const s of grants) {
        expect(list(s.Resource)).toEqual([
          `arn:aws:ssm:${TENANT_ACCOUNT_REGION}:*:parameter/motir/hosting/*`,
        ]);
      }
    }
  });

  it('grants the OIDC provider actions only on the GitHub provider', () => {
    for (const action of [
      'iam:CreateOpenIDConnectProvider',
      'iam:GetOpenIDConnectProvider',
      'iam:TagOpenIDConnectProvider',
      'iam:UntagOpenIDConnectProvider',
      'iam:DeleteOpenIDConnectProvider',
    ]) {
      expect(grantsOf(action), action).not.toHaveLength(0);
      for (const s of grantsOf(action)) {
        expect(list(s.Resource)).toEqual([
          'arn:aws:iam::*:oidc-provider/token.actions.githubusercontent.com',
        ]);
      }
    }
  });

  it('grants service-linked roles only for ECS, load balancing, RDS and the VPC origin', () => {
    const grants = grantsOf('iam:CreateServiceLinkedRole');
    expect(grants).toHaveLength(1);
    expect(list(grants[0]!.Resource)).toEqual(['arn:aws:iam::*:role/aws-service-role/*']);
    expect(grants[0]!.Condition).toEqual({
      StringEquals: {
        'iam:AWSServiceName': [
          'ecs.amazonaws.com',
          'elasticloadbalancing.amazonaws.com',
          'rds.amazonaws.com',
          'vpcorigin.cloudfront.amazonaws.com',
        ],
      },
    });
  });

  it('limits role management to motir-* and mh-*-push roles, never *', () => {
    for (const action of [
      'iam:CreateRole',
      'iam:DeleteRole',
      'iam:TagRole',
      'iam:PutRolePolicy',
      'iam:DeleteRolePolicy',
      'iam:PassRole',
    ]) {
      for (const s of grantsOf(action)) {
        expect(list(s.Resource), action).not.toContain('*');
      }
    }
    const role = (name: string) => `arn:aws:iam::111122223333:role/${name}`;
    expect(grantedOn('iam:CreateRole', role('motir-mh-x-fn'))).toBe(true);
    expect(grantedOn('iam:CreateRole', role('mh-repo-preview-push'))).toBe(true);
    expect(grantedOn('iam:CreateRole', role('admin'))).toBe(false);
  });

  it('passes only motir-* roles, only to Lambda and ECS tasks, never a push role', () => {
    const grants = grantsOf('iam:PassRole');
    expect(grants).toHaveLength(1);
    expect(list(grants[0]!.Resource)).toEqual(['arn:aws:iam::*:role/motir-*']);
    expect(grants[0]!.Condition).toEqual({
      StringEquals: { 'iam:PassedToService': ['lambda.amazonaws.com', 'ecs-tasks.amazonaws.com'] },
    });
    expect(
      grantedOn('iam:PassRole', 'arn:aws:iam::111122223333:role/mh-repo-production-push'),
    ).toBe(false);
  });

  it('still denies every IAM action on the deploy role itself', () => {
    expect(STATEMENTS).toContainEqual(
      expect.objectContaining({
        Effect: 'Deny',
        Action: 'iam:*',
        Resource: `arn:aws:iam::*:role/${TENANT_DEPLOY_ROLE_NAME}`,
      }),
    );
  });

  it('grants no IAM user or key, Organizations, billing, S3, ACM or ECR push action', () => {
    for (const action of [
      'iam:CreateUser',
      'iam:CreateAccessKey',
      'iam:AttachUserPolicy',
      'organizations:CreateAccount',
      'organizations:ListAccounts',
      'aws-portal:ViewBilling',
      'billing:GetBillingData',
      'account:CloseAccount',
      's3:CreateBucket',
      's3:GetObject',
      'acm:RequestCertificate',
      'ecr:GetAuthorizationToken',
      'ecr:InitiateLayerUpload',
      'ecr:UploadLayerPart',
      'ecr:CompleteLayerUpload',
      'ecr:PutImage',
    ]) {
      expect(grantsOf(action), action).toEqual([]);
    }
    const prefixes = new Set(
      ALLOWS.flatMap((s) => list(s.Action)).map((action) => action.split(':')[0]),
    );
    for (const absent of ['s3', 'acm', 'organizations', 'aws-portal', 'billing', 'account']) {
      expect(prefixes.has(absent), absent).toBe(false);
    }
  });
});

// MOTIR-12529: a tag condition is evaluated per RESOURCE an action is authorised
// against, and a key AWS does not define on a resource reads as absent there —
// so `Null: { aws:RequestTag/… : false }` refuses `ec2:CreateSubnet` on its parent
// VPC, and any tag condition refuses an action with no resource-level permission.
// AWS's machine-readable Service Authorization Reference says, per action, which
// resources it touches and which keys each takes; a committed copy
// (`scripts/fleet/refreshTenantPolicyServiceReference.ts` refreshes it) lets this
// suite prove every grant can actually be satisfied, with no AWS call.
describe('the tenant deploy policy — every tag condition can be evaluated (MOTIR-12529)', () => {
  interface ReferenceResource {
    name: string;
    arnFormats: string[];
    conditionKeys: string[];
    resourceTypeKeys: string[];
  }
  interface ReferenceEntry {
    actionConditionKeys: string[];
    resources: ReferenceResource[];
  }
  const REFERENCE = (
    JSON.parse(
      readFileSync(
        join(process.cwd(), 'tests/fixtures/iam/tenantPolicyServiceReference.json'),
        'utf8',
      ),
    ) as { actions: Record<string, ReferenceEntry> }
  ).actions;

  /** Resources an action CAN name but no tenant template or module ever passes
   *  (IPAM and BYOIP address pools; RDS data groups, which a tag call reaches only
   *  when it names one): a call that names none is not authorised against them,
   *  so they are not checked. */
  const NEVER_PASSED = new Set([
    'ipam-pool',
    'ipv4pool-ec2',
    'ipv6pool-ec2',
    'coip-pool',
    'data-group',
  ]);

  /** The explicit actions the policy grants, wildcards aside (a wildcard grant is
   *  an unconditioned read, which has no condition to evaluate). */
  const EXPLICIT = [
    ...new Set(ALLOWS.flatMap((s) => list(s.Action)).filter((a) => !a.includes('*'))),
  ].sort();

  /** A concrete ARN for each format, with the names the templates use. */
  function sampleArns(format: string): string[] {
    return ['motir-x', 'mh-x', 'mh/x/production', 'motir/x-AbCdEf', 'app/motir-x/1', '/motir/x']
      .map((name) =>
        format
          .replaceAll('${Partition}', 'aws')
          .replaceAll('${Region}', TENANT_ACCOUNT_REGION)
          .replaceAll('${Account}', '111122223333')
          .replace(/\$\{[^}]+\}/g, name),
      )
      .concat(
        format.includes('oidc-provider')
          ? ['arn:aws:iam::111122223333:oidc-provider/token.actions.githubusercontent.com']
          : [],
      );
  }

  /** The keys AWS evaluates for `action` on `resource`: the action's own, the
   *  resource's on this action, and — for a resource that already exists — the
   *  resource type's `aws:ResourceTag`, since an existing resource's tags are
   *  readable whatever the action. The resource the action CREATES has no tags
   *  yet: the reference marks it by listing `aws:RequestTag` among its keys on
   *  this action, and its type-level `aws:ResourceTag` is not taken (a grant
   *  under the resource tag alone is refused on it). A request tag is never
   *  taken from the type: the type lists it for its OWN create. */
  function evaluableKeys(
    entry: ReferenceEntry,
    resource: ReferenceResource | undefined,
  ): Set<string> {
    const onAction = resource?.conditionKeys ?? [];
    const created = onAction.includes('aws:RequestTag/${TagKey}');
    return new Set([
      ...entry.actionConditionKeys,
      ...onAction,
      ...(created ? [] : (resource?.resourceTypeKeys ?? [])).filter((k) =>
        k.startsWith('aws:ResourceTag/'),
      ),
    ]);
  }
  const satisfiable = (statement: Statement, keys: Set<string>) =>
    tagKeys(statement).every((key) => keys.has(key.replace(/\/.*$/, '/${TagKey}')));

  /** For `action`, each resource it is authorised against that no allow both
   *  names (by ARN) and can evaluate the condition of. */
  function unallowedResources(action: string): string[] {
    const entry = REFERENCE[action]!;
    const grants = grantsOf(action);
    if (entry.resources.length === 0) {
      // No resource-level permission: only `*`, and only a condition on an action key.
      const keys = evaluableKeys(entry, undefined);
      return grants.some((s) => list(s.Resource).includes('*') && satisfiable(s, keys))
        ? []
        : ['*'];
    }
    return entry.resources
      .filter((r) => !NEVER_PASSED.has(r.name))
      .filter((resource) => {
        const arns = resource.arnFormats.flatMap(sampleArns);
        // A resource no grant of the action names is out of the policy's scope by design.
        const named = grants.filter((s) =>
          list(s.Resource).some((p) => arns.some((a) => iamMatches(p, a))),
        );
        if (named.length === 0) return false;
        return !named.some((s) => satisfiable(s, evaluableKeys(entry, resource)));
      })
      .map((r) => r.name);
  }

  it('holds an AWS reference entry for every action the policy names', () => {
    const missing = EXPLICIT.filter((a) => REFERENCE[a] === undefined);
    expect(missing, 'run scripts/fleet/refreshTenantPolicyServiceReference.ts').toEqual([]);
  });

  it('can satisfy every grant on every resource its action is authorised against', () => {
    const problems = EXPLICIT.flatMap((action) =>
      unallowedResources(action).map((resource) => `${action} on ${resource}`),
    );
    expect(problems).toEqual([]);
  });

  it('would refuse the parent VPC under a request tag alone — the shape the network stack failed on', () => {
    const subnet = REFERENCE['ec2:CreateSubnet']!;
    const vpc = subnet.resources.find((r) => r.name === 'vpc')!;
    const requestTagOnly: Statement = {
      Effect: 'Allow',
      Action: 'ec2:CreateSubnet',
      Resource: '*',
      Condition: { Null: { [REQUEST_TAG]: 'false' } },
    };
    expect(satisfiable(requestTagOnly, evaluableKeys(subnet, vpc))).toBe(false);
    expect(
      satisfiable(
        requestTagOnly,
        evaluableKeys(
          subnet,
          subnet.resources.find((r) => r.name === 'subnet'),
        ),
      ),
    ).toBe(true);
  });

  it('would refuse the new subnet under a resource tag alone — it has no tags while it is created', () => {
    const subnet = REFERENCE['ec2:CreateSubnet']!;
    const resourceTagOnly: Statement = {
      Effect: 'Allow',
      Action: 'ec2:CreateSubnet',
      Resource: '*',
      Condition: { Null: { [RESOURCE_TAG]: 'false' } },
    };
    expect(
      satisfiable(
        resourceTagOnly,
        evaluableKeys(
          subnet,
          subnet.resources.find((r) => r.name === 'subnet'),
        ),
      ),
    ).toBe(false);
    // The parent VPC exists, so its tags are readable.
    expect(
      satisfiable(
        resourceTagOnly,
        evaluableKeys(
          subnet,
          subnet.resources.find((r) => r.name === 'vpc'),
        ),
      ),
    ).toBe(true);
  });

  it('creates subnets, route tables, security groups and NAT gateways only in tagged parents', () => {
    const parents = ALLOWS.find((s) => s.Sid === 'NetworkCreateInParent');
    expect(parents).toBeDefined();
    expect(tagKeys(parents!)).toEqual([RESOURCE_TAG]);
    expect(list(parents!.Resource)).toEqual([
      `arn:aws:ec2:${TENANT_ACCOUNT_REGION}:*:vpc/*`,
      `arn:aws:ec2:${TENANT_ACCOUNT_REGION}:*:subnet/*`,
      `arn:aws:ec2:${TENANT_ACCOUNT_REGION}:*:elastic-ip/*`,
    ]);
  });

  it('takes the final cluster snapshot only of a tagged cluster', () => {
    const snapshot = `arn:aws:rds:${TENANT_ACCOUNT_REGION}:111122223333:cluster-snapshot:motir-x-final`;
    expect(grantedOn('rds:CreateDBClusterSnapshot', snapshot)).toBe(true);
    // The cluster half is the change statement's, under the resource tag.
    const change = ALLOWS.find((s) => s.Sid === 'DatabaseChange')!;
    expect(list(change.Action)).toContain('rds:CreateDBClusterSnapshot');
    expect(tagKeys(change)).toEqual([RESOURCE_TAG]);
    // The by-name grant reaches snapshots only, never a cluster.
    const finalSnapshot = ALLOWS.find((s) => s.Sid === 'DatabaseFinalSnapshot')!;
    expect(list(finalSnapshot.Resource)).toEqual([
      `arn:aws:rds:${TENANT_ACCOUNT_REGION}:*:cluster-snapshot:*`,
    ]);
  });
});
