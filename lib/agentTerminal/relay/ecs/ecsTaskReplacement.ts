import { DescribeServicesCommand, DescribeTasksCommand, ECSClient } from '@aws-sdk/client-ecs';
import { createTaskReplacementProbe, type TaskReplacementProbe } from '../taskReplacement';

// THE RELAY'S ONLY AWS SDK CALLS (MOTIR-12649): `DescribeTasks` on its own task
// and `DescribeServices` on its own service, both reads, so the relay can tell a
// deployment replaced its task (`../taskReplacement.ts`). Registered with the
// AWS SDK boundary (`tests/ciFleet/awsSdkBoundary.test.ts`) as this directory
// and this one module.

/**
 * The probe over the AWS SDK: one client per region (the task's own, read from
 * its ARN, so it needs no `AWS_REGION`), credentials from the default chain —
 * on ECS, the relay's task role.
 */
export function ecsTaskReplacementProbe(
  metadataUri: string,
  fetch: typeof globalThis.fetch,
): TaskReplacementProbe {
  const clients = new Map<string, ECSClient>();
  const client = (region: string) => {
    let c = clients.get(region);
    if (!c) clients.set(region, (c = new ECSClient({ region })));
    return c;
  };
  return createTaskReplacementProbe({
    metadataUri,
    fetch,
    async describeTask({ region, cluster, task }) {
      const out = await client(region).send(new DescribeTasksCommand({ cluster, tasks: [task] }));
      return out.tasks?.[0] ?? null;
    },
    async describeDeployments({ region, cluster, service }) {
      const out = await client(region).send(
        new DescribeServicesCommand({ cluster, services: [service] }),
      );
      return out.services?.[0]?.deployments ?? null;
    },
  });
}
