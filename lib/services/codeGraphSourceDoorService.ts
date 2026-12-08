import {
  CodeGraphSourceNotFoundError,
  CodeGraphSourceUnavailableError,
} from '@/lib/codeGraph/errors';
import { verifySourceDoorToken } from '@/lib/codeGraph/sourceDoor';
import {
  getGitProvider,
  RepoTarballUrlNotRedirectedError,
  RepoTarballUrlUnsupportedError,
  requireRepoTarballUrlResolver,
} from '@/lib/git';

// THE CODE-GRAPH SOURCE DOOR — opening it (MOTIR-12694; the door itself is
// `lib/codeGraph/sourceDoor.ts`).
//
// One GET of the door, by the code graph's fetcher when a worker claims a job:
// verify the token, then resolve the host's archive link for the ONE repository
// and commit it names, NOW — so the link the fetcher follows is seconds old,
// however long the job waited. It reads no table: everything it needs is in the
// signed token.

/**
 * Host answers that mean the archive is not there, and will not be there on a
 * retry: the commit or repository is gone, or the host refuses it for good.
 * Every other status — a 5xx, a throttling 403/429, a 200 that should have been
 * a redirect — is the host being unavailable.
 */
const MISSING_STATUSES = new Set([404, 410, 422, 451]);

/** Why the host's link could not be resolved, as one of the two door errors. */
function doorErrorFor(err: unknown): Error {
  if (err instanceof RepoTarballUrlNotRedirectedError && MISSING_STATUSES.has(err.status)) {
    return new CodeGraphSourceNotFoundError(`host answered ${String(err.status)}`);
  }
  if (err instanceof RepoTarballUrlUnsupportedError) {
    return new CodeGraphSourceNotFoundError(`no archive capability on ${err.providerId}`);
  }
  // A host error message never carries the link; it is still reduced to its
  // class name, because the reason is logged.
  const name = err instanceof Error ? err.name : 'unknown error';
  return new CodeGraphSourceUnavailableError(name);
}

export const codeGraphSourceDoorService = {
  /**
   * The host's archive link for the commit `token` names, resolved now. Throws
   * `CodeGraphSourceNotFoundError` for a token that does not verify and for an
   * archive the host does not have, and `CodeGraphSourceUnavailableError` when
   * the host could not answer.
   */
  async open(token: string, now: Date = new Date()): Promise<{ location: string }> {
    const verdict = verifySourceDoorToken(token, now);
    if (!verdict.ok) {
      console.warn(`[code-graph-source-door] refused a token (${verdict.reason})`);
      throw new CodeGraphSourceNotFoundError(`token ${verdict.reason}`);
    }
    const { provider, installationId, owner, name, commit } = verdict.claims;
    try {
      const location = await requireRepoTarballUrlResolver(getGitProvider(provider))(
        installationId,
        owner,
        name,
        commit,
      );
      return { location };
    } catch (err) {
      const doorError = doorErrorFor(err);
      // The repository and commit are not secrets; the token and the link are,
      // and neither is in this line.
      console.warn(`[code-graph-source-door] ${owner}/${name}@${commit}: ${doorError.message}`);
      throw doorError;
    }
  },
};
