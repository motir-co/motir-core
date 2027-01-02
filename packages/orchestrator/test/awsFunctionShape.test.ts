import * as crypto from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AWS_FUNCTION_DEPLOY_ACTIONS,
  AwsTenantApiError,
  FUNCTION_TEMPLATE_VARIABLES,
  ReleaseTemplateMarkerMissingError,
  FunctionUsageReadError,
  LAMBDA_ENVIRONMENT_LIMIT_BYTES,
  LIVE_ALIAS,
  NoPreviousFunctionVersionError,
  RELEASE_VARIABLES_MARKER,
  ReleaseVariableInvalidError,
  StackFailedError,
  createFakeTenantClients,
  createStackRunner,
  createTenantClients,
  deployFunctionRelease,
  deriveOriginSecret,
  describeFunctionRelease,
  FakeStackResourceFailure,
  FunctionAliasSettleFailedError,
  FunctionAliasSettleTimeoutError,
  createFakeTenantCloudFormation,
  frontDoorDefinition,
  destroyFunctionRelease,
  frontDoorRevision,
  functionComputeUsage,
  functionReleaseNames,
  functionUpstream,
  functionUsageSince,
  ORIGIN_SECRET_HEADER,
  previousFunctionVersion,
  releasedFunctionVersions,
  readTenantStackTemplate,
  releaseConfigHash,
  renderFunctionTemplate,
  rollbackFunctionRelease,
  sdkTenantCloudFormation,
  sdkTenantCloudWatch,
  sdkTenantLambda,
  sdkTenantSecretsManager,
  splitReleaseVariables,
  type AwsSdkClient,
  type DeployFunctionReleaseInput,
  type HostingEnvironment,
  type ReleaseEnvVar,
  type TenantAccountContext,
  type TenantSdkService,
} from '../src/index';

// THE FUNCTION SHAPE (MOTIR-10008), against the seam's fakes: CloudFormation,
// Lambda, CloudWatch and Secrets Manager in memory, each able to fail at the
// Nth call. The fake Lambda is driven by the fake release stack, so a version is
// published exactly when the stack would publish one.

const ORG = 'cmorg1';
const RID = 'cmrepo1';
const PRODUCTION: HostingEnvironment = { kind: 'production' };
const PREVIEW: HostingEnvironment = { kind: 'preview', pullRequest: 7 };
const STACK = 'motir-release-mh-cmrepo1';
const FORWARDER = 'arn:aws:iam::576360162297:role/motir-forwarder';
const IMAGE_A = '210987654321.dkr.ecr.us-east-1.amazonaws.com/mh/cmrepo1/production@sha256:aaa';
const IMAGE_B = '210987654321.dkr.ecr.us-east-1.amazonaws.com/mh/cmrepo1/production@sha256:bbb';
const DATABASE_ARN =
  'arn:aws:secretsmanager:us-east-1:210987654321:secret:motir/cmrepo1/production/database-g1';
const SECRET_VALUE = 'sk_live_do_not_leak_4242';
const KEY = 'origin-key-do-not-leak';
const noSleep = async () => undefined;

function account(start = new Date('2026-10-01T00:00:00Z')) {
  const clock = { now: start };
  const clients = createFakeTenantClients({ now: () => clock.now });
  clients.cloudformation.pollsToSettle = 0;
  const runner = createStackRunner(clients.cloudformation, { sleep: noSleep });
  const context: TenantAccountContext = { organizationId: ORG, clients, runner };
  return { context, clock, ...clients };
}
type Account = ReturnType<typeof account>;

function input(
  a: Account,
  overrides: Partial<DeployFunctionReleaseInput> = {},
): DeployFunctionReleaseInput {
  return {
    account: a.context,
    repositoryId: RID,
    environment: PRODUCTION,
    imageUri: IMAGE_A,
    idle: { mode: 'suspend', idleSeconds: 300 },
    runtime: { port: 3000, healthCheck: { path: '/healthz' } },
    env: [
      { name: 'NODE_ENV', value: 'production', secret: false },
      { name: 'STRIPE_KEY', value: SECRET_VALUE, secret: true },
    ],
    network: { privateSubnetIds: ['subnet-a', 'subnet-b'], appSecurityGroupId: 'sg-app' },
    invokePrincipalArn: FORWARDER,
    originSecretKey: KEY,
    database: { secretArn: DATABASE_ARN, variable: 'DATABASE_URL' },
    ...overrides,
  };
}

const target = (a: Account, environment: HostingEnvironment = PRODUCTION) => ({
  account: a.context,
  repositoryId: RID,
  environment,
});
const stackWrites = (a: Account) =>
  a.cloudformation.calls.filter((c) => /^(create|update)Stack:/.test(c));

describe('deployFunctionRelease', () => {
  it('applies function-release.yaml under the README stack name, tagged, and returns the front door URL', async () => {
    const a = account();
    const release = await deployFunctionRelease(input(a));
    const fn = a.lambda.functions.get('mh-cmrepo1')!;

    expect(release).toEqual({
      appRef: 'mh-cmrepo1',
      stackName: STACK,
      releaseId: '1',
      upstreamAddress: fn.frontDoorUrl,
      liveVersion: '1',
      previousVersion: null,
    });
    expect(release.upstreamAddress).toMatch(
      /^https:\/\/[a-f0-9]+\.lambda-url\.us-east-1\.on\.aws\/$/,
    );
    const stack = a.cloudformation.stacks.get(STACK)!;
    expect(stack.tags).toEqual({ 'motir:organization': ORG, 'motir:repository': RID });
    expect(stack.parameters).toMatchObject({
      OrganizationId: ORG,
      RepositoryId: RID,
      AppRef: 'mh-cmrepo1',
      Environment: 'production',
      ImageUri: IMAGE_A,
      IdlePolicy: 'suspend',
      Port: '3000',
      HealthCheckPath: '/healthz',
      PrivateSubnetIds: 'subnet-a,subnet-b',
      AppSecurityGroupId: 'sg-app',
      DatabaseSecretArn: DATABASE_ARN,
      InvokePrincipalArn: FORWARDER,
      // The front door admits exactly the secret every forwarder derives.
      OriginSecret: deriveOriginSecret(KEY, 'mh-cmrepo1'),
    });
    expect(stack.parameters['ConfigHash']).toMatch(/^[a-f0-9]{64}$/);
    expect(stack.parameters['FrontDoorRevision']).toBe(
      frontDoorRevision(deriveOriginSecret(KEY, 'mh-cmrepo1'), stack.templateBody, 'motir_edge'),
    );
    // The template it applied: an x86_64 image function of 1,769 MB in the VPC,
    // the Web Adapter's port and readiness path from the parameters.
    const body = stack.templateBody;
    expect(body).toContain('PackageType: Image');
    expect(body).toContain('Architectures: [x86_64]');
    expect(body).toContain('MemorySize: 1769');
    expect(body).toMatch(/SubnetIds: !Ref PrivateSubnetIds/);
    expect(body).toMatch(/- !Ref AppSecurityGroupId/);
    expect(body).toMatch(/AWS_LWA_PORT: !Ref Port/);
    expect(body).toMatch(/AWS_LWA_READINESS_CHECK_PATH: !Ref HealthCheckPath/);
    expect(body).not.toContain(RELEASE_VARIABLES_MARKER);
    expect(a.lambda.functions.size).toBe(1);
    expect(fn.alias).toBe('1');
  });

  it('names a preview function mh-<rid>-pr<n>', async () => {
    const a = account();
    const release = await deployFunctionRelease(input(a, { environment: PREVIEW }));
    expect(release.appRef).toBe('mh-cmrepo1-pr7');
    expect(release.stackName).toBe('motir-release-mh-cmrepo1-pr7');
    expect(a.cloudformation.stacks.get(release.stackName)!.parameters['Environment']).toBe(
      'preview',
    );
    expect(functionReleaseNames(RID, PREVIEW)).toEqual({
      appRef: 'mh-cmrepo1-pr7',
      stackName: 'motir-release-mh-cmrepo1-pr7',
    });
  });

  it('creates the stack unpublished first, then writes the secret, then publishes', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    const order = [...a.cloudformation.calls.filter((c) => /^(create|update)Stack/.test(c))].map(
      (c) => c.split(':')[0],
    );
    expect(order).toEqual(['createStack', 'updateStack']);
    const secretArn = a.cloudformation.stacks.get(STACK)!.outputs['EnvironmentSecretArn']!;
    const hash = a.cloudformation.stacks.get(STACK)!.parameters['ConfigHash']!;
    expect(a.secretsManager.versions.get(`${secretArn}@${hash}`)).toBe(
      JSON.stringify({ STRIPE_KEY: SECRET_VALUE }),
    );
  });

  it('is a no change when repeated with the same input: one stack, URL and version', async () => {
    const a = account();
    const first = await deployFunctionRelease(input(a));
    const writes = stackWrites(a).length;
    const second = await deployFunctionRelease(input(a));
    expect(second).toEqual(first);
    expect(stackWrites(a)).toHaveLength(writes);
    expect(a.lambda.functions.get('mh-cmrepo1')!.versions.size).toBe(1);
    expect(a.lambda.calls.filter((c) => c.startsWith('updateAlias'))).toEqual([]);
  });

  it('publishes a new version for a changed variable and keeps the old one', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    const changed = await deployFunctionRelease(
      input(a, { env: [{ name: 'NODE_ENV', value: 'staging', secret: false }] }),
    );
    expect(changed).toMatchObject({ liveVersion: '2', previousVersion: '1' });
  });

  it('recreates, on the next deploy, a create that rolled back', async () => {
    const a = account();
    a.cloudformation.failNextCreate(STACK);
    await expect(deployFunctionRelease(input(a))).rejects.toBeInstanceOf(StackFailedError);
    expect((await deployFunctionRelease(input(a))).liveVersion).toBe('1');
    expect(a.cloudformation.calls.filter((c) => c.startsWith('createStack'))).toHaveLength(2);
    expect(a.cloudformation.stacks.size).toBe(1);
  });

  it('throws the seam’s StackFailedError when the publish fails', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    a.cloudformation.setStatus(STACK, 'UPDATE_FAILED');
    await expect(deployFunctionRelease(input(a, { imageUri: IMAGE_B }))).rejects.toBeInstanceOf(
      StackFailedError,
    );
  });

  type Op = { service: 'cloudformation' | 'lambda' | 'secretsManager'; op: string };
  const OPS: Op[] = [
    { service: 'cloudformation', op: 'describeStack' },
    { service: 'cloudformation', op: 'getTemplateBody' },
    { service: 'cloudformation', op: 'createStack' },
    { service: 'cloudformation', op: 'updateStack' },
    { service: 'secretsManager', op: 'putSecretValue' },
    { service: 'lambda', op: 'getAlias' },
    { service: 'lambda', op: 'updateAlias' },
    { service: 'lambda', op: 'listVersions' },
  ];
  const callsOf = (a: Account, { service, op }: Op) =>
    service === 'secretsManager'
      ? a.secretsManager.calls.filter((c) => c.startsWith(`${op}:`)).length
      : a[service].calls.filter((c) => c.startsWith(`${op}:`)).length;
  const failAt = (a: Account, { service, op }: Op, n: number, when: 'before' | 'after') =>
    (a[service] as unknown as { failAt: (o: string, n: number, w: string) => void }).failAt(
      op,
      n,
      when,
    );

  /** Each scenario: what runs before (uncut), then the deploy that is cut off. */
  const SCENARIOS: Array<{
    name: string;
    before: (a: Account) => Promise<unknown>;
    image: string;
  }> = [
    { name: 'a first deploy', before: async () => undefined, image: IMAGE_A },
    {
      name: 'a second image',
      before: (a) => deployFunctionRelease(input(a)),
      image: IMAGE_B,
    },
    {
      name: 'a deploy after a rollback',
      before: async (a) => {
        await deployFunctionRelease(input(a));
        await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
        await rollbackFunctionRelease(target(a));
      },
      image: IMAGE_B,
    },
  ];

  for (const scenario of SCENARIOS) {
    it(`replayed after a cut-off at every call of ${scenario.name}, ends as an uncut run`, async () => {
      const clean = account();
      await scenario.before(clean);
      const baseline = OPS.map((op) => callsOf(clean, op));
      const expected = await deployFunctionRelease(input(clean, { imageUri: scenario.image }));
      const counts = OPS.map((op, i) => callsOf(clean, op) - baseline[i]!);
      expect(counts.reduce((x, y) => x + y)).toBeGreaterThan(4);

      let cuts = 0;
      for (const [i, op] of OPS.entries()) {
        for (let n = 1; n <= counts[i]!; n += 1) {
          for (const when of ['before', 'after'] as const) {
            const a = account();
            await scenario.before(a);
            failAt(a, op, n, when);
            await expect(
              deployFunctionRelease(input(a, { imageUri: scenario.image })),
            ).rejects.toThrow();
            cuts += 1;
            const replayed = await deployFunctionRelease(input(a, { imageUri: scenario.image }));
            const label = `${op.op} #${n} ${when}`;
            expect(replayed, label).toEqual(expected);
            expect(a.cloudformation.stacks.size, label).toBe(1);
            const fn = a.lambda.functions.get('mh-cmrepo1')!;
            expect(fn.alias, label).toBe(expected.liveVersion);
            expect(fn.versions.size, label).toBe(
              clean.lambda.functions.get('mh-cmrepo1')!.versions.size,
            );
          }
        }
      }
      expect(cuts).toBeGreaterThan(8);
    });
  }
});

