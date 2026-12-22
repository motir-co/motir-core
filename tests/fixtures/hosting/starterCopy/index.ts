// The starter copy fixture of the generation gate (MOTIR-13156), built like the
// write step's own (MOTIR-13153): a real git
// repository with a bare remote, `origin/HEAD` set, an author identity in its
// local config, and the starter's extension files. The files are kept with a
// `.fixture` suffix so no tool treats them as part of this package.

import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE = dirname(fileURLToPath(import.meta.url));

const LAYOUT: Record<string, string> = {
  'EXTENSION_POINTS.md': 'EXTENSION_POINTS.md.fixture',
  'prisma/schema/domain.prisma': 'domain.prisma.fixture',
  'prisma/schema/base.prisma': 'base.prisma.fixture',
  'messages/en.json': 'en.json.fixture',
  'messages/zh.json': 'zh.json.fixture',
  'prisma/migrations/20260101000000_init/migration.sql': 'migrations/init.sql.fixture',
  'prisma/migrations/migration_lock.toml': 'migrations/migration_lock.toml.fixture',
  'app/(authed)/(domain)/layout.tsx': 'layout.tsx.fixture',
  'features/index.ts': 'features-index.ts.fixture',
  'lib/llm/client.ts': 'llm-client.ts.fixture',
};

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

export interface StarterRepository {
  dir: string;
  remote: string;
  read: (path: string) => string;
  remoteHead: () => string;
  cleanup: () => void;
}

export function createStarterRepository(branch = 'main'): StarterRepository {
  const root = mkdtempSync(join(tmpdir(), 'starter-'));
  const remote = join(root, 'remote.git');
  const dir = join(root, 'copy');
  execFileSync('git', ['init', '--bare', '--initial-branch', branch, remote]);
  mkdirSync(dir);
  git(dir, 'init', '--initial-branch', branch);
  git(dir, 'config', 'user.name', 'Fixture Author');
  git(dir, 'config', 'user.email', 'fixture@example.test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  for (const [target, source] of Object.entries(LAYOUT)) {
    mkdirSync(dirname(join(dir, target)), { recursive: true });
    cpSync(join(FIXTURE, source), join(dir, target));
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', 'origin', branch);
  git(dir, 'fetch', '-q', 'origin');
  git(dir, 'remote', 'set-head', 'origin', branch);
  return {
    dir,
    remote,
    read: (path) => readFileSync(join(dir, path), 'utf8'),
    remoteHead: () => git(remote, 'rev-parse', branch),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export const writeInto = (dir: string, path: string, content: string): void => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
};
