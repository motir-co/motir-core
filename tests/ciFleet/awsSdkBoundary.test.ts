import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { stripComments } from '../helpers/importGraph';

// THE AWS SDK BOUNDARY (Story MOTIR-9270 · MOTIR-9280). The fleet's AWS
// adapter is the one place the fleet speaks to AWS: every `@aws-sdk/*` import
// under the scanned roots is a file under `packages/orchestrator/src/adapters/aws/`,
// and that directory reads no environment — its caller hands credentials in.
//
// It scans SOURCE with its own walk, the same shape as
// `orchestratorPortBoundary.test.ts` beside it, and for the same reason: the
// guard's reach is the whole of `lib/` and `app/`, because a boundary narrowed to
// the directory it protects is one you evade by moving a file.

const ROOT = process.cwd();
const ADAPTER_DIR = join('packages', 'orchestrator', 'src', 'adapters', 'aws');
const SCANNED_ROOTS = [join('packages', 'orchestrator', 'src'), 'lib', 'app'];

/**
 * The registered exceptions, each scoped to one directory AND to the modules it
 * was argued for. `lib/blob/` is the attachment store's S3 port (object storage,
 * not the fleet): it boots nothing and imports nothing from `@motir/orchestrator`.
 * Any other `@aws-sdk/*` module there still fails.
 */
const BLOB_STORE = {
  dir: join('lib', 'blob'),
  // `lib-storage` is the S3 multipart `Upload` a streamed private upload uses
  // (MOTIR-12134: a database export, never buffered whole) — S3 still.
  modules: new Set(['@aws-sdk/client-s3', '@aws-sdk/s3-request-presigner', '@aws-sdk/lib-storage']),
};

/**
 * The SERVERLESS hosting adapter (Story MOTIR-9793 · MOTIR-9972): Lambda with
 * function URLs in Motir's own `motir-hosting-serverless` account — the hosting
 * deploy port, not the fleet. Only its client module imports the SDK, and only
 * the services it deploys to and the STS client it assumes its one role with.
 * It reads its role and region from the environment like the Fly hosting
 * adapter, so the no-environment case below still covers only `adapters/aws/`.
 * IAM is imported by `roleConvergence.ts` alone (MOTIR-11921): the operator
 * converge of the account's roles, run as the account's administrator —
 * never by the deploy path, whose scoped role holds no IAM action.
 */
const SERVERLESS_HOSTING = {
  dir: join('packages', 'orchestrator', 'src', 'adapters', 'serverless'),
  modules: new Set([
    '@aws-sdk/client-lambda',
    '@aws-sdk/client-ecr',
    '@aws-sdk/client-secrets-manager',
    '@aws-sdk/client-cloudwatch',
    '@aws-sdk/client-cloudwatch-logs',
    '@aws-sdk/client-sts',
    '@aws-sdk/client-iam',
    // One command of a release image, run as an ECS task on the account's default
    // network (MOTIR-13496).
    '@aws-sdk/client-ecs',
    '@aws-sdk/client-ec2',
  ]),
};

/**
 * The Amazon SES email transport (MOTIR-10565): `lib/email.ts`'s `ses` arm
 * reaches SES through `lib/ses/sesClient.ts` and nothing else, so the SDK stays
 * out of the provider logic and the provider logic stays testable offline.
 */
const EMAIL_TRANSPORT = {
  dir: join('lib', 'ses'),
  modules: new Set(['@aws-sdk/client-sesv2']),
};

/**
 * The console's Services page (MOTIR-10890) reads ECS and the Fargate vCPU quota
 * in core's OWN account — the web task's role, not a pool account the
 * orchestrator's adapters assume into. It reaches both through
 * `lib/awsServices/ecsServicesReader.ts` and nothing else, the `lib/ses` shape:
 * the service judging what it read sees plain objects and is tested offline. The
 * Fleet status page's EC2 vCPU quota read (MOTIR-10887) is the same kind of read
 * and lives beside it, in `lib/awsServices/ec2VcpuQuotaReader.ts`, as does its
 * indexer image read of core's own ECR repository (MOTIR-10986),
 * `lib/awsServices/ecrImagesReader.ts`. (The index-fleet preflight's ECR login,
 * `ecrRegistryCredential.ts`, left with the index fleet in MOTIR-12037.)
 */
const SERVICES_READ = {
  dir: join('lib', 'awsServices'),
  modules: new Set([
    '@aws-sdk/client-ecs',
    '@aws-sdk/client-service-quotas',
    '@aws-sdk/client-ecr',
  ]),
};

/**
 * The Hosting card's deployment-status adapter (MOTIR-10952) describes core's
 * OWN ECS services over the web task's role — the port's adapter directory,
 * behind `lib/deployment/providers.ts`, the shape the Fly adapter it replaced
 * had. It sends DescribeServices and nothing else, and the service judging the
 * reading sees only the port's neutral `DeploymentStatus`.
 */
const DEPLOYMENT_STATUS = {
  dir: join('lib', 'deployment', 'adapters', 'ecs'),
  modules: new Set(['@aws-sdk/client-ecs']),
};

/**
 * The console's Costs page (MOTIR-11712) shows Motir's AWS bill, which only Cost
 * Explorer in the MANAGEMENT account sees whole. The fetch job and the backfill
 * reach it through `lib/awsCost/costExplorerReader.ts` and nothing else — an STS
 * AssumeRole into the management account's read-only role, then
 * GetCostAndUsage — so the service storing what it read sees plain lines and is
 * tested offline, the `lib/ses` shape.
 */