describe('rollbackFunctionRelease', () => {
  it('points live back at the first version with no stack apply and no image', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    const second = await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    expect(second).toMatchObject({ liveVersion: '2', previousVersion: '1' });
    const fn = a.lambda.functions.get('mh-cmrepo1')!;
    expect([...fn.versions.keys()]).toEqual(['1', '2']);
    expect(fn.alias).toBe('2');

    const writes = stackWrites(a).length;
    const rolled = await rollbackFunctionRelease(target(a));
    expect(rolled).toEqual({
      appRef: 'mh-cmrepo1',
      stackName: STACK,
      releaseId: '1',
      upstreamAddress: second.upstreamAddress,
      liveVersion: '1',
      previousVersion: '2',
    });
    expect(stackWrites(a)).toHaveLength(writes);
    expect(fn.alias).toBe('1');
    expect(await describeFunctionRelease(target(a))).toEqual({
      state: 'healthy',
      releaseId: '1',
      previousReleaseId: '2',
      upstreamAddress: second.upstreamAddress,
      originCredential: 'origin_secret',
    });

    // Rolling back again restores the release the rollback replaced.
    expect((await rollbackFunctionRelease(target(a))).liveVersion).toBe('2');
  });

  it('a deploy of the image the stack holds is a no change and still moves live back', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    await rollbackFunctionRelease(target(a));
    const writes = stackWrites(a).length;
    const again = await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    expect(stackWrites(a)).toHaveLength(writes);
    expect(again).toMatchObject({ liveVersion: '2', previousVersion: '1' });
    expect(a.lambda.functions.get('mh-cmrepo1')!.alias).toBe('2');
    expect(a.lambda.calls.filter((c) => c.startsWith('updateAlias'))).toHaveLength(2);
  });

  it('throws a typed error with no previous version, or no release', async () => {
    const a = account();
    await expect(rollbackFunctionRelease(target(a))).rejects.toBeInstanceOf(
      NoPreviousFunctionVersionError,
    );
    await deployFunctionRelease(input(a));
    const err = await rollbackFunctionRelease(target(a)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoPreviousFunctionVersionError);
    expect(err).toMatchObject({
      code: 'AWS_NO_PREVIOUS_FUNCTION_VERSION',
      functionName: 'mh-cmrepo1',
    });
  });

  it('works out the previous version from the versions and live', () => {
    expect(previousFunctionVersion([], '1')).toBeNull();
    expect(previousFunctionVersion(['1'], null)).toBeNull();
    expect(previousFunctionVersion(['1'], '1')).toBeNull();
    expect(previousFunctionVersion(['1', '2', '3'], '3')).toBe('2');
    expect(previousFunctionVersion(['1', '3'], '3')).toBe('1');
    expect(previousFunctionVersion(['1', '2', '3'], '1')).toBe('3');
    expect(previousFunctionVersion(['$LATEST', '2', '10'], '10')).toBe('2');
  });
});

describe('describeFunctionRelease', () => {
  it('reports the front door and origin_secret; the function URL stays IAM-auth for the forwarder only', async () => {
    const a = account();
    const release = await deployFunctionRelease(input(a));
    expect(await describeFunctionRelease(target(a))).toEqual({
      state: 'healthy',
      releaseId: '1',
      previousReleaseId: null,
      upstreamAddress: release.upstreamAddress,
      originCredential: 'origin_secret',
    });
    expect(release.upstreamAddress).toBe(a.lambda.functions.get('mh-cmrepo1')!.frontDoorUrl);
    const template = readTenantStackTemplate('function-release.yaml');
    const url = template.slice(
      template.indexOf('  FunctionUrl:'),
      template.indexOf('  ForwarderInvoke:'),
    );
    expect(url).toContain('AuthType: AWS_IAM');
    expect(url).toContain('Qualifier: live');
    const invoke = template.slice(
      template.indexOf('  ForwarderInvoke:'),
      template.indexOf('  ForwarderInvokeFunction:'),
    );
    expect(invoke).toContain('Action: lambda:InvokeFunctionUrl');
    expect(invoke).toContain('FunctionUrlAuthType: AWS_IAM');
    expect(invoke).toContain('Principal: !Ref InvokePrincipalArn');
    // A URL created since October 2025 also needs lambda:InvokeFunction, held
    // only through the URL (MOTIR-10304).
    const invokeFunction = template.slice(
      template.indexOf('  ForwarderInvokeFunction:'),
      template.indexOf('  # THE FRONT DOOR'),
    );
    expect(invokeFunction).toContain('Condition: Published');
    expect(invokeFunction).toContain('Action: lambda:InvokeFunction\n');
    expect(invokeFunction).toContain('FunctionName: !Ref LiveAlias');
    expect(invokeFunction).toContain('InvokedViaFunctionUrl: true');
    expect(invokeFunction).toContain('Principal: !Ref InvokePrincipalArn');
    expect(a.cloudformation.stacks.get(STACK)!.parameters['InvokePrincipalArn']).toBe(FORWARDER);
  });

  it('draws its states from the port: deploying, healthy, unhealthy, destroyed', async () => {
    const a = account();
    expect(await describeFunctionRelease(target(a))).toEqual({
      state: 'destroyed',
      releaseId: null,
      previousReleaseId: null,
      upstreamAddress: null,
      originCredential: 'none',
    });
    await deployFunctionRelease(input(a));
    const states = async () => (await describeFunctionRelease(target(a))).state;

    a.lambda.setState('mh-cmrepo1', '1', 'pending');
    expect(await states()).toBe('deploying');
    a.lambda.setState('mh-cmrepo1', '1', 'inactive');
    expect(await states()).toBe('healthy');
    a.lambda.setState('mh-cmrepo1', '1', 'failed');
    expect(await states()).toBe('unhealthy');
    a.lambda.setState('mh-cmrepo1', '1', 'active');

    a.cloudformation.setStatus(STACK, 'UPDATE_IN_PROGRESS', 5, 'UPDATE_COMPLETE');
    expect(await states()).toBe('deploying');
    a.cloudformation.setStatus(STACK, 'UPDATE_ROLLBACK_FAILED');
    const failed = await describeFunctionRelease(target(a));
    expect(failed).toMatchObject({ state: 'unhealthy', releaseId: null });
    a.cloudformation.setStatus(STACK, 'DELETE_IN_PROGRESS', 5, 'DELETE_COMPLETE');
    expect(await states()).toBe('destroyed');

    // A stack that has not published yet.
    const b = account();
    b.cloudformation.failAt('updateStack', 1);
    await expect(deployFunctionRelease(input(b))).rejects.toThrow();
    expect(await describeFunctionRelease(target(b))).toEqual({
      state: 'deploying',
      releaseId: null,
      previousReleaseId: null,
      upstreamAddress: null,
      originCredential: 'none',
    });
  });

  it('falls back to the stack’s version when the alias cannot be found', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    a.lambda.functions.get('mh-cmrepo1')!.alias = null;
    expect((await describeFunctionRelease(target(a))).releaseId).toBe('1');
  });
});

