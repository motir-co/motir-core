import {
  ReleaseCommandImageRefusedError,
  ReleaseCommandNotStartedError,
} from '../../hosting/errors';
import type { ReleaseCommandResult, ReleaseEnvVar } from '../../hosting/types';
import { createServerlessAwsApi, type ServerlessAwsApi, type ServerlessClientDeps } from './client';
import { serverlessHostingConfig, type ServerlessHostingConfig } from './config';
import {
  isServerlessReleaseImage,
  oneOffExecRoleArn,
  SERVERLESS_ONEOFF_CLUSTER,
  SERVERLESS_ONEOFF_CONTAINER,
  SERVERLESS_ONEOFF_FAMILY,
} from './names';

// ONE COMMAND OF A RELEASE IMAGE, RUN TO COMPLETION (Story MOTIR-13272 ·
// MOTIR-13496): an ECS Fargate task in the serverless hosting account, under the
// one scoped role every other call there is made with. Lambda, the account's
// other compute, answers no exit code. The shape is `scripts/aws-deploy/
// migrateRun.ts`'s: start once, wait for the task to stop, read its exit code,
// stop it on a deadline.
//
// The hosting port's own `runReleaseCommand` still refuses on this target. This
// is reached by its own caller, the deploy of a directly built app.
//
// ⚠️ THE ENVIRONMENT IS HANDED TO THE RUN, NEVER TO THE TASK DEFINITION. It holds
// the app's database credentials, and a revision keeps showing what it was
// registered with after it is deregistered.
//
// ⚠️ NOTHING IS LEFT BEHIND, on any path: a task that has not stopped is stopped,
// and the revision is deregistered.

const TARGET = 'serverless';
/** The size of core's own migrate task. */
const CPU_UNITS = 512;
const MEMORY_MB = 1024;
const POLL_MS = 3_000;
/** How long a stopped task gets to read `STOPPED`: ECS's 30 s grace, and slack. */
const STOP_WAIT_MS = 90_000;

export interface ServerlessOneOffCommandInput {
  /** The release image, in the serverless account's registry under `mh/`. */
  readonly imageRef: string;
  /** Split on whitespace into argv — no shell, as the port's one-off command. */
  readonly command: string;
  readonly env: readonly ReleaseEnvVar[];
  readonly timeoutSeconds: number;
}

export interface ServerlessOneOffCommandDeps extends ServerlessClientDeps {
  /** The adapter's AWS calls; built from the config when absent. */
  readonly api?: ServerlessAwsApi;
  readonly config?: ServerlessHostingConfig;
  readonly sleep?: (ms: number) => Promise<void>;
}

interface Run {
  readonly api: ServerlessAwsApi;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** The started task, until it is seen stopped. */
  running: string | null;
}

/**
 * Run `input.command` in one task of `input.imageRef` and answer its exit code.
 * `exitCode` is null exactly when it timed out. A command that never ran is
 * thrown: `ReleaseCommandImageRefusedError`, `ReleaseCommandNotStartedError`, or
 * the API failure, which carries an AWS error code only.
 */
export async function runServerlessOneOffCommand(
  input: ServerlessOneOffCommandInput,
  deps: ServerlessOneOffCommandDeps = {},
): Promise<ReleaseCommandResult> {
  const config = deps.config ?? serverlessHostingConfig();
  if (!isServerlessReleaseImage(config, input.imageRef)) {
    throw new ReleaseCommandImageRefusedError(TARGET);
  }
  const clock = deps.now ?? (() => new Date());
  const run: Run = {
    api: deps.api ?? createServerlessAwsApi(config, deps),
    now: () => clock().getTime(),
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    running: null,
  };

  const network = await run.api.describeDefaultNetwork();
  if (!network) throw new ReleaseCommandNotStartedError(TARGET, 'network_unavailable');
  await run.api.ensureCluster(SERVERLESS_ONEOFF_CLUSTER);
  const taskDefinitionArn = await run.api.registerTaskDefinition({
    family: SERVERLESS_ONEOFF_FAMILY,
    containerName: SERVERLESS_ONEOFF_CONTAINER,
    imageUri: input.imageRef,
    command: input.command.split(/\s+/).filter(Boolean),
    executionRoleArn: oneOffExecRoleArn(config.accountId),
    cpu: CPU_UNITS,
    memoryMb: MEMORY_MB,
  });
  try {
    run.running = await run.api.runTask({
      cluster: SERVERLESS_ONEOFF_CLUSTER,
      taskDefinitionArn,
      containerName: SERVERLESS_ONEOFF_CONTAINER,
      network,
      variables: Object.fromEntries(input.env.map(({ name, value }) => [name, value])),
    });
    if (!run.running) throw new ReleaseCommandNotStartedError(TARGET, 'never_started');
    return await settle(run, run.running, input.timeoutSeconds * 1000);
  } finally {
    await tearDown(run, taskDefinitionArn);
  }
}

/** Wait for the task and turn how it ended into a result. */
async function settle(run: Run, taskArn: string, timeoutMs: number): Promise<ReleaseCommandResult> {
  const stopped = await waitForStop(run, taskArn, run.now() + timeoutMs);
  if (stopped) {
    if (stopped.exitCode === null) throw new ReleaseCommandNotStartedError(TARGET, 'never_started');
    return { exitCode: stopped.exitCode, timedOut: false };
  }
  await run.api.stopTask(SERVERLESS_ONEOFF_CLUSTER, taskArn);
  await waitForStop(run, taskArn, run.now() + STOP_WAIT_MS);
  // Stopped once and waited for: a task still draining is ECS's to end.
  run.running = null;
  return { exitCode: null, timedOut: true };
}

/** The task's exit once it reads `STOPPED`, or null when `deadline` came first. */
async function waitForStop(
  run: Run,
  taskArn: string,
  deadline: number,
): Promise<{ exitCode: number | null } | null> {
  for (;;) {
    const task = await run.api.describeTask(
      SERVERLESS_ONEOFF_CLUSTER,
      taskArn,
      SERVERLESS_ONEOFF_CONTAINER,
    );
    if (task?.status === 'STOPPED') {
      run.running = null;
      return { exitCode: task.exitCode };
    }
    if (run.now() >= deadline) return null;
    await run.sleep(POLL_MS);
  }
}

/** Best effort, so a teardown refusal never hides how the command ended. */
async function tearDown(run: Run, taskDefinitionArn: string): Promise<void> {
  const { api, running } = run;
  if (running) await api.stopTask(SERVERLESS_ONEOFF_CLUSTER, running).catch(() => undefined);
  await api.deregisterTaskDefinition(taskDefinitionArn).catch(() => undefined);
}