const COST_READ = {
  dir: join('lib', 'awsCost'),
  modules: new Set(['@aws-sdk/client-cost-explorer', '@aws-sdk/client-sts']),
};

/**
 * The terminal relay's own deployment read (MOTIR-12649): the relay holds its
 * ECS task's scale-in protection while a terminal is open and lets it go once a
 * newer deployment of its service replaced the task, which it reads with
 * DescribeTasks on its own task and DescribeServices on its own service through
 * `lib/agentTerminal/relay/ecs/ecsTaskReplacement.ts` and nothing else, the
 * `lib/ses` shape: the logic deciding it sees plain rows and is tested offline.
 */
const RELAY_DEPLOYMENT_READ = {
  dir: join('lib', 'agentTerminal', 'relay', 'ecs'),
  modules: new Set(['@aws-sdk/client-ecs']),
};

const EXCEPTIONS = [
  BLOB_STORE,
  SERVERLESS_HOSTING,
  EMAIL_TRANSPORT,
  SERVICES_READ,
  DEPLOYMENT_STATUS,
  COST_READ,
  RELAY_DEPLOYMENT_READ,
];

const SDK_IMPORT =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*|^\s*import\s+)['"](@aws-sdk\/[^'"]+)['"]/gm;

function walk(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(join(ROOT, dir));
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry);
    if (entry === 'node_modules' || entry === 'dist') return [];
    if (statSync(join(ROOT, path)).isDirectory()) return walk(path);
    return /\.tsx?$/.test(entry) && !/\.d\.ts$/.test(entry) ? [path] : [];
  });
}

const within = (file: string, dir: string) => file.startsWith(dir + sep);
const read = (file: string) => stripComments(readFileSync(join(ROOT, file), 'utf8'));
const FILES = SCANNED_ROOTS.flatMap(walk);

function sdkImportsOf(file: string): string[] {
  return [...read(file).matchAll(SDK_IMPORT)].map((match) => match[1]!);
}

describe('the AWS SDK boundary (MOTIR-9280)', () => {
  it('scans the roots at all — the walk is not vacuous', () => {
    expect(FILES.some((file) => within(file, ADAPTER_DIR))).toBe(true);
    expect(FILES.some((file) => within(file, 'lib'))).toBe(true);
    expect(FILES.some((file) => within(file, 'app'))).toBe(true);
    // The adapter itself imports the SDK, so a pattern that matched nothing
    // would fail here rather than pass below.
    expect(FILES.filter((file) => within(file, ADAPTER_DIR)).flatMap(sdkImportsOf)).toEqual(
      expect.arrayContaining(['@aws-sdk/client-ec2', '@aws-sdk/client-organizations']),
    );
  });

  it('covers the tenant adapter and the hosting composition root', () => {
    expect(FILES).toEqual(
      expect.arrayContaining([
        join(ADAPTER_DIR, 'tenant', 'hostingAdapter.ts'),
        join(ADAPTER_DIR, 'tenant', 'sdk.ts'),
        join('lib', 'orchestrator', 'hosting.ts'),
      ]),
    );
  });

  it('every @aws-sdk/* import is under packages/orchestrator/src/adapters/aws/', () => {
    const leaks = FILES.filter((file) => !within(file, ADAPTER_DIR)).flatMap((file) =>
      sdkImportsOf(file)
        .filter(
          (module) => !EXCEPTIONS.some((ex) => within(file, ex.dir) && ex.modules.has(module)),
        )
        .map((module) => `${relative(ROOT, join(ROOT, file))}: ${module}`),
    );
    expect(leaks).toEqual([]);
  });

  it('the adapter reads no environment', () => {
    const readers = FILES.filter(
      // Raw text, comments included: the package's own guard reads it the same way.
      (file) =>
        within(file, ADAPTER_DIR) &&
        /process\s*\.\s*env/.test(readFileSync(join(ROOT, file), 'utf8')),
    );
    expect(readers).toEqual([]);
  });

  it('the @motir/orchestrator barrel exports no AWS SDK name, type or value', () => {
    const entry = join(ROOT, 'packages', 'orchestrator', 'src', 'index.ts');
    const config = ts.getParsedCommandLineOfConfigFile(
      join(ROOT, 'packages', 'orchestrator', 'tsconfig.json'),
      {},
      { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined },
    );
    const program = ts.createProgram([entry], { ...config?.options, noEmit: true });
    const checker = program.getTypeChecker();
    const fromSdk = (file: string) => /node_modules[\\/](?:@aws-sdk|@smithy)[\\/]/.test(file);
    // The SDK's declarations are in the program, so a leak would be seen.
    expect(program.getSourceFiles().some((file) => fromSdk(file.fileName))).toBe(true);

    const barrel = checker.getSymbolAtLocation(program.getSourceFile(entry)!)!;
    const exported = checker.getExportsOfModule(barrel);
    expect(exported.map((symbol) => symbol.name)).toEqual(
      expect.arrayContaining(['createAwsHostingDeployPort', 'createSigV4Fetch', 'TenantClients']),
    );
    const leaks = exported
      .filter((symbol) => {
        const target =
          symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
        return (target.declarations ?? []).some((d) => fromSdk(d.getSourceFile().fileName));
      })
      .map((symbol) => symbol.name);
    expect(leaks).toEqual([]);
  }, 120_000);
});
