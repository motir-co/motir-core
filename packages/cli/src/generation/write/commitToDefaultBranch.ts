// The one commit that lands the generated files (MOTIR-13153): stage exactly the
// given paths, commit once, push once to the branch the checkout's origin/HEAD
// names. It uses git as the run already configured it — the credential helper
// and the author identity come from the run's own git config — so it reads,
// writes and forwards no token, adds no git client and makes no GitHub call. A
// failed commit or a rejected push leaves the checkout as it was found.

import { execFileSync } from 'node:child_process';
import { GenerationWriteError } from './errors.js';

export interface CommitInput {
  repositoryDir: string;
  /** Repo-relative paths: exactly the set committed. */
  paths: readonly string[];
  message: string;
}

export type CommitToDefaultBranch = (input: CommitInput) => string;

interface GitResult {
  ok: boolean;
  out: string;
}

function git(repositoryDir: string, args: readonly string[]): GitResult {
  try {
    const out = execFileSync('git', ['--literal-pathspecs', ...args], {
      cwd: repositoryDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { ok: true, out: out.trim() };
  } catch (error) {
    return { ok: false, out: String((error as { stderr: unknown }).stderr).trim() };
  }
}

function fail(code: 'commit_failed' | 'push_failed', what: string, result: GitResult): never {
  throw new GenerationWriteError(code, `${what}: ${result.out.split('\n')[0] ?? ''}`.trim());
}

/** The default branch the checkout's origin/HEAD names. */
function defaultBranch(repositoryDir: string): string {
  const head = git(repositoryDir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (!head.ok || !head.out.startsWith('origin/')) {
    return fail('commit_failed', 'The default branch cannot be told from the checkout', head);
  }
  return head.out.slice('origin/'.length);
}

/** The commit the checkout stands on. */
export function headCommit(repositoryDir: string): string {
  const head = git(repositoryDir, ['rev-parse', 'HEAD']);
  if (!head.ok) return fail('commit_failed', 'The checkout has no commit', head);
  return head.out;
}

export const commitToDefaultBranch: CommitToDefaultBranch = ({ repositoryDir, paths, message }) => {
  const branch = defaultBranch(repositoryDir);
  const current = git(repositoryDir, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (current.out !== branch) {
    return fail(
      'commit_failed',
      `The checkout is on "${current.out}", not the default branch "${branch}"`,
      current,
    );
  }
  const before = git(repositoryDir, ['rev-parse', 'HEAD']);
  if (!before.ok) return fail('commit_failed', 'The checkout has no commit to build on', before);
  const staged = git(repositoryDir, ['add', '--', ...paths]);
  if (!staged.ok) return fail('commit_failed', 'The files could not be staged', staged);
  const committed = git(repositoryDir, ['commit', '--quiet', '-m', message, '--', ...paths]);
  if (!committed.ok) {
    git(repositoryDir, ['reset', '--quiet', '--mixed', before.out]);
    return fail('commit_failed', 'The commit was refused', committed);
  }
  const sha = git(repositoryDir, ['rev-parse', 'HEAD']).out;
  const pushed = git(repositoryDir, ['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`]);
  if (!pushed.ok) {
    git(repositoryDir, ['reset', '--quiet', '--mixed', before.out]);
    return fail('push_failed', 'The push was rejected', pushed);
  }
  return sha;
};
