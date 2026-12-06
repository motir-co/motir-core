// The AWS deploy check fixture's ENTRYPOINT (MOTIR-12561). A function release
// hands the process secret ARNs, not values (function-release.yaml,
// function/environment.ts), so the image loads them before its server starts.
// `resolveEnvironment` is driven in process against a fake secret reader; the
// real entrypoint runs as a child process against a local stand-in for the
// Secrets Manager API, so the SDK call it makes (secret id, version id) is the
// one AWS would receive.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DEPLOY_CHECK_AWS_FIXTURE_DIR } from '@/lib/hosting/deployCheck';

const DIR = resolve(process.cwd(), DEPLOY_CHECK_AWS_FIXTURE_DIR);
const DB_ARN = 'arn:aws:secretsmanager:us-east-1:400000000901:secret:motir/mh-x/db-AbCdEf';
const ENV_ARN =
  'arn:aws:secretsmanager:us-east-1:400000000901:secret:motir/mh-x/environment-1-AbCdEf';
const VERSION = 'a'.repeat(64);
const PASSWORD = 'pw_NEVER_PRINTED_9f2';
const URL = `postgres://mh_x:${PASSWORD}@mh-x.cluster-c1.us-east-1.rds.amazonaws.com:5432/mh_x?sslmode=require`;
const API_KEY = 'sk_NEVER_PRINTED_77a';

type Resolve = (
  env: Record<string, string | undefined>,
  readSecret: (secretId: string, versionId?: string) => Promise<string | undefined>,
) => Promise<Record<string, string>>;

async function load(): Promise<{ resolveEnvironment: Resolve; EnvironmentError: typeof Error }> {
  return (await import(pathToFileURL(resolve(DIR, 'environment.mjs')).href)) as {
    resolveEnvironment: Resolve;
    EnvironmentError: typeof Error;
  };
}

/** A secret reader over fixed values, recording every read. */
function reader(secrets: Record<string, string | undefined | Error>) {
  const reads: Array<{ secretId: string; versionId?: string }> = [];
  const read = async (secretId: string, versionId?: string) => {
    reads.push(versionId === undefined ? { secretId } : { secretId, versionId });
    const value = secrets[secretId];
    if (value instanceof Error) throw value;
    return value;
  };
  return { read, reads };
}

const DB_SECRET = JSON.stringify({ password: PASSWORD, url: URL });
const ENV_SECRET = JSON.stringify({ API_KEY, PORT: '9999', COUNT: 3 });

