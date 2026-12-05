// The committed copy of AWS's Service Authorization Reference entries for the
// tenant deploy role's policy (MOTIR-12529), and how it is built.
//
// For every action the policy names explicitly, AWS's machine-readable reference
// (https://servicereference.us-east-1.amazonaws.com/v1/<service>/<service>.json)
// says which resources the action is authorised against and which condition keys
// are valid on each. `tests/ciFleet/hostingTenantDeployPolicy.test.ts` reads the
// copy to prove every tag condition in the policy can actually be evaluated on
// every resource its actions touch — the check a tag condition on a parent
// resource (`ec2:CreateSubnet` on its VPC) failed, live, on the first stack.
//
// `refreshTenantPolicyServiceReference.ts` is the command; this module is
// everything it does but the network and the file write, so it is tested.

export const SERVICE_REFERENCE_SOURCE = 'https://servicereference.us-east-1.amazonaws.com/v1';
export const SERVICE_REFERENCE_FIXTURE = 'tests/fixtures/iam/tenantPolicyServiceReference.json';

/** The parts of AWS's per-service reference this copy reads. */
export interface ServiceReference {
  Name: string;
  Actions: Array<{
    Name: string;
    ActionConditionKeys?: string[];
    Resources?: Array<{ Name: string; ConditionKeys?: string[] }>;
  }>;
  Resources?: Array<{ Name: string; ARNFormats?: string[]; ConditionKeys?: string[] }>;
}

/** One action as the test reads it. `resources[].conditionKeys` are the global
 *  keys the reference lists for that resource ON THIS ACTION; `resourceTypeKeys`
 *  are the ones the resource type carries across all actions, which is where
 *  `aws:ResourceTag` is declared. */
export interface ReferenceEntry {
  actionConditionKeys: string[];
  resources: Array<{
    name: string;
    arnFormats: string[];
    conditionKeys: string[];
    resourceTypeKeys: string[];
  }>;
}

interface PolicyStatement {
  Effect?: unknown;
  Action?: unknown;
}

/** The actions a policy's allows name explicitly, sorted. A wildcard grant is an
 *  unconditioned read, which has no condition to evaluate. */
export function explicitActions(statements: readonly PolicyStatement[]): string[] {
  const actions = new Set<string>();
  for (const statement of statements) {
    if (statement.Effect !== 'Allow') continue;
    const named = [statement.Action ?? []].flat().filter((a): a is string => typeof a === 'string');
    for (const action of named) if (!action.includes('*')) actions.add(action);
  }
  return [...actions].sort();
}

/** The global `aws:` keys only: the policy's conditions use no service key, and
 *  the service keys would multiply the copy's size for nothing the test reads. */
export function globalKeys(keys: readonly string[] | undefined): string[] {
  return (keys ?? []).filter((k) => k.startsWith('aws:')).sort();
}

/** The entry for each of `actions`, read from the services' references. An action
 *  missing from its service's reference is an error, never a silent gap. */
export async function buildReference(
  actions: readonly string[],
  fetchService: (service: string) => Promise<ServiceReference>,
): Promise<Record<string, ReferenceEntry>> {
  const services = [...new Set(actions.map((a) => a.split(':')[0]!))].sort();
  const references = new Map(
    await Promise.all(services.map(async (s) => [s, await fetchService(s)] as const)),
  );
  const out: Record<string, ReferenceEntry> = {};
  for (const action of actions) {
    const [service, name] = action.split(':') as [string, string];
    const reference = references.get(service)!;
    const entry = reference.Actions.find((a) => a.Name.toLowerCase() === name.toLowerCase());
    if (!entry) throw new Error(`${action} is not in AWS's service reference`);
    const types = new Map((reference.Resources ?? []).map((r) => [r.Name, r]));
    out[action] = {
      actionConditionKeys: globalKeys(entry.ActionConditionKeys),
      resources: (entry.Resources ?? []).map((r) => ({
        name: r.Name,
        arnFormats: types.get(r.Name)?.ARNFormats ?? [],
        conditionKeys: globalKeys(r.ConditionKeys),
        resourceTypeKeys: globalKeys(types.get(r.Name)?.ConditionKeys),
      })),
    };
  }
  return out;
}

/** One action per block and one resource per line: a refresh's diff then reads
 *  as the resources and keys AWS changed. Valid JSON. */
export function renderReference(actions: Record<string, ReferenceEntry>): string {
  const blocks = Object.entries(actions).map(([action, entry]) => {
    const resources = entry.resources.map((r) => `        ${JSON.stringify(r)}`).join(',\n');
    return [
      `    ${JSON.stringify(action)}: {`,
      `      "actionConditionKeys": ${JSON.stringify(entry.actionConditionKeys)},`,
      entry.resources.length === 0
        ? '      "resources": []'
        : `      "resources": [\n${resources}\n      ]`,
      '    }',
    ].join('\n');
  });
  return `{\n  "source": ${JSON.stringify(SERVICE_REFERENCE_SOURCE)},\n  "actions": {\n${blocks.join(',\n')}\n  }\n}\n`;
}
