import { mintInstallationToken } from '@/lib/github/appAuth';
import { githubFetch } from '@/lib/github/githubFetch';
import { errorDetail } from '@/lib/github/repoDeletion';

// Archiving a repository on GitHub (Story MOTIR-8365 · MOTIR-13397) — the one module that
// asks GitHub to make a repository read-only, in the shape of its sibling
// `lib/github/actionsPermissions.ts`: the host mechanics live here and none of the row
// bookkeeping does. Services import it directly; routes never do.
//
// It is NOT on the `GitProvider` seam: Motir archives only repositories it created in its own
// GitHub org, so there is no second host to dispatch to.

const GITHUB_API = 'https://api.github.com';

/** Every failure this module raises. No raw GitHub body ever escapes. */
export class RepoArchiveError extends Error {
  readonly code = 'REPO_ARCHIVE_FAILED' as const;
  constructor(
    readonly status: number | null,
    readonly detail: string,
  ) {
    super(
      status === null
        ? `GitHub could not be reached while archiving the repository (${detail}).`
        : `GitHub refused to archive the repository (HTTP ${status}${detail ? `: ${detail}` : ''}).`,
    );
    this.name = 'RepoArchiveError';
  }
}

export interface ArchiveMotirRepositoryInput {
  /** GitHub's numeric installation id, NOT the mirror row's `installationId`, which is a
   *  foreign key GitHub never issued (MOTIR-10062). */
  installationId: string;
  owner: string;
  repo: string;
}

/**
 * Archive one repository. A repeat is a success: GitHub answers 200 for an archived one, or
 * 403 saying it is archived and read-only. So is a 404: the repository was deleted, or moved
 * out of Motir's org, and there is nothing left to archive. Anything else throws
 * {@link RepoArchiveError}.
 */
export async function archiveMotirRepository(input: ArchiveMotirRepositoryInput): Promise<void> {
  let res: Response;
  try {
    const { token } = await mintInstallationToken(input.installationId, 'provisioning');
    const path = `${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
    res = await githubFetch('repoArchive', `${GITHUB_API}/repos/${path}`, {
      method: 'PATCH',
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'motir',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ archived: true }),
    });
  } catch (err) {
    throw new RepoArchiveError(null, err instanceof Error ? err.message : 'unknown');
  }
  if (res.ok || res.status === 404) return;
  const detail = await errorDetail(res);
  if (res.status === 403 && /\barchived\b/i.test(detail)) return;
  throw new RepoArchiveError(res.status, detail);
}