describe('resolveEnvironment — the function release contract', () => {
  it('sets DATABASE_URL from the database secret and merges the environment secret at its version', async () => {
    const { resolveEnvironment } = await load();
    const { read, reads } = reader({ [DB_ARN]: DB_SECRET, [ENV_ARN]: ENV_SECRET });
    const added = await resolveEnvironment(
      {
        MOTIR_DATABASE_SECRET_ARN: DB_ARN,
        MOTIR_ENVIRONMENT_SECRET_ARN: ENV_ARN,
        MOTIR_ENVIRONMENT_SECRET_VERSION: VERSION,
        PORT: '8080',
      },
      read,
    );
    // PORT is already set, so the secret's value does not replace it; a
    // non-string value is not a variable.
    expect(added).toEqual({ API_KEY, DATABASE_URL: URL });
    expect(reads).toEqual([{ secretId: ENV_ARN, versionId: VERSION }, { secretId: DB_ARN }]);
  });

  it('with only the database ARN, adds DATABASE_URL alone', async () => {
    const { resolveEnvironment } = await load();
    const { read, reads } = reader({ [DB_ARN]: DB_SECRET });
    expect(await resolveEnvironment({ MOTIR_DATABASE_SECRET_ARN: DB_ARN }, read)).toEqual({
      DATABASE_URL: URL,
    });
    expect(reads).toEqual([{ secretId: DB_ARN }]);
  });

  it('reads the environment secret current version when no version is named', async () => {
    const { resolveEnvironment } = await load();
    const { read, reads } = reader({ [ENV_ARN]: ENV_SECRET });
    await resolveEnvironment(
      { MOTIR_ENVIRONMENT_SECRET_ARN: ENV_ARN, MOTIR_ENVIRONMENT_SECRET_VERSION: '' },
      read,
    );
    expect(reads).toEqual([{ secretId: ENV_ARN }]);
  });

  it('adds nothing and reads nothing with neither ARN, or with the empty database ARN of a release without one', async () => {
    const { resolveEnvironment } = await load();
    const { read, reads } = reader({});
    expect(await resolveEnvironment({}, read)).toEqual({});
    expect(await resolveEnvironment({ MOTIR_DATABASE_SECRET_ARN: '' }, read)).toEqual({});
    expect(reads).toEqual([]);
  });

  it('leaves a DATABASE_URL already set — by the environment or by the environment secret — and skips the read', async () => {
    const { resolveEnvironment } = await load();
    const preset = reader({ [DB_ARN]: DB_SECRET });
    expect(
      await resolveEnvironment(
        { MOTIR_DATABASE_SECRET_ARN: DB_ARN, DATABASE_URL: 'postgres://explicit' },
        preset.read,
      ),
    ).toEqual({});
    expect(preset.reads).toEqual([]);

    const fromEnvSecret = reader({
      [DB_ARN]: DB_SECRET,
      [ENV_ARN]: JSON.stringify({ DATABASE_URL: 'postgres://from-env-secret' }),
    });
    expect(
      await resolveEnvironment(
        { MOTIR_DATABASE_SECRET_ARN: DB_ARN, MOTIR_ENVIRONMENT_SECRET_ARN: ENV_ARN },
        fromEnvSecret.read,
      ),
    ).toEqual({ DATABASE_URL: 'postgres://from-env-secret' });
    expect(fromEnvSecret.reads).toEqual([{ secretId: ENV_ARN }]);
  });

  it.each([
    [
      'a database secret without url',
      { [DB_ARN]: JSON.stringify({ password: PASSWORD }) },
      /has no url/,
    ],
    [
      'a database secret whose url is empty',
      { [DB_ARN]: JSON.stringify({ password: PASSWORD, url: '' }) },
      /has no url/,
    ],
    ['a secret that is not JSON', { [DB_ARN]: `password=${PASSWORD}` }, /is not JSON/],
    ['a secret with no string value', { [DB_ARN]: undefined }, /is not JSON/],
    [
      'a secret that is a JSON array',
      { [DB_ARN]: JSON.stringify([PASSWORD]) },
      /is not a JSON object/,
    ],
    ['a secret that is JSON null', { [DB_ARN]: 'null' }, /is not a JSON object/],
  ])('refuses %s, naming the variable and never the value', async (_label, secrets, message) => {
    const { resolveEnvironment, EnvironmentError } = await load();
    const error = await resolveEnvironment(
      { MOTIR_DATABASE_SECRET_ARN: DB_ARN },
      reader(secrets).read,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EnvironmentError);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).toContain('MOTIR_DATABASE_SECRET_ARN');
    expect((error as Error).message).not.toContain(PASSWORD);
  });

  it('reports a failed read by the variable and the error class, dropping the SDK message', async () => {
    const { resolveEnvironment, EnvironmentError } = await load();
    const denied = Object.assign(new Error(`User may not read ${API_KEY}`), {
      name: 'AccessDeniedException',
    });
    const error = await resolveEnvironment(
      { MOTIR_ENVIRONMENT_SECRET_ARN: ENV_ARN },
      reader({ [ENV_ARN]: denied }).read,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EnvironmentError);
    expect((error as Error).message).toBe(
      'Could not read the secret MOTIR_ENVIRONMENT_SECRET_ARN names (AccessDeniedException)',
    );

    const thrown = await resolveEnvironment({ MOTIR_ENVIRONMENT_SECRET_ARN: ENV_ARN }, () =>
      Promise.reject(API_KEY),
    ).catch((e: unknown) => e);
    expect((thrown as Error).message).toBe(
      'Could not read the secret MOTIR_ENVIRONMENT_SECRET_ARN names (string)',
    );
  });
});