describe('the front door (MOTIR-10129, to the decision MOTIR-10128)', () => {
  /** The handler exactly as the stack ships it: the template's inline
   *  `ZipFile`, which the runtime writes as index.js. */
  function frontDoorSource(): string {
    const lines = readTenantStackTemplate('function-release.yaml').split('\n');
    const at = lines.findIndex((line) => line.trim() === 'ZipFile: |');
    expect(at).toBeGreaterThan(0);
    const first = lines[at + 1]!;
    const indent = first.length - first.trimStart().length;
    const body: string[] = [];
    for (const line of lines.slice(at + 1)) {
      if (line.trim() !== '' && line.length - line.trimStart().length < indent) break;
      body.push(line.slice(indent));
    }
    return body.join('\n');
  }

  type Answer = { FunctionError?: string; Payload?: Uint8Array };
  type Handler = (event: Record<string, unknown>) => Promise<Record<string, unknown>>;

  /** Load the shipped handler with the Lambda SDK replaced by a recorder. */
  function loadFrontDoor(env: Record<string, string>, invoke: () => Promise<Answer>) {
    const sent: Array<{ FunctionName: string; Payload: string }> = [];
    const configs: unknown[] = [];
    const errors: unknown[][] = [];
    class LambdaClient {
      constructor(config: unknown) {
        configs.push(config);
      }
      async send(command: { input: { FunctionName: string; Payload: string } }) {
        sent.push(command.input);
        return invoke();
      }
    }
    class InvokeCommand {
      constructor(readonly input: unknown) {}
    }
    const modules: Record<string, unknown> = {
      'node:crypto': crypto,
      '@aws-sdk/client-lambda': { LambdaClient, InvokeCommand },
    };
    const cjs = { exports: {} as { handler?: Handler } };
    const load = new Function(
      'require',
      'exports',
      'module',
      'process',
      'Buffer',
      'console',
      frontDoorSource(),
    );
    load(
      (name: string) => {
        if (!(name in modules)) throw new Error(`the front door required ${name}`);
        return modules[name];
      },
      cjs.exports,
      cjs,
      { env },
      Buffer,
      { error: (...args: unknown[]) => errors.push(args) },
    );
    return { handler: cjs.exports.handler!, sent, configs, errors };
  }

  const APP = 'mh-cmrepo1';
  const ALIAS = 'arn:aws:lambda:us-east-1:210987654321:function:mh-cmrepo1:live';
  const SECRET = deriveOriginSecret(KEY, APP);
  const event = (headers: Record<string, string>) => ({
    version: '2.0',
    rawPath: '/cart/items',
    rawQueryString: 'page=2&sort=asc',
    cookies: ['session=abc', 'theme=dark'],
    headers: {
      host: 'front.lambda-url.us-east-1.on.aws',
      'content-type': 'application/json',
      'x-forwarded-host': 'shop.example.com',
      ...headers,
    },
    requestContext: { http: { method: 'POST', path: '/cart/items' } },
    body: Buffer.from('{"sku":42}').toString('base64'),
    isBase64Encoded: true,
  });
  const appAnswer = {
    statusCode: 201,
    headers: { 'content-type': 'application/json' },
    cookies: ['cart=1'],
    body: '{"ok":true}',
    isBase64Encoded: false,
  };
  const ok = async (): Promise<Answer> => ({
    Payload: new TextEncoder().encode(JSON.stringify(appAnswer)),
  });
  const env = { MOTIR_FRONT_DOOR_SECRET: SECRET, MOTIR_FRONT_DOOR_TARGET: ALIAS };
  const refused = { statusCode: 403, headers: { 'content-length': '0' }, body: '' };

  it('refuses a request with no X-Motir-Origin-Secret without invoking the function', async () => {
    const door = loadFrontDoor(env, ok);
    expect(await door.handler(event({}))).toEqual(refused);
    expect(door.sent).toEqual([]);
  });

  it('refuses a wrong value, and the secret of another app, without invoking the function', async () => {
    const door = loadFrontDoor(env, ok);
    for (const value of ['wrong', '', SECRET.slice(1), deriveOriginSecret(KEY, 'mh-cmother1')]) {
      expect(await door.handler(event({ [ORIGIN_SECRET_HEADER.toLowerCase()]: value }))).toEqual(
        refused,
      );
    }
    // A front door deployed without its secret admits nothing.
    const bare = loadFrontDoor({ ...env, MOTIR_FRONT_DOOR_SECRET: '' }, ok);
    expect(await bare.handler(event({ 'x-motir-origin-secret': '' }))).toEqual(refused);
    expect([...door.sent, ...bare.sent]).toEqual([]);
  });

  it('admits deriveOriginSecret(key, appRef) and hands the function the request intact, less the header', async () => {
    // The secret the stack is given for that app, from a real deploy.
    const a = account();
    await deployFunctionRelease(input(a));
    const given = a.cloudformation.stacks.get(STACK)!.parameters['OriginSecret']!;
    expect(given).toBe(SECRET);

    const door = loadFrontDoor({ ...env, MOTIR_FRONT_DOOR_SECRET: given }, ok);
    const request = event({ 'x-motir-origin-secret': SECRET });
    expect(await door.handler(request)).toEqual(appAnswer);
    expect(door.sent).toHaveLength(1);
    expect(door.sent[0]!.FunctionName).toBe(ALIAS);
    const forwarded = JSON.parse(door.sent[0]!.Payload) as ReturnType<typeof event>;
    const rest: Record<string, string> = { ...request.headers };
    delete rest['x-motir-origin-secret'];
    expect(forwarded).toEqual({ ...request, headers: rest });
    expect(forwarded.headers['x-forwarded-host']).toBe('shop.example.com');
    // One attempt only: a retried invoke would run a request twice.
    expect(door.configs).toEqual([{ maxAttempts: 1 }]);
  });

  it('answers 502 when the function fails or cannot be invoked, naming no secret', async () => {
    const failed = loadFrontDoor(env, async () => ({ FunctionError: 'Unhandled' }));
    const request = event({ 'x-motir-origin-secret': SECRET });
    expect(await failed.handler(request)).toEqual({ ...refused, statusCode: 502 });
    const thrown = loadFrontDoor(env, async () => {
      throw Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' });
    });
    expect(await thrown.handler(request)).toEqual({ ...refused, statusCode: 502 });
    const logged = JSON.stringify([...failed.errors, ...thrown.errors]);
    expect(logged).toContain('TooManyRequestsException');
    expect(logged).not.toContain(SECRET);
  });

  it('passes every request to live when open, still removing the header (MOTIR-12128)', async () => {
    const open = { MOTIR_FRONT_DOOR_MODE: 'open', MOTIR_FRONT_DOOR_TARGET: ALIAS };
    const door = loadFrontDoor(open, ok);
    const bare = event({});
    const carrying = event({ 'x-motir-origin-secret': 'whatever-a-viewer-sends' });
    expect(await door.handler(bare)).toEqual(appAnswer);
    expect(await door.handler(carrying)).toEqual(appAnswer);
    expect(door.sent).toHaveLength(2);
    const forwarded = door.sent.map((s) => JSON.parse(s.Payload) as ReturnType<typeof event>);
    expect(forwarded[0]).toEqual(bare);
    expect(forwarded[1]!.headers).not.toHaveProperty('x-motir-origin-secret');
    expect(forwarded[1]).toEqual({ ...carrying, headers: bare.headers });
    // Still a 502 when the app fails.
    const failed = loadFrontDoor(open, async () => ({ FunctionError: 'Unhandled' }));
    expect(await failed.handler(bare)).toEqual({ ...refused, statusCode: 502 });
  });

  it('checks the secret under motir_edge, and under any mode that is not exactly open', async () => {
    for (const mode of ['motir_edge', 'OPEN', 'opened', '']) {
      const door = loadFrontDoor({ ...env, MOTIR_FRONT_DOOR_MODE: mode }, ok);
      expect(await door.handler(event({})), mode).toEqual(refused);
      expect(await door.handler(event({ 'x-motir-origin-secret': SECRET })), mode).toEqual(
        appAnswer,
      );
    }
    // The open stack's environment holds no secret, so dropping it alone closes.
    const closed = loadFrontDoor({ MOTIR_FRONT_DOOR_TARGET: ALIAS }, ok);
    expect(await closed.handler(event({}))).toEqual(refused);
  });

  it('is reached at FrontDoorUrl with origin_secret; a stack from before it at FunctionUrl with SigV4', () => {
    const front = 'https://front.lambda-url.us-east-1.on.aws/';
    const iam = 'https://iam.lambda-url.us-east-1.on.aws/';
    expect(functionUpstream({ FunctionUrl: iam, FrontDoorUrl: front })).toEqual({
      upstreamAddress: front,
      originCredential: 'origin_secret',
    });
    expect(functionUpstream({ FunctionUrl: iam })).toEqual({
      upstreamAddress: iam,
      originCredential: 'aws_sigv4',
    });
    expect(functionUpstream({})).toEqual({ upstreamAddress: null, originCredential: 'none' });
  });

  it('describes and rolls back a stack applied before the front door at its IAM URL', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    const stack = a.cloudformation.stacks.get(STACK)!;
    const { FrontDoorUrl: _front, ...before } = stack.outputs;
    stack.outputs = before;
    const fn = a.lambda.functions.get('mh-cmrepo1')!;
    expect(await describeFunctionRelease(target(a))).toMatchObject({
      upstreamAddress: fn.url,
      originCredential: 'aws_sigv4',
    });
    expect((await rollbackFunctionRelease(target(a))).upstreamAddress).toBe(fn.url);
  });

  it('publishes a new front door revision when the key rotates, never carrying the secret', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    const first = a.cloudformation.stacks.get(STACK)!.parameters['FrontDoorRevision']!;
    await deployFunctionRelease(input(a, { originSecretKey: 'rotated-key' }));
    const params = a.cloudformation.stacks.get(STACK)!.parameters;
    expect(params['FrontDoorRevision']).not.toBe(first);
    expect(params['OriginSecret']).toBe(deriveOriginSecret('rotated-key', 'mh-cmrepo1'));
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(first).not.toContain(deriveOriginSecret(KEY, 'mh-cmrepo1'));
  });
});

