// The repository write credential of a generator run (MOTIR-13159).
//
// Same shape as a hosted run's git access (`hostedGit.ts`): a 0600 state file, a
// credential helper named in a generated global git config, and the token never
// in a child's environment. It differs in one place: a generator job has no
// dispatch run, so there is no route to ask; the helper here reads the one 0600
// token file the job handed over.

import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The variable the job puts the write credential in; removed from `env` here. */
export const REPO_TOKEN_ENV = 'MOTIR_GENERATION_REPO_TOKEN';

/** The user name GitHub expects beside an installation token. */
const TOKEN_USERNAME = 'x-access-token';

/** The identity the run commits as: the job sends none, and a run has no person. */
export const GENERATOR_COMMIT_NAME = 'Motir';
export const GENERATOR_COMMIT_EMAIL = 'noreply@motir.co';

export interface InstalledCredential {
  /** The generated global git config; set as `GIT_CONFIG_GLOBAL` in `env`. */
  gitConfigPath: string;
  /** Remove the state directory, token file included. Safe to call twice. */
  dispose(): void;
}

export interface InstallCredentialInput {
  token: string;
  /** A directory this call creates and `dispose` removes. */
  stateDir: string;
  /** The environment the run hands to every child; edited in place. */
  env: NodeJS.ProcessEnv;
}

export function installRepositoryCredential(input: InstallCredentialInput): InstalledCredential {
  const { token, stateDir, env } = input;
  if (token.trim() === '') throw new Error('the repository write credential is blank');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tokenFile = join(stateDir, 'repo-token');
  const helper = join(stateDir, 'git-credential-motir');
  const gitConfigPath = join(stateDir, 'gitconfig');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  // Answers only `get`, for GitHub, from the token file; never prints the token elsewhere.
  writeFileSync(
    helper,
    [
      '#!/bin/sh',
      '[ "$1" = "get" ] || exit 0',
      'host=""',
      'while IFS= read -r line; do',
      '  case "$line" in host=*) host="${line#host=}";; "") break;; esac',
      'done',
      '[ "$host" = "github.com" ] || exit 0',
      `printf 'username=${TOKEN_USERNAME}\\npassword=%s\\n' "$(cat '${tokenFile}')"`,
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  chmodSync(helper, 0o700);
  writeFileSync(
    gitConfigPath,
    [
      '[credential]',
      '\thelper =',
      `\thelper = ${helper}`,
      '\tinteractive = never',
      '[user]',
      `\tname = ${GENERATOR_COMMIT_NAME}`,
      `\temail = ${GENERATOR_COMMIT_EMAIL}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  delete env[REPO_TOKEN_ENV];
  env.GIT_CONFIG_GLOBAL = gitConfigPath;
  env.GIT_TERMINAL_PROMPT = '0';
  return {
    gitConfigPath,
    dispose: () => rmSync(stateDir, { recursive: true, force: true }),
  };
}
