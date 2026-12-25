import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  GITHUB_ARCHIVE_JOURNAL_PATH_ENV,
  type GithubArchiveCall,
} from '@/lib/test-github-archive-mock';

// THE SPEC'S HALF of `lib/test-github-archive-mock.ts` (Story MOTIR-8365 · MOTIR-13400): the
// journal of the repositories the job worker asked GitHub to archive.

function journalPath(): string {
  const path = process.env[GITHUB_ARCHIVE_JOURNAL_PATH_ENV];
  if (!path) throw new Error(`${GITHUB_ARCHIVE_JOURNAL_PATH_ENV} is not set: the acceptance lane?`);
  return path;
}

export function resetGithubArchiveJournal(): void {
  writeFileSync(journalPath(), '');
}

/** Every archive answered so far, oldest first. */
export function readGithubArchiveJournal(): GithubArchiveCall[] {
  if (!existsSync(journalPath())) return [];
  return readFileSync(journalPath(), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as GithubArchiveCall);
}