/** A local stand-in for the Secrets Manager JSON API: `GetSecretValue` only. */
async function secretsManager(secrets: Record<string, string>) {
  const calls: Array<{
    target: string | undefined;
    body: { SecretId?: string; VersionId?: string };
  }> = [];
  const body = async (req: IncomingMessage) => {
    let text = '';
    for await (const chunk of req) text += String(chunk);
    return JSON.parse(text) as { SecretId?: string; VersionId?: string };
  };
  const server: Server = createServer((req, res) => {
    void body(req).then((parsed) => {
      calls.push({ target: req.headers['x-amz-target'] as string | undefined, body: parsed });
      const value = parsed.SecretId ? secrets[parsed.SecretId] : undefined;
      res.setHeader('content-type', 'application/x-amz-json-1.1');
      if (value === undefined) {
        res.statusCode = 400;
        res.end(JSON.stringify({ __type: 'ResourceNotFoundException', message: `no ${API_KEY}` }));
        return;
      }
      res.end(JSON.stringify({ ARN: parsed.SecretId, Name: 'x', SecretString: value }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { server, calls, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** Runs the real entrypoint with `env` and the command after it. */
function entrypoint(env: Record<string, string>, command: string[]) {
  const childEnv: Record<string, string> = { PATH: process.env['PATH'] ?? '', ...env };
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(process.execPath, [resolve(DIR, 'entrypoint.mjs'), ...command], {
      cwd: DIR,
      env: childEnv as NodeJS.ProcessEnv,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk: Buffer) => (stderr += String(chunk)));
    child.on('exit', (code) => done({ code, stdout, stderr }));
  });
}

/** What the child sees, without printing a value the test would then scan for. */
const PRINT_ENV = [
  process.execPath,
  '-e',
  'process.stdout.write(JSON.stringify({ url: process.env.DATABASE_URL === process.env.EXPECT_URL, key: process.env.API_KEY === process.env.EXPECT_KEY, release: process.env.MOTIR_FIXTURE_RELEASE ?? null }))',
];

describe('the fixture image entrypoint', () => {
  let stub: Awaited<ReturnType<typeof secretsManager>> | null = null;
  afterEach(async () => {
    await new Promise<void>((done) => (stub ? stub.server.close(() => done()) : done()));
    stub = null;
  });

  const aws = (url: string) => ({
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'AKIAFIXTURETEST',
    AWS_SECRET_ACCESS_KEY: 'fixture-test-secret',
    AWS_ENDPOINT_URL_SECRETS_MANAGER: url,
    AWS_MAX_ATTEMPTS: '1',
  });

  it('loads both secrets through GetSecretValue, the environment secret at its version, and runs the command with them', async () => {
    stub = await secretsManager({ [DB_ARN]: DB_SECRET, [ENV_ARN]: ENV_SECRET });
    const run = await entrypoint(
      {
        ...aws(stub.url),
        MOTIR_DATABASE_SECRET_ARN: DB_ARN,
        MOTIR_ENVIRONMENT_SECRET_ARN: ENV_ARN,
        MOTIR_ENVIRONMENT_SECRET_VERSION: VERSION,
        MOTIR_FIXTURE_RELEASE: '2',
        EXPECT_URL: URL,
        EXPECT_KEY: API_KEY,
      },
      PRINT_ENV,
    );
    expect(run).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(run.stdout)).toEqual({ url: true, key: true, release: '2' });
    expect(stub.calls.map((call) => call.target)).toEqual([
      'secretsmanager.GetSecretValue',
      'secretsmanager.GetSecretValue',
    ]);
    expect(stub.calls.map((call) => call.body)).toEqual([
      { SecretId: ENV_ARN, VersionId: VERSION },
      { SecretId: DB_ARN },
    ]);
  });

  it('with no ARN set — the container shape, a laptop — runs the command unchanged and passes its exit status through', async () => {
    const run = await entrypoint({}, [process.execPath, '-e', 'process.exit(7)']);
    expect(run).toEqual({ code: 7, stdout: '', stderr: '' });
  });

  it('exits 78 naming the variable when a secret cannot be read, without starting the command or printing a value', async () => {
    stub = await secretsManager({});
    const run = await entrypoint({ ...aws(stub.url), MOTIR_DATABASE_SECRET_ARN: DB_ARN }, [
      process.execPath,
      '-e',
      'process.stdout.write("started")',
    ]);
    expect(run.code).toBe(78);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe(
      'entrypoint: Could not read the secret MOTIR_DATABASE_SECRET_ARN names (ResourceNotFoundException)\n',
    );
    expect(run.stderr).not.toContain(API_KEY);
  });

  it('exits 64 with no command, and 127 when the command cannot be started', async () => {
    expect(await entrypoint({}, [])).toEqual({
      code: 64,
      stdout: '',
      stderr: 'entrypoint: no command to run\n',
    });
    const missing = await entrypoint({}, ['/nonexistent/motir-fixture-command']);
    expect(missing.code).toBe(127);
    expect(missing.stderr).toBe('entrypoint: /nonexistent/motir-fixture-command: ENOENT\n');
  });

  it('the image runs it before the CMD, ships the SDK, and trusts the Amazon RDS CA bundle', () => {
    const dockerfile = readFileSync(resolve(DIR, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('ENTRYPOINT ["node", "entrypoint.mjs"]');
    expect(dockerfile).toContain('CMD ["node", "server.mjs"]');
    expect(dockerfile).toMatch(/COPY server\.mjs environment\.mjs entrypoint\.mjs \.\//);
    expect(dockerfile).toContain(
      'ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-global-bundle.pem',
    );
    // Lambda runs the image as a non-root user, and ADD writes 0600.
    expect(dockerfile).toContain('chmod 0644 /app/rds-global-bundle.pem');
    expect(dockerfile).toContain('NODE_EXTRA_CA_CERTS=/app/rds-global-bundle.pem');
    const pkg = JSON.parse(readFileSync(resolve(DIR, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies['@aws-sdk/client-secrets-manager']).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
