/**
 * Step 3b of the core deploy (MOTIR-12577): pull the new image onto the warm
 * ECS hosts before the roll, so a core service placed on them (today the relay,
 * moved there by motir-infra's MOTIR-12572) starts its next task from a cached
 * image instead of pulling it on wake.
 *
 * After the migrate exits 0, `sendWarmHostPull` picks the core services whose
 * capacity-provider strategy names a provider other than Fargate — never a
 * service by name — and, when one of them runs an image other than the new one,
 * sends motir-infra's pull document ONCE to every host carrying the warm hosts'
 * tag, with that one image reference. The hosts pull while the deploy waits for
 * the stack, writes the pins and rolls. Once the roll has ended, whatever its
 * result, `reportWarmHostPull` reads each host's outcome with a bounded wait and
 * logs every host whose pull failed.
 *
 * ⚠️ BEST EFFORT, NEVER A FAILURE. A pull only makes a wake faster: a task placed
 * before its image arrives pulls it itself. So nothing here throws or changes
 * the deploy's result, rollback or recorded digest — a deploy target without the
 * warm hosts (motir-infra not deployed yet), a refused send (the grant not
 * deployed yet), a failed read and a failed host are each one logged line.
 */
import type { DeployLog, DeployTarget } from './migrateRun';
import type { DeployAws, WarmHostPullInvocation } from './ports';
import { POLL_INTERVAL_MS } from './migrateRun';
import type { CoreService } from './rollingDeploy';

/** The longest the outcome read waits for the hosts to finish, after the roll. */
export const WARM_HOST_PULL_WAIT_MS = 2 * 60_000;

/** The capacity providers that are Fargate, not a host the deploy can pull onto. */
const FARGATE_PROVIDERS: ReadonlySet<string> = new Set(['FARGATE', 'FARGATE_SPOT']);

/** A host's run that is still going: SSM's non-terminal invocation statuses. */
const PENDING: ReadonlySet<string> = new Set(['Pending', 'InProgress', 'Delayed', 'Cancelling']);

/** What `sendWarmHostPull` sent, for the read after the roll; `null` when it sent nothing. */
export type SentWarmHostPull = { commandId: string; image: string } | null;

const message = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : 'failed');

/** Whether `service` runs on hosts of its cluster rather than on Fargate. */
export const placedOnHosts = (service: CoreService): boolean =>
  service.capacityProviders.some((provider) => !FARGATE_PROVIDERS.has(provider));

/** The deploy target's warm hosts, or why the pull is skipped. */
function warmHostsOf(target: DeployTarget) {
  const warm = target.warmHosts as Partial<NonNullable<DeployTarget['warmHosts']>> | undefined;
  if (!warm) return { skip: 'the deploy target names no warm hosts' } as const;
  for (const key of ['document', 'autoScalingGroup', 'tag'] as const) {
    const value = warm[key];
    if (typeof value !== 'string' || !value) {
      return { skip: `the deploy target's warmHosts has no ${key}` } as const;
    }
  }
  return { warm: warm as NonNullable<DeployTarget['warmHosts']> } as const;
}

/**
 * Send the pull of `image` to the warm hosts when a core service placed on them
 * runs another image. Never throws: every reason it sends nothing is logged.
 */
export async function sendWarmHostPull(
  aws: DeployAws,
  target: DeployTarget,
  services: readonly CoreService[],
  image: string,
  log: DeployLog,
): Promise<SentWarmHostPull> {
  const onHosts = services.filter(placedOnHosts);
  if (onHosts.length === 0) return null;
  const stale = onHosts.filter((s) => s.images.some((running) => running !== image));
  if (stale.length === 0) {
    log(`warm-host pull: skipped, ${onHosts.map((s) => s.name).join(', ')} already run ${image}`);
    return null;
  }
  const found = warmHostsOf(target);
  if ('skip' in found) {
    log(`warm-host pull: skipped, ${found.skip}; the next task pulls its own image`);
    return null;
  }
  try {
    const commandId = await aws.sendWarmHostPull(found.warm, [image]);
    log(
      `warm-host pull: sent ${found.warm.document} (${commandId}) to ${found.warm.autoScalingGroup} ` +
        `for ${stale.map((s) => s.name).join(', ')}`,
    );
    return { commandId, image };
  } catch (err) {
    log(`warm-host pull: not sent (${message(err)}); the next task pulls its own image`);
    return null;
  }
}

/** One line per host whose pull did not succeed, naming the instance. */
function failedHosts(invocations: readonly WarmHostPullInvocation[]): string[] {
  return invocations
    .filter((i) => i.status !== 'Success')
    .map(
      (i) =>
        `warm-host pull: ${i.instanceId} ${i.status}` +
        (i.statusDetails && i.statusDetails !== i.status ? ` (${i.statusDetails})` : ''),
    );
}

/**
 * Read how the pull went on each host, once the roll has ended, for at most
 * {@link WARM_HOST_PULL_WAIT_MS}, and log every host that did not succeed. An
 * empty list after one poll is read as no warm host running. Never throws.
 */
export async function reportWarmHostPull(
  aws: DeployAws,
  sent: SentWarmHostPull,
  log: DeployLog,
): Promise<void> {
  if (!sent) return;
  const deadline = aws.now() + WARM_HOST_PULL_WAIT_MS;
  try {
    for (let polls = 0; ; polls++) {
      const invocations = await aws.warmHostPullOutcome(sent.commandId);
      const pending = invocations.filter((i) => PENDING.has(i.status));
      const settled = invocations.length > 0 ? pending.length === 0 : polls > 0;
      const waitMs = Math.min(POLL_INTERVAL_MS, deadline - aws.now());
      if (settled || waitMs <= 0) {
        if (invocations.length === 0) {
          log('warm-host pull: no warm host ran it; none is running');
          return;
        }
        const failed = failedHosts(invocations);
        for (const line of failed) log(line);
        const ok = invocations.length - failed.length;
        log(
          `warm-host pull: ${String(ok)} of ${String(invocations.length)} hosts hold ${sent.image}`,
        );
        return;
      }
      await aws.sleep(waitMs);
    }
  } catch (err) {
    log(`warm-host pull: outcome not read (${message(err)})`);
  }
}
