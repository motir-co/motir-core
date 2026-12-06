/**
 * `pnpm deploy:aws --digest sha256:<64 hex> --commit <40 hex> [--timeout-minutes 20] [--no-roll]`
 * (Story MOTIR-9709 · MOTIR-9927) — deploy an image CI has already pushed to ECR
 * onto core's Fargate services, in the one order that is safe:
 *
 *   1. verify the digest, and that ECR holds the image tagged with `--commit`
 *      — the release's full commit SHA, which the Services page reads back from
 *      the running image (MOTIR-11112). A digest that carries no such tag, the
 *      untagged platform child of the pushed index (MOTIR-11274), is refused
 *      before anything changes;
 *   2. find the cluster's services that run the core image, and refuse before
 *      anything changes when none does or one runs a breach revision
 *      (MOTIR-10093) — a breach run holds that service;
 *   3. run the migrate task from it once; only exit 0 continues;
 *   3b. when a core service placed on the warm ECS hosts (today the relay) runs
 *      another image, send motir-infra's pull document once to those hosts with
 *      the new image, and once the roll below has ended, whatever its result,
 *      read and log each host's outcome (MOTIR-12577, `warmHostPull.ts`) — best
 *      effort: nothing in it changes the deploy's result;
 *   4. wait for a motir-infra update of the services stack that began during the
 *      migrate to finish (MOTIR-11235, `stackWait.ts`); then, with `--pins <dir>`,
 *      write each image pin into its secret (MOTIR-10883, `imagePins.ts`), so
 *      the tasks the roll starts read the new value;
 *   5. roll the services onto it and wait for every PRIMARY deployment to complete,
 *      each cloned from the newest revision motir-infra's CloudFormation
 *      registered (`infraBaseline.ts`), so an infra update the deploy overlapped
 *      is kept and the image is the only field it changes (MOTIR-11235);
 *   6. on a failure or a timeout, put each back on the revision it was cloned from,
 *      except a service another deployer moved meanwhile (MOTIR-10117), which
 *      stays where that deployer put it, and put each pin back as it was;
 *   7. only then record the digest in `/<prefix>/core/image-digest`, which the
 *      next motir-infra deploy builds the services from.
 *
 * `--no-roll` runs 1, 3 and 7 only: the first deploy, before the services exist.
 *
 * It reads `AWS_REGION` and `AWS_DEPLOY_NAME_PREFIX` and nothing else from the
 * environment; the deploy role's credentials reach the SDK through its default
 * chain. It prints one JSON line to stdout and its progress to stderr.
 *
 * Exit codes: 0 when the digest is recorded, 1 otherwise.
 */
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { awsSdkPorts, type DeployAws } from './ports';
import { runMigrate, type DeployLog, type DeployTarget, type MigrateResult } from './migrateRun';
import {
  findCoreServices,
  rollBack,
  rollServices,
  type CoreService,
  type RollRecord,
  type RolledService,
} from './rollingDeploy';
import { servicesStackName, waitForServicesStack } from './stackWait';
import { ecrRepositoryName, imageRepository } from './taskDefinitions';
import { applyPins, readImagePins, restorePins, type AppliedPin, type ImagePin } from './imagePins';
import { reportWarmHostPull, sendWarmHostPull } from './warmHostPull';

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;

export const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
/** A full git commit SHA, the tag CI pushes the image under. */
export const COMMIT_PATTERN = /^[a-f0-9]{40}$/;
const DEFAULT_TIMEOUT_MINUTES = 20;

export const USAGE =
  'usage: deploy:aws --digest sha256:<64 hex> --commit <40 hex> [--timeout-minutes <n>] [--no-roll] [--pins <dir>]' +
  ' (env: AWS_REGION, AWS_DEPLOY_NAME_PREFIX)';

/** The parameter names motir-infra's `lib/config/core-deploy.ts` and `fargate-service.ts` use. */
export const deployTargetParameterName = (prefix: string) => `/${prefix}/core/deploy-target`;
export const imageDigestParameterName = (prefix: string) => `/${prefix}/core/image-digest`;

export interface DeployIo {
  out(line: string): void;
  err(line: string): void;
}

export interface DeployOptions {
  digest: string;
  /** The release's full commit SHA; the image must carry it as an ECR tag. */
  commit: string;
  timeoutMs: number;
  noRoll: boolean;
  namePrefix: string;
  /** The image pins to write before the roll; none without `--pins`. */
  pins: readonly ImagePin[];
}