// MOTIR-12786: a release that changes only a plain variable re-rendered the
// template, changed the revision and asked Lambda for a front door version of an
// unchanged function — refused, and the whole release rolled back.
describe('the front door revision', () => {
  const withVariable = (value: string): ReleaseEnvVar[] => [
    { name: 'NODE_ENV', value: 'production', secret: false },
    { name: 'MOTIR_DEPLOY_CHECK_RELEASE', value, secret: false },
  ];
  const TEMPLATE = readTenantStackTemplate('function-release.yaml');
  /** The template as it stood before MOTIR-12786: no revision on the function. */
  const BEFORE = TEMPLATE.replace(
    /^ {6}# The revision, on the function[^]*?Description: .*\n/m,
    '',
  );

  it('a release that changes a plain variable publishes, and the front door keeps its version', async () => {
    const a = account();
    await deployFunctionRelease(input(a, { env: withVariable('1') }));
    const first = a.cloudformation.stacks.get(STACK)!.parameters['FrontDoorRevision'];
    const second = await deployFunctionRelease(
      input(a, { imageUri: IMAGE_B, env: withVariable('2') }),
    );

    const stack = a.cloudformation.stacks.get(STACK)!;
    expect(stack.status).toBe('UPDATE_COMPLETE');
    expect(stack.templateBody).toMatch(/^ {10}MOTIR_DEPLOY_CHECK_RELEASE: "2"$/m);
    expect(second).toMatchObject({ releaseId: '2', liveVersion: '2', previousVersion: '1' });
    expect(stack.parameters['FrontDoorRevision']).toBe(first);
    expect(a.lambda.functions.get('mh-cmrepo1')!.frontDoorVersions).toHaveLength(1);
  });

  it('the revision reads the front door alone: the same over any variables, new over a changed handler', () => {
    const secret = deriveOriginSecret(KEY, 'mh-cmrepo1');
    const one = renderFunctionTemplate(TEMPLATE, { A: '1' });
    const two = renderFunctionTemplate(TEMPLATE, { A: '2', B: 'x' });
    expect(frontDoorDefinition(one)).toBe(frontDoorDefinition(two));
    expect(frontDoorRevision(secret, one, 'motir_edge')).toBe(
      frontDoorRevision(secret, two, 'motir_edge'),
    );
    const handler = one.replace('return empty(403);', 'return empty(401);');
    expect(handler).not.toBe(one);
    expect(frontDoorRevision(secret, handler, 'motir_edge')).not.toBe(
      frontDoorRevision(secret, one, 'motir_edge'),
    );
    expect(frontDoorRevision(secret, one, 'open')).not.toBe(
      frontDoorRevision(secret, one, 'motir_edge'),
    );
  });

  it('is the front door resource from its line to the next resource, the revision on it', () => {
    const block = frontDoorDefinition(TEMPLATE);
    expect(block.split('\n')[0]).toBe('  FrontDoorFunction:');
    expect(block).toContain('Description: !Sub front door ${FrontDoorRevision}');
    expect(block).toContain('exports.handler');
    expect(block).not.toMatch(/^ {2}FrontDoorVersion:/m);
    expect(block).not.toContain(RELEASE_VARIABLES_MARKER);
    // The template's other resources follow it at resource level.
    expect(TEMPLATE.slice(TEMPLATE.indexOf(block) + block.length)).toMatch(/^\n {2}\S/);
    expect(() => frontDoorDefinition('Resources:\n  Function:\n    Type: x')).toThrow(
      ReleaseTemplateMarkerMissingError,
    );
  });

  it('publishes the first release over a stack whose front door was published before the fix', async () => {
    const a = account();
    await deployFunctionRelease(input(a, { env: withVariable('1') }));
    const fn = a.lambda.functions.get('mh-cmrepo1')!;
    // The stack as the earlier code left it: a revision over the whole template,
    // and a front door version published from the template without the line.
    const stack = a.cloudformation.stacks.get(STACK)!;
    stack.parameters = { ...stack.parameters, FrontDoorRevision: 'a-whole-template-hash' };
    fn.frontDoorRevision = 'a-whole-template-hash';
    fn.frontDoorVersions.splice(
      0,
      1,
      JSON.stringify([
        frontDoorDefinition(BEFORE),
        stack.parameters['OriginSecret'],
        stack.parameters['OriginAccess'] ?? '',
      ]),
    );

    await deployFunctionRelease(input(a, { imageUri: IMAGE_B, env: withVariable('2') }));
    expect(a.cloudformation.stacks.get(STACK)!.status).toBe('UPDATE_COMPLETE');
    expect(fn.frontDoorVersions).toHaveLength(2);
  });

  // MOTIR-13949: Lambda's `nodejs22.x` is retired in 2027. A release carries the
  // template's runtime to an app whose front door was created on the old one.
  it('the next release moves a Node.js 22 front door to Node.js 24, whatever the release changes', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    const fn = a.lambda.functions.get('mh-cmrepo1')!;
    // The stack as the earlier template left it.
    const stack = a.cloudformation.stacks.get(STACK)!;
    const earlier = stack.templateBody.replace('Runtime: nodejs24.x', 'Runtime: nodejs22.x');
    expect(earlier).not.toBe(stack.templateBody);
    const secret = deriveOriginSecret(KEY, 'mh-cmrepo1');
    const revision = frontDoorRevision(secret, earlier, 'motir_edge');
    stack.templateBody = earlier;
    stack.parameters = { ...stack.parameters, FrontDoorRevision: revision };
    fn.frontDoorRevision = revision;
    fn.frontDoorVersions.splice(
      0,
      1,
      JSON.stringify([
        frontDoorDefinition(earlier).replaceAll('${FrontDoorRevision}', revision),
        secret,
        'motir_edge',
      ]),
    );

    // Only the image changes, as on any push to the app.
    await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    const after = a.cloudformation.stacks.get(STACK)!;
    expect(after.status).toBe('UPDATE_COMPLETE');
    expect(frontDoorDefinition(after.templateBody)).toContain('Runtime: nodejs24.x');
    // A new revision, so `live` moves to a version published on the new runtime.
    expect(after.parameters['FrontDoorRevision']).not.toBe(revision);
    expect(fn.frontDoorVersions).toHaveLength(2);
    expect(fn.frontDoorVersions[1]).toContain('Runtime: nodejs24.x');
  });

  it('the fake refuses a front door version of an unchanged function, as Lambda does', () => {
    const a = account();
    const parameters = (revision: string) => ({
      AppRef: 'mh-cmrepo1',
      ImageUri: IMAGE_A,
      ConfigHash: 'h1',
      OriginSecret: 's',
      OriginAccess: 'motir_edge',
      FrontDoorRevision: revision,
    });
    a.lambda.applyReleaseStack(parameters('r1'), 1, BEFORE);
    // The same revision again asks for nothing.
    a.lambda.applyReleaseStack(parameters('r1'), 1, BEFORE);
    expect(() => a.lambda.applyReleaseStack(parameters('r2'), 1, BEFORE)).toThrow(
      'A version for this Lambda function exists ( 1 ). Modify the function to create a new version.',
    );
    // With the revision on the function, a new revision changes it.
    a.lambda.applyReleaseStack(parameters('r2'), 1, TEMPLATE);
    expect(a.lambda.functions.get('mh-cmrepo1')!.frontDoorVersions).toHaveLength(2);
    // A stack with none of the front door's parameters still publishes one.
    a.lambda.applyReleaseStack(
      { AppRef: 'mh-bare', ImageUri: IMAGE_A, ConfigHash: 'h1' },
      1,
      TEMPLATE,
    );
    expect(a.lambda.functions.get('mh-bare')!).toMatchObject({ frontDoorRevision: '' });
    expect(a.lambda.functions.get('mh-bare')!.frontDoorVersions).toHaveLength(1);
    // A stack applied with no template (another hook) publishes no front door.
    a.lambda.applyReleaseStack({ ...parameters('r3'), AppRef: 'mh-other' }, 1);
    expect(a.lambda.functions.get('mh-other')!.frontDoorVersions).toEqual([]);
  });

  it('a refused resource rolls the stack write back and keeps what the stack had', async () => {
    let refuse = false;
    const cfn = createFakeTenantCloudFormation({
      outputs: (name, parameters) => {
        if (refuse) throw new FakeStackResourceFailure('FrontDoorVersion', 'refused');
        return { StackName: name, ...parameters };
      },
    });
    cfn.pollsToSettle = 0;
    const write = (v: string) => ({
      name: 's',
      templateBody: `t${v}`,
      parameters: { V: v },
      tags: {},
    });
    await cfn.createStack(write('1'));
    await cfn.describeStack('s');
    refuse = true;
    await cfn.updateStack(write('2'));
    const updated = await cfn.describeStack('s');
    expect(updated).toMatchObject({
      status: 'UPDATE_ROLLBACK_COMPLETE',
      parameters: { V: '1' },
      statusReason: 'The following resource(s) failed: [FrontDoorVersion]. refused',
    });
    expect(cfn.stacks.get('s')!.templateBody).toBe('t1');

    await cfn.createStack({ ...write('3'), name: 'c' });
    expect(await cfn.describeStack('c')).toMatchObject({ status: 'ROLLBACK_COMPLETE' });

    const broken = createFakeTenantCloudFormation({
      outputs: () => {
        throw new Error('a bug in the hook');
      },
    });
    broken.pollsToSettle = 0;
    await broken.createStack(write('1'));
    await expect(broken.describeStack('s')).rejects.toThrow('a bug in the hook');
  });

  it('a release over a stack still publishing the old way fails with the seam’s error, not silently', async () => {
    const a = account();
    await deployFunctionRelease(input(a, { env: withVariable('1') }));
    const fn = a.lambda.functions.get('mh-cmrepo1')!;
    // A front door already published from exactly the configuration the next
    // write asks for: the write rolls back, as it did live.
    const stack = a.cloudformation.stacks.get(STACK)!;
    fn.frontDoorRevision = 'something-else';
    await expect(
      deployFunctionRelease(input(a, { imageUri: IMAGE_B, env: withVariable('2') })),
    ).rejects.toBeInstanceOf(StackFailedError);
    expect(a.cloudformation.stacks.get(STACK)!.status).toBe('UPDATE_ROLLBACK_COMPLETE');
    expect(a.cloudformation.stacks.get(STACK)!.parameters['ImageUri']).toBe(IMAGE_A);
    expect(stack.status).toBe('UPDATE_ROLLBACK_COMPLETE');
  });
});

