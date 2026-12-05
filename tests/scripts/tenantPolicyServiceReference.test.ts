import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tenantDeployPolicyDocument } from '@/lib/ciFleet/hostingTenantAccounts';
import {
  SERVICE_REFERENCE_FIXTURE,
  SERVICE_REFERENCE_SOURCE,
  buildReference,
  explicitActions,
  globalKeys,
  renderReference,
  type ServiceReference,
} from '../../scripts/fleet/tenantPolicyServiceReference';

// MOTIR-12529: the committed copy of AWS's Service Authorization Reference the
// tenant deploy policy is checked against, and how the refresh command builds it.

const EC2: ServiceReference = {
  Name: 'ec2',
  Actions: [
    {
      Name: 'CreateSubnet',
      ActionConditionKeys: ['ec2:Region'],
      Resources: [
        { Name: 'subnet', ConditionKeys: ['aws:RequestTag/${TagKey}', 'ec2:SubnetID'] },
        { Name: 'vpc', ConditionKeys: ['aws:ResourceTag/${TagKey}', 'ec2:VpcID'] },
      ],
    },
    { Name: 'DescribeVpcs' },
  ],
  Resources: [
    {
      Name: 'subnet',
      ARNFormats: ['arn:${Partition}:ec2:${Region}:${Account}:subnet/${SubnetId}'],
      ConditionKeys: ['aws:RequestTag/${TagKey}', 'aws:ResourceTag/${TagKey}', 'ec2:Region'],
    },
    { Name: 'vpc', ARNFormats: ['arn:${Partition}:ec2:${Region}:${Account}:vpc/${VpcId}'] },
  ],
};
const ECS: ServiceReference = { Name: 'ecs', Actions: [{ Name: 'DeregisterTaskDefinition' }] };

describe('tenantPolicyServiceReference', () => {
  it('names the explicit actions of the allows, sorted, skipping wildcards and denies', () => {
    expect(
      explicitActions([
        { Effect: 'Allow', Action: ['ec2:CreateSubnet', 'ec2:Describe*'] },
        { Effect: 'Allow', Action: 'ecs:DeregisterTaskDefinition' },
        { Effect: 'Allow', Action: 'ec2:CreateSubnet' },
        { Effect: 'Deny', Action: 'iam:DeleteRole' },
        { Effect: 'Allow' },
      ]),
    ).toEqual(['ec2:CreateSubnet', 'ecs:DeregisterTaskDefinition']);
  });

  it('keeps only the global aws: keys, sorted', () => {
    expect(globalKeys(['ec2:Region', 'aws:TagKeys', 'aws:RequestTag/${TagKey}'])).toEqual([
      'aws:RequestTag/${TagKey}',
      'aws:TagKeys',
    ]);
    expect(globalKeys(undefined)).toEqual([]);
  });

  it("builds each action's resources with their keys on the action and on the type", async () => {
    const fetched: string[] = [];
    const reference = await buildReference(
      ['ec2:CreateSubnet', 'ecs:DeregisterTaskDefinition'],
      async (service) => {
        fetched.push(service);
        return service === 'ec2' ? EC2 : ECS;
      },
    );
    expect(fetched.sort()).toEqual(['ec2', 'ecs']);
    expect(reference['ec2:CreateSubnet']).toEqual({
      actionConditionKeys: [],
      resources: [
        {
          name: 'subnet',
          arnFormats: ['arn:${Partition}:ec2:${Region}:${Account}:subnet/${SubnetId}'],
          conditionKeys: ['aws:RequestTag/${TagKey}'],
          resourceTypeKeys: ['aws:RequestTag/${TagKey}', 'aws:ResourceTag/${TagKey}'],
        },
        {
          name: 'vpc',
          arnFormats: ['arn:${Partition}:ec2:${Region}:${Account}:vpc/${VpcId}'],
          conditionKeys: ['aws:ResourceTag/${TagKey}'],
          resourceTypeKeys: [],
        },
      ],
    });
    expect(reference['ecs:DeregisterTaskDefinition']).toEqual({
      actionConditionKeys: [],
      resources: [],
    });
  });

  it('matches an action name case-insensitively, and refuses one AWS does not list', async () => {
    const reference = await buildReference(['ec2:createsubnet'], async () => EC2);
    expect(reference['ec2:createsubnet']!.resources).toHaveLength(2);
    await expect(buildReference(['ec2:CreateNothing'], async () => EC2)).rejects.toThrow(
      "ec2:CreateNothing is not in AWS's service reference",
    );
  });

  it('renders valid JSON, one resource per line, an empty list inline', async () => {
    const reference = await buildReference(
      ['ec2:CreateSubnet', 'ecs:DeregisterTaskDefinition'],
      async (service) => (service === 'ec2' ? EC2 : ECS),
    );
    const text = renderReference(reference);
    expect(JSON.parse(text)).toEqual({ source: SERVICE_REFERENCE_SOURCE, actions: reference });
    expect(text).toContain('        {"name":"vpc",');
    expect(text).toContain('      "resources": []');
    expect(text.endsWith('}\n')).toBe(true);
  });

  it('is the committed copy: it covers every action the policy names, in the rendered shape', () => {
    const text = readFileSync(join(process.cwd(), SERVICE_REFERENCE_FIXTURE), 'utf8');
    const committed = JSON.parse(text) as { actions: Record<string, unknown> };
    expect(Object.keys(committed.actions)).toEqual(
      explicitActions(tenantDeployPolicyDocument().Statement),
    );
    expect(renderReference(committed.actions as never)).toBe(text);
  });
});