export interface DeployResult {
  digest: string;
  migrate: { taskArn: string | null; exitCode: number | null } | null;
  services: RolledService[];
  pins: AppliedPin[];
  recorded: boolean;
}

/** Parse the flags; `null` on anything malformed. */
export function parseDeployArgs(argv: string[]) {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        digest: { type: 'string' },
        commit: { type: 'string' },
        'timeout-minutes': { type: 'string' },
        'no-roll': { type: 'boolean' },
        pins: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    });
    const minutes = Number(values['timeout-minutes'] ?? DEFAULT_TIMEOUT_MINUTES);
    if (!values.digest || !values.commit || !Number.isInteger(minutes) || minutes <= 0) {
      return null;
    }
    return {
      digest: values.digest,
      commit: values.commit,
      timeoutMs: minutes * 60_000,
      noRoll: !!values['no-roll'],
      pinsDir: values.pins ?? null,
    };
  } catch {
    return null;
  }
}

/** Read and check the deploy-target parameter. */
async function readTarget(aws: DeployAws, prefix: string): Promise<DeployTarget> {
  const name = deployTargetParameterName(prefix);
  const raw = await aws.getParameter(name);
  if (!raw) throw new Error(`${name} is empty`);
  const target = JSON.parse(raw) as Partial<DeployTarget>;
  for (const key of ['cluster', 'migrateFamily', 'migrateContainer', 'region'] as const) {
    if (typeof target[key] !== 'string' || !target[key]) throw new Error(`${name} has no ${key}`);
  }
  if (!Array.isArray(target.subnets) || !Array.isArray(target.securityGroups)) {
    throw new Error(`${name} has no subnets or securityGroups`);
  }
  return target as DeployTarget;
}

/**
 * Step 1: the core repository, read from the migrate task, and the image's
 * presence under the release's commit tag. ⚠️ The tag is the only place the
 * Services page learns which commit a service runs (MOTIR-11112), and with the
 * docker loader `build-push-action`'s `digest` output is the untagged amd64
 * child of the index it tags (MOTIR-11274) — so presence alone is not enough.
 */
async function verifyImage(aws: DeployAws, target: DeployTarget, digest: string, commit: string) {
  const migrate = await aws.describeTaskDefinition(target.migrateFamily);
  const image = migrate.containerDefinitions?.find(
    (c) => c.name === target.migrateContainer,
  )?.image;
  if (!image) throw new Error(`${target.migrateFamily} has no ${target.migrateContainer} image`);
  const repository = imageRepository(image);
  const tags = await aws.imageTags(ecrRepositoryName(repository), digest);
  if (tags === null) throw new Error(`${repository} has no image ${digest}`);
  if (!tags.includes(commit)) {
    const held = tags.length ? `its tags are ${tags.join(', ')}` : 'it has no tags';
    throw new Error(
      `${repository}@${digest} is not tagged ${commit} (${held}); ` +
        `deploy the digest ECR tags with the release commit`,
    );
  }
  return repository;
}

/**
 * Step 7, and the only write of the digest. Reached only from `deploy` after
 * the migrate task exited 0 and every rolled service completed.
 */
async function recordDigest(aws: DeployAws, prefix: string, digest: string): Promise<true> {
  await aws.putParameter(imageDigestParameterName(prefix), digest);
  return true;
}

/** Steps 4 to 6; `null` on success, else why the roll failed. */
async function roll(
  aws: DeployAws,
  target: DeployTarget,
  services: CoreService[],
  image: string,
  options: DeployOptions,
  result: DeployResult,
  log: DeployLog,
): Promise<string | null> {
  // A stack update that began during the migrate is let finish first (MOTIR-11235).
  const stack = servicesStackName(options.namePrefix);
  await waitForServicesStack(aws, stack, options.timeoutMs, log);
  const pinned = await applyPins(aws, options.namePrefix, options.pins, log);
  result.pins = pinned.applied;
  const updated = new Map<string, RollRecord>();
  try {
    const rolled = await rollServices(
      aws,
      target.cluster,
      services,
      image,
      options.timeoutMs,
      log,
      updated,
    );
    result.services = rolled.services;
    if (rolled.ok) return null;
  } catch (err) {
    log(`roll: ${err instanceof Error ? err.message : 'failed'}`);
  }
  // The pins go back FIRST: a task reads a secret only when it starts, and the
  // rollback starts tasks. restorePins never throws, so the rollback always runs.
  await restorePins(aws, options.namePrefix, pinned.applied, pinned.previous, log);
  await rollBack(aws, target.cluster, services, updated, log);
  const superseded = result.services.filter((s) => s.rolloutState === 'SUPERSEDED');
  if (superseded.length > 0) {
    const names = superseded.map((s) => s.name).join(', ');
    return (
      `the roll was superseded: another deployer moved ${names} to a revision of its own ` +
      'while this deploy waited, and it was left there; every other service is back on its ' +
      'previous revision. Re-run the deploy once the other deploy has finished'
    );
  }
  return 'the roll did not complete; every service is back on its previous revision';
}