// MOTIR-12790: CloudFormation's rollback of a FAILED update retains the version
// that update published, and a rollback used to take the highest version below
// `live` — that leftover, not the release before.
describe('a version a failed release left behind', () => {
  /** A version published by a stack update that then rolled back: Lambda has
   *  it, the stack's LiveVersion and `live` do not. */
  const leftover = (a: Account) => {
    const fn = a.lambda.functions.get('mh-cmrepo1')!;
    fn.lastVersion += 1;
    const version = String(fn.lastVersion);
    fn.versions.set(version, 'a failed update');
    return version;
  };

  it('is deleted before the next publish, and a rollback returns to the release before', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    expect(leftover(a)).toBe('2');
    const second = await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    expect(second).toMatchObject({ releaseId: '3', previousVersion: '1' });
    expect(await a.lambda.listVersions('mh-cmrepo1')).toEqual(['1', '3']);
    expect(a.lambda.calls).toContain('deleteVersion:mh-cmrepo1');

    const rolled = await rollbackFunctionRelease(target(a));
    expect(rolled).toMatchObject({ releaseId: '1', previousVersion: '3' });
  });

  it('is never a rollback target or the previous release, before anything deletes it', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    leftover(a);
    expect(await describeFunctionRelease(target(a))).toMatchObject({
      releaseId: '2',
      previousReleaseId: '1',
    });
    const rolled = await rollbackFunctionRelease(target(a));
    expect(rolled).toMatchObject({ releaseId: '1', previousVersion: '2' });
    expect(await a.lambda.listVersions('mh-cmrepo1')).toEqual(['1', '2']);
  });

  it('is deleted when the publish fails, and the failure is what the caller hears', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    const apply = a.context.runner.applyStack.bind(a.context.runner);
    a.context.runner.applyStack = async (write) => {
      if (!write.parameters['ConfigHash']) return apply(write);
      leftover(a);
      throw new StackFailedError(STACK, 'UPDATE_ROLLBACK_COMPLETE');
    };
    await expect(deployFunctionRelease(input(a, { imageUri: IMAGE_B }))).rejects.toBeInstanceOf(
      StackFailedError,
    );
    expect(await a.lambda.listVersions('mh-cmrepo1')).toEqual(['1']);
    expect(await a.lambda.getAlias('mh-cmrepo1', LIVE_ALIAS)).toBe('1');

    // A cleanup that fails too leaves the publish's own error, and the next
    // publish deletes the leftover first.
    a.lambda.failAt('deleteVersion', 1);
    await expect(deployFunctionRelease(input(a, { imageUri: IMAGE_B }))).rejects.toBeInstanceOf(
      StackFailedError,
    );
    expect(await a.lambda.listVersions('mh-cmrepo1')).toEqual(['1', '3']);
    a.context.runner.applyStack = apply;
    const next = await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    expect(next).toMatchObject({ releaseId: '4', previousVersion: '1' });
    expect(await a.lambda.listVersions('mh-cmrepo1')).toEqual(['1', '4']);
  });

  it('is left while the stack is still in progress, and still never chosen', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    leftover(a);
    a.cloudformation.setStatus(STACK, 'UPDATE_IN_PROGRESS', 99);
    const rolled = await rollbackFunctionRelease(target(a));
    expect(rolled.releaseId).toBe('1');
    expect(await a.lambda.listVersions('mh-cmrepo1')).toEqual(['1', '2', '3']);
  });

  it('keeps what live points at, and every version of a stack with no LiveVersion', () => {
    expect(releasedFunctionVersions(['1', '2', '3', '4'], '2', '4')).toEqual(['1', '2', '4']);
    expect(releasedFunctionVersions(['1', '2', '3'], '3', '3')).toEqual(['1', '2', '3']);
    expect(releasedFunctionVersions(['1', '2'], undefined, null)).toEqual(['1', '2']);
  });

  it('the fake deletes a version as Lambda does: never one an alias points at, and none twice', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    await expect(a.lambda.deleteVersion('mh-cmrepo1', '1')).rejects.toMatchObject({
      awsCode: 'ResourceConflictException',
    });
    await a.lambda.deleteVersion('mh-cmrepo1', '9');
    await a.lambda.deleteVersion('mh-nothing', '1');
    expect(await a.lambda.listVersions('mh-cmrepo1')).toEqual(['1']);
  });
});

describe('the idle policy', () => {
  it('suspend configures no provisioned concurrency; always_on sets 1 on live', async () => {
    const template = readTenantStackTemplate('function-release.yaml');
    const alias = template.slice(
      template.indexOf('  LiveAlias:'),
      template.indexOf('  FunctionUrl:'),
    );
    expect(alias).toMatch(
      /ProvisionedConcurrencyConfig: !If\s+- AlwaysOn\s+- ProvisionedConcurrentExecutions: 1\s+- !Ref AWS::NoValue/,
    );
    expect(template).toContain('AlwaysOn: !Equals [!Ref IdlePolicy, always_on]');

    const a = account();
    await deployFunctionRelease(input(a));
    expect(a.cloudformation.stacks.get(STACK)!.parameters['IdlePolicy']).toBe('suspend');
    const b = account();
    await deployFunctionRelease(input(b, { idle: { mode: 'always_on' } }));
    expect(b.cloudformation.stacks.get(STACK)!.parameters['IdlePolicy']).toBe('always_on');
  });
});

