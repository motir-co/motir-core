import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GENERATOR_COMMIT_EMAIL,
  GENERATOR_COMMIT_NAME,
  installRepositoryCredential,
} from '../../src/generation/generatorCredential.js';

const TOKEN = 'ghs_exampletoken123';
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function install(env: NodeJS.ProcessEnv = {}) {
  const stateDir = join(mkdtempSync(join(tmpdir(), 'gc-test-')), 'state');
  const credential = installRepositoryCredential({ token: TOKEN, stateDir, env });
  cleanups.push(() => credential.dispose());
  return { stateDir, credential, env };
}
const mode = (path: string) => statSync(path).mode & 0o777;

describe('installRepositoryCredential', () => {
  it('writes the token to a 0600 file and a helper only its owner can run', () => {
    const { stateDir } = install();
    expect(readFileSync(join(stateDir, 'repo-token'), 'utf8')).toBe(TOKEN);
    expect(mode(join(stateDir, 'repo-token'))).toBe(0o600);
    expect(mode(join(stateDir, 'git-credential-motir'))).toBe(0o700);
    expect(mode(join(stateDir, 'gitconfig'))).toBe(0o600);
  });

  it('names the helper and a fixed commit identity in a generated global git config', () => {
    const { stateDir, credential } = install();
    const config = readFileSync(credential.gitConfigPath, 'utf8');
    expect(credential.gitConfigPath).toBe(join(stateDir, 'gitconfig'));
    expect(config).toContain(`helper = ${join(stateDir, 'git-credential-motir')}`);
    expect(config).toContain(`name = ${GENERATOR_COMMIT_NAME}`);
    expect(config).toContain(`email = ${GENERATOR_COMMIT_EMAIL}`);
    expect(config).not.toContain(TOKEN);
  });

  it('removes the credential variable from the env and points git at the generated config', () => {
    const env: NodeJS.ProcessEnv = { MOTIR_GENERATION_REPO_TOKEN: TOKEN, KEEP: '1' };
    const { credential } = install(env);
    expect(env.MOTIR_GENERATION_REPO_TOKEN).toBeUndefined();
    expect(env.KEEP).toBe('1');
    expect(env.GIT_CONFIG_GLOBAL).toBe(credential.gitConfigPath);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(JSON.stringify(env)).not.toContain(TOKEN);
  });

  it('answers git for github.com from the file, and for no other host', () => {
    const { stateDir } = install();
    const helper = join(stateDir, 'git-credential-motir');
    const ask = (action: string, host: string) =>
      execFileSync(helper, [action], {
        // `store` never reads stdin, so writing to it races the helper's exit (EPIPE).
        input: action === 'get' ? `protocol=https\nhost=${host}\n\n` : '',
        encoding: 'utf8',
      });
    expect(ask('get', 'github.com')).toBe(`username=x-access-token\npassword=${TOKEN}\n`);
    expect(ask('get', 'example.com')).toBe('');
    expect(ask('store', 'github.com')).toBe('');
  });

  it('lets git itself read the token through the generated config', () => {
    const { credential } = install();
    const out = execFileSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        GIT_CONFIG_GLOBAL: credential.gitConfigPath,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    });
    expect(out).toContain(`password=${TOKEN}`);
  });

  it('removes the state directory on dispose, twice without harm', () => {
    const { stateDir, credential } = install();
    credential.dispose();
    expect(existsSync(stateDir)).toBe(false);
    expect(() => credential.dispose()).not.toThrow();
  });

  it('refuses a blank token', () => {
    expect(() =>
      installRepositoryCredential({ token: ' ', stateDir: join(tmpdir(), 'gc-blank'), env: {} }),
    ).toThrow('blank');
  });
});
