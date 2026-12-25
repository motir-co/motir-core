// MOTIR-13493 — the direct-build image's entry point, run as the container runs
// it, with stand-ins for Docker, curl and the daemon on PATH. Its exit code is all
// its caller reads, so the script and `DIRECT_BUILD_EXIT` are held together here;
// `infra/direct-build/smoke.sh` runs the same script against a real daemon.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DIRECT_BUILD_EXIT } from '@/lib/hosting/directBuildImage';

const SCRIPT = resolve(process.cwd(), 'infra/direct-build/entrypoint.sh');
const REF = '212859366014.dkr.ecr.us-east-1.amazonaws.com/mh/r1/production:abc';
const PASSWORD = 'registry-password-never-printed';
const SOURCE_URL = 'https://codeload.example.com/a.tar.gz?token=link-never-printed';
const ENV = {
  SOURCE_URL,
  IMAGE_REF: REF,
  REGISTRY: '212859366014.dkr.ecr.us-east-1.amazonaws.com',
  REGISTRY_USERNAME: 'AWS',
  REGISTRY_PASSWORD: PASSWORD,
};

let root: string;
let bin: string;
let archive: string;

function stub(name: string, body: string): void {
  const path = join(bin, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'direct-build-entry-'));
  bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(join(root, 'src/app-abc'), { recursive: true });
  writeFileSync(join(root, 'src/app-abc/Dockerfile'), 'FROM scratch\n');
  archive = join(root, 'source.tar.gz');
  spawnSync('tar', ['-czf', archive, '-C', join(root, 'src'), 'app-abc']);
  stub(
    'curl',
    `cat > "$CALLS/curl.stdin"
[ "\${FAIL:-}" = fetch ] && exit 22
while [ $# -gt 0 ]; do [ "$1" = --output ] && out="$2"; shift; done
if [ "\${FAIL:-}" = archive ]; then echo junk > "$out"; else cp "$ARCHIVE" "$out"; fi`,
  );
  stub('motir-start-dockerd', `[ "\${FAIL:-}" != daemon ]`);
  stub(
    'docker',
    `echo "$*" >> "$CALLS/docker"
if [ "$1" = buildx ]; then
  env > "$CALLS/build.env"
  ls "\${@: -1}" > "$CALLS/context"
fi
[ "$1" = login ] && cat > "$CALLS/login.stdin"
[ "\${FAIL:-}" != "$1" ]`,
  );
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function run(fail = '', env: Record<string, string> = ENV) {
  const calls = mkdtempSync(join(root, 'calls-'));
  const result = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      NODE_ENV: 'test',
      PATH: `${bin}:${process.env['PATH']}`,
      TMPDIR: calls,
      CALLS: calls,
      ARCHIVE: archive,
      FAIL: fail,
      ...env,
    },
  });
  const read = (name: string) => {
    try {
      return readFileSync(join(calls, name), 'utf8');
    } catch {
      return null;
    }
  };
  return { code: result.status, output: result.stdout + result.stderr, read };
}

describe('the direct-build entry point', () => {
  it('builds one platform with no attestation, logs in on stdin and pushes', () => {
    const { code, output, read } = run();
    expect(output).toContain('pushed');
    expect(code).toBe(DIRECT_BUILD_EXIT.PUSHED);
    const [build, login, push, ...more] = read('docker')!.trim().split('\n');
    expect(build).toMatch(/^buildx build --platform linux\/amd64 --provenance=false /);
    expect(build).toContain(`--tag ${REF}`);
    expect(login).toBe(`login --username AWS --password-stdin ${ENV.REGISTRY}`);
    expect(push).toBe(`push --quiet ${REF}`);
    expect(more).toEqual([]);
    expect(read('login.stdin')).toBe(PASSWORD);
    // The archive's own top directory is dropped: the build context is the app.
    expect(read('context')).toBe('Dockerfile\n');
  });

  it('gives the build no secret, and prints none', () => {
    const { output, read } = run();
    for (const secret of [PASSWORD, 'link-never-printed']) {
      expect(output).not.toContain(secret);
      expect(read('build.env')).not.toContain(secret);
      expect(read('docker')).not.toContain(secret);
    }
    expect(read('curl.stdin')).toBe(`url = "${SOURCE_URL}"\n`);
  });

  it.each([
    ['fetch', DIRECT_BUILD_EXIT.FETCH],
    ['archive', DIRECT_BUILD_EXIT.FETCH],
    ['daemon', DIRECT_BUILD_EXIT.UNEXPECTED],
    ['buildx', DIRECT_BUILD_EXIT.BUILD],
    ['login', DIRECT_BUILD_EXIT.CREDENTIAL_REFUSED],
    ['push', DIRECT_BUILD_EXIT.PUSH],
  ])('answers a failed %s with its own exit code and no secret', (fail, expected) => {
    const { code, output } = run(fail);
    expect(code).toBe(expected);
    expect(output).toContain('FAILED');
    expect(output).not.toContain(PASSWORD);
    expect(output).not.toContain('link-never-printed');
  });

  it.each(Object.keys(ENV))('refuses to start without %s', (name) => {
    const { code, read } = run('', { ...ENV, [name]: '' });
    expect(code).toBe(DIRECT_BUILD_EXIT.CONFIG);
    expect(read('docker')).toBeNull();
  });
});