describe('secret delivery', () => {
  const big = (n: number) => 'v'.repeat(n);

  it('under 4 KB: plain variables in the function, secret ones only in the secret', async () => {
    const a = account();
    const release = await deployFunctionRelease(input(a));
    const stack = a.cloudformation.stacks.get(STACK)!;
    expect(stack.templateBody).toMatch(/^ {10}NODE_ENV: "production"$/m);
    expect(stack.templateBody).not.toContain('STRIPE_KEY');
    const secretArn = stack.outputs['EnvironmentSecretArn']!;
    expect(JSON.parse(a.secretsManager.values.get(secretArn)!)).toEqual({
      STRIPE_KEY: SECRET_VALUE,
    });

    // The secrecy scan: no parameter, template, output, returned value, call or
    // query holds a secret value; the database secret is passed by ARN and never read.
    const visible = JSON.stringify([
      [...a.cloudformation.stacks.values()],
      a.cloudformation.calls,
      a.lambda.calls,
      a.cloudwatch.queries,
      a.secretsManager.calls,
      release,
      await describeFunctionRelease(target(a)),
      await functionUsageSince({ ...target(a), releaseId: '1', since: new Date(0) }),
    ]);
    expect(visible).not.toContain(SECRET_VALUE);
    expect(visible).not.toMatch(/postgres(ql)?:\/\//);
    expect(stack.parameters['DatabaseSecretArn']).toBe(DATABASE_ARN);
    expect(a.secretsManager.calls.filter((c) => c.startsWith('getSecretValue'))).toEqual([]);
    expect(a.secretsManager.calls.some((c) => c.includes(DATABASE_ARN))).toBe(false);
  });

  it('over 4 KB: the overflow goes to the secret and the function stays under 4 KB', async () => {
    const env: ReleaseEnvVar[] = Array.from({ length: 8 }, (_, i) => ({
      name: `PLAIN_${i}`,
      value: big(700),
      secret: false,
    }));
    const a = account();
    await deployFunctionRelease(input(a, { env }));
    const stack = a.cloudformation.stacks.get(STACK)!;
    const secret = JSON.parse(
      a.secretsManager.values.get(stack.outputs['EnvironmentSecretArn']!)!,
    ) as Record<string, string>;
    const inFunction = env.filter((v) => stack.templateBody.includes(`${v.name}: `));
    expect(inFunction.length).toBeGreaterThan(0);
    expect(Object.keys(secret).length).toBeGreaterThan(0);
    expect(inFunction.length + Object.keys(secret).length).toBe(env.length);

    // The whole function environment, with the template's own variables at
    // their real values, stays under Lambda's limit.
    const fixed = {
      AWS_LWA_PORT: '3000',
      AWS_LWA_READINESS_CHECK_PATH: '/healthz',
      MOTIR_ENVIRONMENT: 'production',
      MOTIR_ENVIRONMENT_SECRET_ARN: stack.outputs['EnvironmentSecretArn']!,
      MOTIR_ENVIRONMENT_SECRET_VERSION: stack.parameters['ConfigHash']!,
      MOTIR_DATABASE_SECRET_ARN: DATABASE_ARN,
    };
    const all = { ...fixed, ...Object.fromEntries(inFunction.map((v) => [v.name, v.value])) };
    expect(Buffer.byteLength(JSON.stringify(all))).toBeLessThanOrEqual(
      LAMBDA_ENVIRONMENT_LIMIT_BYTES,
    );
  });

  it('splits by name, keeps Lambda’s names out of the function and the Web Adapter’s in', () => {
    const split = splitReleaseVariables(
      [
        { name: 'B', value: '2', secret: false },
        { name: 'A', value: '1', secret: false },
        { name: 'S', value: 'x', secret: true },
        { name: 'AWS_REGION', value: 'eu-west-1', secret: false },
        { name: 'LAMBDA_TASK_ROOT', value: '/x', secret: false },
        { name: '_HANDLER', value: 'h', secret: false },
        { name: 'AWS_LWA_ASYNC_INIT', value: 'true', secret: false },
      ],
      {},
    );
    expect(split.plain).toEqual({ A: '1', AWS_LWA_ASYNC_INIT: 'true', B: '2' });
    expect(split.secret).toEqual({
      AWS_REGION: 'eu-west-1',
      LAMBDA_TASK_ROOT: '/x',
      S: 'x',
      _HANDLER: 'h',
    });
  });

  it('refuses a variable no environment can carry, naming it and never its value', () => {
    const refuse = (env: ReleaseEnvVar[]) => {
      try {
        splitReleaseVariables(env, {});
      } catch (err) {
        return err as ReleaseVariableInvalidError;
      }
      throw new Error('accepted');
    };
    const bad = refuse([{ name: 'NOT-A-NAME', value: SECRET_VALUE, secret: true }]);
    expect(bad).toBeInstanceOf(ReleaseVariableInvalidError);
    expect(bad).toMatchObject({ code: 'AWS_RELEASE_VARIABLE_INVALID', variable: 'NOT-A-NAME' });
    expect(bad.message).not.toContain(SECRET_VALUE);
    expect(
      refuse([
        { name: 'A', value: SECRET_VALUE, secret: false },
        { name: 'A', value: SECRET_VALUE, secret: true },
      ]).message,
    ).toMatch(/twice/);
    for (const name of FUNCTION_TEMPLATE_VARIABLES) {
      expect(refuse([{ name, value: 'x', secret: false }]).message).toMatch(/release itself/);
    }
  });

  it('hashes every variable and renders values as quoted YAML at the marker', () => {
    const one = releaseConfigHash({ plain: { A: '1' }, secret: { S: 'x' } });
    expect(one).toMatch(/^[a-f0-9]{64}$/);
    expect(releaseConfigHash({ plain: { A: '1' }, secret: { S: 'y' } })).not.toBe(one);
    expect(releaseConfigHash({ plain: { A: '1' }, secret: { S: 'x' } })).toBe(one);

    const template = `a:\n    ${RELEASE_VARIABLES_MARKER}\nb: 1`;
    expect(renderFunctionTemplate(template, { Z: 'q"\n\u2028', A: '#x: y' })).toBe(
      'a:\n    A: "#x: y"\n    Z: "q\\"\\n\\u2028"\nb: 1',
    );
    expect(renderFunctionTemplate(template, {})).toBe('a:\nb: 1');
    expect(() => renderFunctionTemplate('a: 1', {})).toThrow(ReleaseTemplateMarkerMissingError);
  });
});

describe('usage and destroy', () => {
  it('reads GB-seconds from the Duration sum: a 100 s sum is 172.75 GB-seconds (172.7539…)', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    a.cloudwatch.durationSums.set('mh-cmrepo1', 100_000);
    const since = new Date('2026-10-01T00:00:00Z');
    const now = new Date('2026-10-01T01:00:00Z');
    const usage = await functionUsageSince({ ...target(a), releaseId: '1', since, now: () => now });
    expect(usage).toEqual({
      target: 'aws',
      appRef: 'mh-cmrepo1',
      releaseId: '1',
      since,
      until: now,
      runningSeconds: 3600,
      compute: { unit: 'lambda', gbSeconds: 172.75390625 },
    });
    expect(a.cloudwatch.queries.at(-1)).toEqual({
      namespace: 'AWS/Lambda',
      metricName: 'Duration',
      dimensions: { FunctionName: 'mh-cmrepo1' },
      start: since,
      end: now,
    });
    expect(functionComputeUsage(PRODUCTION, 100_000)).toEqual({
      unit: 'lambda',
      gbSeconds: 172.75390625,
    });
  });

  it('destroy reads the usage from the stack’s creation, then deletes the stack', async () => {
    const a = account(new Date('2026-10-01T00:00:00Z'));
    await deployFunctionRelease(input(a));
    a.cloudwatch.durationSums.set('mh-cmrepo1', 100_000);
    const now = new Date('2026-10-02T00:00:00Z');
    const usage = await destroyFunctionRelease({ ...target(a), releaseId: '1', now: () => now });
    expect(usage).toMatchObject({
      since: new Date('2026-10-01T00:00:00Z'),
      until: now,
      runningSeconds: 86_400,
      compute: { unit: 'lambda', gbSeconds: 172.75390625 },
    });
    expect(a.cloudformation.stacks.has(STACK)).toBe(false);
    expect(a.lambda.functions.has('mh-cmrepo1')).toBe(false);
    expect(await describeFunctionRelease(target(a))).toMatchObject({ state: 'destroyed' });
  });

  it('destroying an absent release succeeds with zero usage', async () => {
    const a = account();
    const now = new Date('2026-10-02T00:00:00Z');
    const usage = await destroyFunctionRelease({ ...target(a), releaseId: '1', now: () => now });
    expect(usage).toMatchObject({
      since: now,
      until: now,
      runningSeconds: 0,
      compute: { unit: 'lambda', gbSeconds: 0 },
    });
    expect(a.cloudwatch.queries).toEqual([]);
  });

  it('a failed usage read throws a typed error and leaves the stack in place', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    a.cloudwatch.failAt('sumMetric', 1);
    const err = await destroyFunctionRelease({ ...target(a), releaseId: '1' }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(FunctionUsageReadError);
    expect(err).toMatchObject({ functionName: 'mh-cmrepo1', awsCode: 'InjectedFault' });
    expect(a.cloudformation.stacks.has(STACK)).toBe(true);
    expect(a.cloudformation.calls.filter((c) => c.startsWith('deleteStack'))).toEqual([]);

    a.cloudwatch.sumMetric = async () => {
      throw new Error('not an AWS answer');
    };
    await expect(
      functionUsageSince({ ...target(a), releaseId: '1', since: new Date(0) }),
    ).rejects.toMatchObject({ awsCode: 'UnknownError' });
  });

  it('replayed after a cut-off at every call, ends with the stack gone and usage returned once', async () => {
    const OPS = [
      ['cloudformation', 'describeStack'],
      ['cloudformation', 'deleteStack'],
      ['cloudwatch', 'sumMetric'],
    ] as const;
    const fresh = async () => {
      const a = account(new Date('2026-10-01T00:00:00Z'));
      await deployFunctionRelease(input(a));
      a.cloudwatch.durationSums.set('mh-cmrepo1', 100_000);
      a.cloudformation.calls.length = 0;
      return a;
    };
    const now = () => new Date('2026-10-02T00:00:00Z');
    const clean = await fresh();
    const expected = await destroyFunctionRelease({ ...target(clean), releaseId: '1', now });
    const counts = {
      describeStack: clean.cloudformation.calls.filter((c) => c.startsWith('describeStack')).length,
      deleteStack: 1,
      sumMetric: 1,
    };
    for (const [service, op] of OPS) {
      for (let n = 1; n <= counts[op]; n += 1) {
        for (const when of ['before', 'after'] as const) {
          const a = await fresh();
          (a[service] as unknown as { failAt: (o: string, n: number, w: string) => void }).failAt(
            op,
            n,
            when,
          );
          const label = `${op} #${n} ${when}`;
          const returned: unknown[] = [];
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              returned.push(await destroyFunctionRelease({ ...target(a), releaseId: '1', now }));
              break;
            } catch {
              // cut off — replay
            }
          }
          expect(returned, label).toEqual([expected]);
          expect(a.cloudformation.stacks.has(STACK), label).toBe(false);
        }
      }
    }
  });
});

