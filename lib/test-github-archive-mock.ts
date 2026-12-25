// Node-only GitHub REPOSITORY-ARCHIVE boundary mock for E2E (Story MOTIR-8365 · MOTIR-13400).
//
// The expiry sweep of directly built apps archives the repository Motir created, in the JOB
// WORKER, through `lib/github/repoArchive.ts`: `PATCH /repos/{owner}/{repo}` with
// `{"archived": true}`. The repos seam keeps the repositories it made in a process-local map
// and is never mirrored into the worker, so there nothing answered that call and the shared
// agent refused it.
//
// Stateless, so a copy in any process agrees with every other: it answers that one call, for
// a repository of the provisioning org (`GITHUB_FALLBACK_ORG`), and journals it to a file the
// spec reads. Any other call falls through. The installation token the call carries is minted
// by the merge seam, which the worker installs too.

import { isMotirHostedOwner } from '@/lib/git/hostOwnership';
import { appendFixtureFileSync } from '@/lib/test-fixture-file';
import type { MockAgent } from 'undici';

export const GITHUB_ARCHIVE_JOURNAL_PATH_ENV = 'MOTIR_GITHUB_ARCHIVE_JOURNAL_PATH';

/** One archive the seam answered: a journal line. */
export interface GithubArchiveCall {
  owner: string;
  repo: string;
}

function repositoryOf(path: string): GithubArchiveCall | null {
  const m = /^\/repos\/([^/?]+)\/([^/?]+)$/.exec(path);
  if (!m) return null;
  const [owner, repo] = [decodeURIComponent(m[1]!), decodeURIComponent(m[2]!)];
  const org = (process.env['GITHUB_FALLBACK_ORG'] ?? '').trim();
  return isMotirHostedOwner(owner, org) ? { owner, repo } : null;
}

function isArchive(body: string): boolean {
  try {
    return (JSON.parse(body) as { archived?: unknown } | null)?.archived === true;
  } catch {
    return false;
  }
}

export function installGithubArchiveMock(agent: MockAgent): void {
  agent
    .get('https://api.github.com')
    .intercept({ method: 'PATCH', path: (p) => repositoryOf(p) !== null, body: isArchive })
    .reply((req: { path: string }) => {
      const call = repositoryOf(req.path)!;
      const journal = process.env[GITHUB_ARCHIVE_JOURNAL_PATH_ENV];
      if (journal) appendFixtureFileSync(journal, `${JSON.stringify(call)}\n`);
      return {
        statusCode: 200,
        data: { name: call.repo, full_name: `${call.owner}/${call.repo}`, archived: true },
        responseOptions: { headers: { 'content-type': 'application/json' } },
      };
    })
    .persist();
}
