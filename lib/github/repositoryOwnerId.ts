import { ownedOrgTargetFor } from '@/lib/ciMetering/ownedOrgs';
import { githubFetch } from '@/lib/github/githubFetch';
import { resolveOrgAuth } from '@/lib/github/orgTarget';

// The OWNER ID of a GitHub repository (Story MOTIR-9794 · MOTIR-10010) — what an
// AWS tenant account's push roles bind their GitHub-OIDC trust to, beside the
// repository's own id. Motir stores the repository id (`GithubRepo.repoId`) but
// not its owner's, so this asks GitHub by the immutable repository id. A hosted
// repository is always one Motir provisioned (a customer repository is never
// hosted), so a Motir Studio installation can read it — but WHICH installation
// is the org the repository lives in (MOTIR-12469). Since MOTIR-8966 a tenant's
// repositories are created in its ASSIGNED Motir-owned org through that org's own
// installation, and the fallback org's installation cannot see them (GitHub
// answers 404). So the read goes through `ownedOrgTargetFor(owner)`, the same
// door the collaborator invite uses: a fleet account's org gets that account's
// recorded installation, and the fallback org (or an owner Motir does not own)
// gets `provisioningAuth()`, exactly as before. No App is guessed from a login:
// the target is the installation the account row records. A LEAF PRIMITIVE in
// the `lib/github/appAuth.ts` sense: services import it.

const GITHUB_API = 'https://api.github.com';

/** GitHub refused or was unreachable while reading a repository's owner. Carries
 *  the status and a short detail, never the raw body. */
export class RepositoryOwnerIdApiError extends Error {
  readonly code = 'REPOSITORY_OWNER_ID_API_FAILED' as const;
  constructor(
    readonly status: number | null,
    detail: string,
  ) {
    super(
      status === null
        ? `GitHub could not be reached while reading a repository's owner (${detail}).`
        : `GitHub refused a repository read (HTTP ${status}${detail ? `: ${detail}` : ''}).`,
    );
    this.name = 'RepositoryOwnerIdApiError';
  }
}

/** The numeric id of the account that owns repository `repositoryId`, as a
 *  string, read through the installation of `ownerLogin`'s org — the owner login
 *  Motir mirrored when it created the repository. Anything but a readable
 *  repository with a numeric owner id throws; a fleet org whose token cannot be
 *  minted throws `OrgTargetAuthError`, never a retry against the fallback org. */
export async function githubRepositoryOwnerId(
  repositoryId: string,
  ownerLogin: string | null,
): Promise<string> {
  const { token } = await resolveOrgAuth(await ownedOrgTargetFor(ownerLogin));
  let res: Response;
  try {
    res = await githubFetch(
      'repositoryOwnerId',
      `${GITHUB_API}/repositories/${encodeURIComponent(repositoryId)}`,
      {
        method: 'GET',
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'motir',
          authorization: `Bearer ${token}`,
        },
      },
    );
  } catch (err) {
    throw new RepositoryOwnerIdApiError(null, err instanceof Error ? err.message : 'unknown');
  }
  if (!res.ok) throw new RepositoryOwnerIdApiError(res.status, '');
  let body: { owner?: { id?: unknown } } | null;
  try {
    body = (await res.json()) as { owner?: { id?: unknown } } | null;
  } catch {
    throw new RepositoryOwnerIdApiError(res.status, 'a non-JSON body');
  }
  const id = body?.owner?.id;
  if (typeof id !== 'number' || !Number.isInteger(id)) {
    throw new RepositoryOwnerIdApiError(res.status, 'no numeric owner id');
  }
  return String(id);
}

/**
 * The numeric id of the GitHub account (a user or an organisation) named
 * `login`, as a string (MOTIR-12131) — what the takeover handover's deploy role
 * binds as the destination owner, because an id survives a rename and a login
 * does not. `GET /users/{login}` answers organisations too. Anything but a
 * readable account with a numeric id throws.
 */
export async function githubAccountIdOfLogin(login: string): Promise<string> {
  const { token } = await resolveOrgAuth();
  let res: Response;
  try {
    res = await githubFetch(
      'repositoryOwnerId',
      `${GITHUB_API}/users/${encodeURIComponent(login)}`,
      {
        method: 'GET',
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'motir',
          authorization: `Bearer ${token}`,
        },
      },
    );
  } catch (err) {
    throw new RepositoryOwnerIdApiError(null, err instanceof Error ? err.message : 'unknown');
  }
  if (!res.ok) throw new RepositoryOwnerIdApiError(res.status, '');
  let body: { id?: unknown } | null;
  try {
    body = (await res.json()) as { id?: unknown } | null;
  } catch {
    throw new RepositoryOwnerIdApiError(res.status, 'a non-JSON body');
  }
  const id = body?.id;
  if (typeof id !== 'number' || !Number.isInteger(id)) {
    throw new RepositoryOwnerIdApiError(res.status, 'no numeric account id');
  }
  return String(id);
}