describe('the function shape’s clients', () => {
  it('runs Lambda and CloudWatch on the deploy-role session only', async () => {
    const built: Array<{ service: TenantSdkService; key: string; command: string }> = [];
    const clients = createTenantClients({
      management: {
        async assumeTenantDeployRole() {
          return {
            accessKeyId: 'ASIADEPLOY',
            secretAccessKey: 's',
            sessionToken: 't',
            expiration: new Date(Date.now() + 3_600_000),
          };
        },
      },
      accountId: '210987654321',
      region: 'us-east-1',
      sdkClientFactory: (service, config) => ({
        async send(command) {
          built.push({
            service,
            key: (await config.credentials()).accessKeyId,
            command: (command as object).constructor.name,
          });
          return {};
        },
      }),
    });
    await clients.lambda.getAlias('mh-cmrepo1', LIVE_ALIAS);
    await clients.cloudwatch.sumMetric({
      namespace: 'AWS/Lambda',
      metricName: 'Duration',
      dimensions: { FunctionName: 'mh-cmrepo1' },
      start: new Date(0),
      end: new Date(60_000),
    });
    expect(built).toEqual([
      { service: 'lambda', key: 'ASIADEPLOY', command: 'GetAliasCommand' },
      { service: 'cloudwatch', key: 'ASIADEPLOY', command: 'GetMetricDataCommand' },
    ]);
  });

  /** A stub SDK client: answers each command by name, records its input. */
  function stub(answers: Record<string, (input: Record<string, unknown>) => unknown>) {
    const sent: Array<{ command: string; input: Record<string, unknown> }> = [];
    const client: AwsSdkClient = {
      async send(command) {
        const name = (command as object).constructor.name;
        const input = (command as { input: Record<string, unknown> }).input;
        sent.push({ command: name, input });
        const answer = answers[name];
        if (!answer) throw new Error(`unexpected ${name}`);
        return answer(input);
      },
    };
    return { client, sent };
  }
  const sdkError = (name: string, status = 400) =>
    Object.assign(new Error(`${name}: arn:aws:secret detail`), {
      name,
      $metadata: { httpStatusCode: status },
    });

  it('the Lambda client: alias, versions over pages, state, and AWS codes only', async () => {
    let page = 0;
    const { client, sent } = stub({
      GetAliasCommand: (i) => {
        if (i['Name'] === 'gone') throw sdkError('ResourceNotFoundException', 404);
        if (i['Name'] === 'denied') throw sdkError('AccessDeniedException', 403);
        if (i['Name'] === 'weighted') {
          return { FunctionVersion: '5', RoutingConfig: { AdditionalVersionWeights: { '6': 1 } } };
        }
        return i['Name'] === 'empty' ? {} : { FunctionVersion: '3' };
      },
      UpdateAliasCommand: () => ({}),
      ListVersionsByFunctionCommand: () =>
        (page += 1) === 1
          ? { Versions: [{ Version: '$LATEST' }, { Version: '1' }], NextMarker: 'm' }
          : { Versions: [{ Version: '2' }, {}] },
      GetFunctionConfigurationCommand: (i) => {
        if (i['Qualifier'] === '9') throw sdkError('ResourceNotFoundException', 404);
        if (i['Qualifier'] === '8') throw sdkError('ServiceException', 500);
        return i['Qualifier'] === '7' ? {} : { State: 'Active' };
      },
    });
    const lambda = sdkTenantLambda(client);
    expect(await lambda.getAlias('f', 'live')).toBe('3');
    expect(await lambda.getAliasRouting('f', 'live')).toEqual({
      version: '3',
      additionalVersionWeights: {},
    });
    expect(await lambda.getAliasRouting('f', 'weighted')).toEqual({
      version: '5',
      additionalVersionWeights: { '6': 1 },
    });
    expect(await lambda.getAliasRouting('f', 'gone')).toBeNull();
    expect(await lambda.getAliasRouting('f', 'empty')).toBeNull();
    await expect(lambda.getAliasRouting('f', 'denied')).rejects.toMatchObject({
      awsCode: 'AccessDeniedException',
    });
    expect(await lambda.getAlias('f', 'gone')).toBeNull();
    expect(await lambda.getAlias('f', 'empty')).toBeNull();
    const denied = await lambda.getAlias('f', 'denied').catch((e: unknown) => e);
    expect(denied).toBeInstanceOf(AwsTenantApiError);
    expect(denied).toMatchObject({ service: 'lambda', awsCode: 'AccessDeniedException' });
    expect(String((denied as Error).message)).not.toContain('arn:aws:secret');
    await lambda.updateAlias('f', 'live', '2');
    expect(sent.find((s) => s.command === 'UpdateAliasCommand')!.input).toEqual({
      FunctionName: 'f',
      Name: 'live',
      FunctionVersion: '2',
    });
    expect(await lambda.listVersions('f')).toEqual(['1', '2']);
    expect(
      sent.filter((s) => s.command === 'ListVersionsByFunctionCommand').map((s) => s.input),
    ).toEqual([{ FunctionName: 'f' }, { FunctionName: 'f', Marker: 'm' }]);
    expect(await lambda.getFunctionState('f', '1')).toBe('active');
    expect(await lambda.getFunctionState('f', '7')).toBe('pending');
    expect(await lambda.getFunctionState('f', '9')).toBeNull();
    await expect(lambda.getFunctionState('f', '8')).rejects.toMatchObject({
      awsCode: 'ServiceException',
    });

    const failing = sdkTenantLambda(stub({}).client);
    await expect(failing.updateAlias('f', 'live', '1')).rejects.toBeInstanceOf(AwsTenantApiError);

    // A version a failed update left (MOTIR-12790): deleted by qualifier, and
    // one already gone is nothing to do.
    const deleting = stub({
      DeleteFunctionCommand: (i) => {
        if (i['Qualifier'] === '9') throw sdkError('ResourceNotFoundException', 404);
        if (i['Qualifier'] === '8') throw sdkError('ResourceConflictException', 409);
        return {};
      },
    });
    const deleter = sdkTenantLambda(deleting.client);
    await deleter.deleteVersion('f', '3');
    await deleter.deleteVersion('f', '9');
    expect(deleting.sent.map((s) => s.input)).toEqual([
      { FunctionName: 'f', Qualifier: '3' },
      { FunctionName: 'f', Qualifier: '9' },
    ]);
    await expect(deleter.deleteVersion('f', '8')).rejects.toMatchObject({
      service: 'lambda',
      awsCode: 'ResourceConflictException',
    });
  });

  it('the CloudWatch client sums every page over one hour-multiple period', async () => {
    let page = 0;
    const { client, sent } = stub({
      GetMetricDataCommand: () =>
        (page += 1) === 1
          ? { MetricDataResults: [{ Values: [1000, 500] }], NextToken: 't' }
          : { MetricDataResults: [{}, { Values: [250] }] },
    });
    const cw = sdkTenantCloudWatch(client);
    const start = new Date('2026-10-01T00:00:00Z');
    const end = new Date('2026-10-01T02:30:00Z');
    expect(
      await cw.sumMetric({
        namespace: 'AWS/Lambda',
        metricName: 'Duration',
        dimensions: { FunctionName: 'f' },
        start,
        end,
      }),
    ).toBe(1750);
    expect(sent[0]!.input).toEqual({
      StartTime: start,
      EndTime: end,
      MetricDataQueries: [
        {
          Id: 'sum',
          ReturnData: true,
          MetricStat: {
            Metric: {
              Namespace: 'AWS/Lambda',
              MetricName: 'Duration',
              Dimensions: [{ Name: 'FunctionName', Value: 'f' }],
            },
            Period: 3 * 3600,
            Stat: 'Sum',
          },
        },
      ],
    });
    expect(sent[1]!.input['NextToken']).toBe('t');

    const empty = sdkTenantCloudWatch(stub({ GetMetricDataCommand: () => ({}) }).client);
    expect(
      await empty.sumMetric({
        namespace: 'n',
        metricName: 'm',
        dimensions: {},
        start,
        end: start,
      }),
    ).toBe(0);
    const failing = sdkTenantCloudWatch(stub({}).client);
    await expect(
      failing.sumMetric({ namespace: 'n', metricName: 'm', dimensions: {}, start, end }),
    ).rejects.toMatchObject({ service: 'cloudwatch' });
  });

  it('puts a secret value as a version, and reads a stack’s creation time', async () => {
    const { client, sent } = stub({
      PutSecretValueCommand: () => ({}),
      DescribeStacksCommand: () => ({
        Stacks: [{ StackStatus: 'CREATE_COMPLETE', CreationTime: new Date(5) }],
      }),
    });
    const secrets = sdkTenantSecretsManager(client);
    await secrets.putSecretValue('arn', '{}', 'h'.repeat(64));
    await secrets.putSecretValue('arn', '{}');
    expect(sent.slice(0, 2).map((s) => s.input)).toEqual([
      { SecretId: 'arn', SecretString: '{}', ClientRequestToken: 'h'.repeat(64) },
      { SecretId: 'arn', SecretString: '{}' },
    ]);
    expect((await sdkTenantCloudFormation(client).describeStack('motir-a'))!.createdAt).toEqual(
      new Date(5),
    );
  });

  it('the fake secrets manager ignores the same version and refuses another value under it', async () => {
    const a = account();
    await a.secretsManager.putSecretValue('arn', 'one', 'v1');
    await a.secretsManager.putSecretValue('arn', 'one', 'v1');
    await expect(a.secretsManager.putSecretValue('arn', 'two', 'v1')).rejects.toMatchObject({
      awsCode: 'ResourceExistsException',
    });
  });

  it('the fake Lambda refuses a version or function it does not have', async () => {
    const a = account();
    await expect(a.lambda.listVersions('mh-x')).rejects.toBeInstanceOf(AwsTenantApiError);
    await expect(a.lambda.updateAlias('mh-x', LIVE_ALIAS, '1')).rejects.toBeInstanceOf(
      AwsTenantApiError,
    );
    expect(await a.lambda.getFunctionState('mh-x', '1')).toBeNull();
    a.cloudwatch.durationSums.set('mh-x', 5);
    expect(
      await a.cloudwatch.sumMetric({
        namespace: 'AWS/Lambda',
        metricName: 'Invocations',
        dimensions: { FunctionName: 'mh-x' },
        start: new Date(0),
        end: new Date(1),
      }),
    ).toBe(0);
  });

  it('the actions list covers every call the module makes', async () => {
    const CALLS: Record<string, string> = {
      getAlias: 'lambda:GetAlias',
      getAliasRouting: 'lambda:GetAlias',
      getProvisionedConcurrency: 'lambda:GetProvisionedConcurrencyConfig',
      updateAlias: 'lambda:UpdateAlias',
      listVersions: 'lambda:ListVersionsByFunction',
      getFunctionState: 'lambda:GetFunctionConfiguration',
      sumMetric: 'cloudwatch:GetMetricData',
      putSecretValue: 'secretsmanager:PutSecretValue',
    };
    const a = account();
    await deployFunctionRelease(input(a));
    await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    await rollbackFunctionRelease(target(a));
    await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    await describeFunctionRelease(target(a));
    await destroyFunctionRelease({ ...target(a), releaseId: '2' });
    const made = new Set(
      [...a.lambda.calls, ...a.secretsManager.calls].map((c) => c.split(':')[0]!),
    );
    if (a.cloudwatch.queries.length > 0) made.add('sumMetric');
    expect([...made].sort()).toEqual(Object.keys(CALLS).sort());
    for (const call of made) expect(AWS_FUNCTION_DEPLOY_ACTIONS).toContain(CALLS[call]);
    // The stack's resources, too.
    for (const action of [
      'lambda:CreateFunction',
      'lambda:PublishVersion',
      'lambda:CreateAlias',
      'lambda:PutProvisionedConcurrencyConfig',
      'lambda:CreateFunctionUrlConfig',
      'lambda:AddPermission',
      'iam:PassRole',
      'secretsmanager:CreateSecret',
    ]) {
      expect(AWS_FUNCTION_DEPLOY_ACTIONS).toContain(action);
    }
    expect(new Set(AWS_FUNCTION_DEPLOY_ACTIONS).size).toBe(AWS_FUNCTION_DEPLOY_ACTIONS.length);
    expect(AWS_FUNCTION_DEPLOY_ACTIONS).not.toContain('secretsmanager:GetSecretValue');
  });

  it('imports no AWS SDK in the function directory and exports no SDK name', () => {
    const dir = join(__dirname, '..', 'src', 'adapters', 'aws', 'tenant', 'function');
    const files = readdirSync(dir);
    expect(files).toEqual(
      expect.arrayContaining([
        'index.ts',
        'lambdaClient.ts',
        'environment.ts',
        'usage.ts',
        'errors.ts',
      ]),
    );
    for (const file of files) {
      expect(readFileSync(join(dir, file), 'utf8'), file).not.toMatch(/@aws-sdk\//);
    }
  });
});

// MOTIR-12793: an alias that carries provisioned concurrency, moved to another
// version, keeps routing ALL of its traffic to the version it left until the
// concurrency on the new one is READY. A rollback (and a deploy's alias move)
// is not done until `live` serves its version alone.
describe('an always-on alias settles before a move is done', () => {
  const fnName = 'mh-cmrepo1';

  async function twoReleases() {
    const a = account();
    a.lambda.setProvisioned(fnName, 'live', 'READY');
    await deployFunctionRelease(input(a));
    await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    return a;
  }

  /** A clock whose sleeps run `onSleep` and advance time by the slept ms. */
  function clock(onSleep: (n: number) => void = () => undefined) {
    const t = { ms: 0, sleeps: [] as number[] };
    return {
      t,
      sleep: async (ms: number) => {
        t.sleeps.push(ms);
        t.ms += ms;
        onSleep(t.sleeps.length);
      },
      now: () => new Date(t.ms),
    };
  }

  it('the fake keeps routing to the old version until the concurrency is READY', async () => {
    const a = await twoReleases();
    await a.lambda.updateAlias(fnName, 'live', '1');
    expect(await a.lambda.getAliasRouting(fnName, 'live')).toEqual({
      version: '1',
      additionalVersionWeights: { '2': 1 },
    });
    expect(await a.lambda.getProvisionedConcurrency(fnName, 'live')).toBe('IN_PROGRESS');
    a.lambda.setProvisioned(fnName, 'live', 'READY');
    expect(await a.lambda.getAliasRouting(fnName, 'live')).toEqual({
      version: '1',
      additionalVersionWeights: {},
    });
  });

  it('a rollback waits until the concurrency is READY, then answers the release', async () => {
    const a = await twoReleases();
    const c = clock((n) => {
      if (n === 3) a.lambda.setProvisioned(fnName, 'live', 'READY');
    });
    const rolled = await rollbackFunctionRelease({
      ...target(a),
      sleep: c.sleep,
      now: c.now,
      pollMs: 10_000,
    });
    expect(c.t.sleeps).toEqual([10_000, 10_000, 10_000]);
    expect(rolled.releaseId).toBe('1');
    expect(await a.lambda.getAliasRouting(fnName, 'live')).toEqual({
      version: '1',
      additionalVersionWeights: {},
    });
    // The page a rollback is read through answers the rolled-back release.
    expect(await describeFunctionRelease(target(a))).toMatchObject({
      state: 'healthy',
      releaseId: '1',
    });
  });

  it('describe answers deploying while the alias still routes to the old version', async () => {
    const a = await twoReleases();
    await a.lambda.updateAlias(fnName, 'live', '1');
    expect(await describeFunctionRelease(target(a))).toMatchObject({
      state: 'deploying',
      releaseId: '1',
    });
    a.lambda.setProvisioned(fnName, 'live', 'READY');
    expect(await describeFunctionRelease(target(a))).toMatchObject({ state: 'healthy' });
  });

  it('a rollback that never settles fails with a typed timeout', async () => {
    const a = await twoReleases();
    const c = clock();
    const err = await rollbackFunctionRelease({
      ...target(a),
      sleep: c.sleep,
      now: c.now,
      timeoutMs: 60_000,
      pollMs: 20_000,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FunctionAliasSettleTimeoutError);
    expect(err).toMatchObject({
      code: 'AWS_FUNCTION_ALIAS_SETTLE_TIMEOUT',
      operation: 'rollback',
      functionName: fnName,
    });
  });

  it('a failed concurrency allocation fails the rollback at once', async () => {
    const a = await twoReleases();
    const c = clock();
    const failing = rollbackFunctionRelease({ ...target(a), sleep: c.sleep, now: c.now });
    // The move happens inside the call; fail the allocation on its first poll.
    const real = a.lambda.getProvisionedConcurrency.bind(a.lambda);
    a.lambda.getProvisionedConcurrency = async (n, al) => {
      const status = await real(n, al);
      return status === 'IN_PROGRESS' ? 'FAILED' : status;
    };
    const err = await failing.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FunctionAliasSettleFailedError);
    expect(c.t.sleeps).toEqual([]);
  });

  it('an app with no provisioned concurrency settles at once', async () => {
    const a = account();
    await deployFunctionRelease(input(a));
    await deployFunctionRelease(input(a, { imageUri: IMAGE_B }));
    const c = clock();
    await rollbackFunctionRelease({ ...target(a), sleep: c.sleep, now: c.now });
    expect(c.t.sleeps).toEqual([]);
  });

  it("a deploy after a rollback waits for the stack's version to be the only one live", async () => {
    const a = await twoReleases();
    a.lambda.setProvisioned(fnName, 'live', null);
    await rollbackFunctionRelease(target(a));
    a.lambda.setProvisioned(fnName, 'live', 'READY');
    const c = clock((n) => {
      if (n === 2) a.lambda.setProvisioned(fnName, 'live', 'READY');
    });
    // The stack's alias update has nothing to do (same release); step 4 moves
    // `live` back onto version 2, and the deploy waits for that to settle.
    const released = await deployFunctionRelease(
      input(a, { imageUri: IMAGE_B, sleep: c.sleep, now: c.now }),
    );
    expect(released.liveVersion).toBe('2');
    expect(c.t.sleeps).toEqual([10_000, 10_000]);
  });
});