/** Steps 1 to 7 against `aws`. Fills `result` as it goes; throws on an AWS error. */
async function deploy(
  aws: DeployAws,
  options: DeployOptions,
  result: DeployResult,
  log: DeployLog,
): Promise<string | null> {
  const target = await readTarget(aws, options.namePrefix);
  const repository = await verifyImage(aws, target, options.digest, options.commit);
  const image = `${repository}@${options.digest}`;
  // Read before anything changes: a refusal here leaves the database unmigrated.
  const services = options.noRoll ? [] : await findCoreServices(aws, target.cluster, repository);
  if (!options.noRoll && services.length === 0) {
    return `no service in cluster ${target.cluster} runs ${repository}; pass --no-roll for the first deploy`;
  }
  log(`deploy: ${image} to ${target.cluster}`);
  const migrate: MigrateResult = await runMigrate(aws, target, image, options.timeoutMs, log);
  result.migrate = { taskArn: migrate.taskArn, exitCode: migrate.exitCode };
  if (!migrate.ok) return `migrate ${migrate.reason}; no service changed`;
  if (!options.noRoll) {
    const pull = await sendWarmHostPull(aws, target, services, image, log);
    let failure: string | null;
    try {
      failure = await roll(aws, target, services, image, options, result, log);
    } finally {
      await reportWarmHostPull(aws, pull, log);
    }
    if (failure) return failure;
  }
  result.recorded = await recordDigest(aws, options.namePrefix, options.digest);
  return null;
}

/** Run a deploy and print its one JSON line. */
export async function runDeploy(
  options: DeployOptions,
  aws: DeployAws,
  io: DeployIo,
): Promise<number> {
  const result: DeployResult = {
    digest: options.digest,
    migrate: null,
    services: [],
    pins: [],
    recorded: false,
  };
  let failure: string | null;
  try {
    failure = await deploy(aws, options, result, io.err);
  } catch (err) {
    failure = err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error';
  }
  if (failure) io.err(`error: ${failure}`);
  io.out(JSON.stringify(result));
  return failure ? EXIT_ERROR : EXIT_OK;
}

/** The entry: flags and environment in, ports wired, exit code out. */
export async function main(
  argv: string[],
  env: Readonly<Record<string, string | undefined>>,
  io: DeployIo,
  ports: (region: string) => DeployAws = awsSdkPorts,
): Promise<number> {
  const parsed = parseDeployArgs(argv);
  const region = env.AWS_REGION;
  const namePrefix = env.AWS_DEPLOY_NAME_PREFIX;
  if (!parsed || !region || !namePrefix) {
    io.err(USAGE);
    return EXIT_ERROR;
  }
  if (!DIGEST_PATTERN.test(parsed.digest)) {
    io.err(`error: --digest must match ${DIGEST_PATTERN.source}`);
    return EXIT_ERROR;
  }
  if (!COMMIT_PATTERN.test(parsed.commit)) {
    io.err(`error: --commit must match ${COMMIT_PATTERN.source}`);
    return EXIT_ERROR;
  }
  const { pinsDir, ...rest } = parsed;
  let pins: ImagePin[] = [];
  try {
    if (pinsDir) pins = readImagePins(pinsDir);
  } catch (err) {
    io.err(`error: --pins ${pinsDir}: ${err instanceof Error ? err.message : 'unreadable'}`);
    return EXIT_ERROR;
  }
  return runDeploy({ ...rest, namePrefix, pins }, ports(region), io);
}

/** Where the entry writes: the JSON line to stdout, progress to stderr. */
export const processIo: DeployIo = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

/** Run as a script: the process's flags and environment in, its exit code out. */
export async function entry(
  argv: string[],
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<void> {
  exit(await main(argv, process.env, processIo));
}

const isEntry =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntry) void entry(process.argv.slice(2));
