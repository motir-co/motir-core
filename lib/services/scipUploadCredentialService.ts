import type { ServiceContext } from '@/lib/workItems/serviceContext';
import {
  withSystemContext,
  withWorkspaceServiceContext,
  type TransactionBudget,
} from '@/lib/workspaces/context';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { hostInstallationIdOf } from '@/lib/services/projectRepoTakeoverService';
import {
  repositoryActionsConfigClient,
  type RepositoryCoordinates,
} from '@/lib/github/repositoryActionsConfig';
import { isMotirHostedOwner } from '@/lib/git/hostOwnership';
import { motirOwnedOrgLogins } from '@/lib/ciMetering/ownedOrgs';
import { isMotirAiConfigured } from '@/lib/ai/availability';
import {
  listCodeGraphUploadCredentials,
  mintCodeGraphUploadCredential,
  revokeCodeGraphUploadCredential,
  type CodeGraphUploadCredentialScope,
} from '@/lib/ai/motirAiClient';
import {
  MotirAiBadRequestError,
  MotirAiCodeGraphRefusedError,
  MotirAiUnavailableError,
} from '@/lib/ai/errors';
import {
  SCIP_UPLOAD_TOKEN_SECRET,
  SCIP_UPLOAD_VARIABLES,
} from '@/lib/codeGraph/scipUploadActionsNames';
import {
  ProjectRepoInvalidFieldError,
  ProjectRepoNotFoundError,
  ScipUploadCredentialManagedError,
  ScipUploadCredentialRefusedError,
} from '@/lib/projectRepos/errors';
import type {
  MintedScipUploadCredentialDto,
  RevokedScipUploadCredentialDto,
  ScipUploadCredentialDto,
} from '@/lib/dto/scipUploadCredentials';

// A REPOSITORY'S SCIP UPLOAD CREDENTIALS (Story MOTIR-12262 · MOTIR-12339; design
// `design/repository-set/design-notes.md` §20).
//
// A repository's own CI uploads its SCIP index straight to the code graph with an
// upload credential. motir-core only ever calls motir-ai for one (its three
// `/v1/code-graph/upload-credentials` routes): it never holds the code graph's
// operator token and never sees an upload's bytes.
//
// Who owns the credential depends on the repository:
//
//   IMPORTED  (an organisation repository, reached through motir-integration) — a
//             person who manages the project's repositories mints a named credential,
//             sees its token ONCE in the mint's answer, lists and revokes. Motir writes
//             nothing into the repository, and the token is written to no row and no
//             log line.
//   HOSTED    (a repository Motir hosts) — Motir mints, installs and keeps the
//             credential itself (`scipUploadManagedCredentialService`, MOTIR-12357),
//             and it has no person-facing surface: a person's mint, list and revoke
//             are refused `scip_upload_credential_managed_by_motir` after the
//             permission check and before any outbound call.
//
// The takeover saga's step (`removeFromRepository`) ends Motir's hold on a hosted
// repository's credential before the transfer: the Actions values go, then every
// live credential is revoked at the code graph — nobody else holds their tokens.

/**
 * The transaction that holds the row lock across the GitHub secret write.
 *
 * It does network work on purpose — the lock is what keeps the secret and the
 * recorded installed id naming the same credential under concurrent mints — so the
 * Prisma default (5 s) is not a budget it can live in: one secret write is two GitHub
 * calls (the public key, then the PUT). 45 s covers a slow GitHub with room; a second
 * install on the same row waits for the first, never longer. Used by the hosted
 * maintenance (MOTIR-12357), which installs under the row lock.
 */
export const ACTIONS_WRITE_BUDGET: TransactionBudget = { timeoutMs: 45_000, maxWaitMs: 10_000 };

/** The row as the three calls need it. */
interface CredentialRow {
  id: string;
  projectId: string;
  workspaceId: string;
  scipUploadInstalledCredentialId: string | null;
  githubRepo: { installationId: string; owner: string; name: string } | null;
}

/** What a call needs to know about the row's repository. */
interface RepositoryTarget {
  row: CredentialRow;
  scope: CodeGraphUploadCredentialScope;
  /** True when Motir hosts the repository, so its Actions are Motir's to write. */
  hosted: boolean;
}

/** Translate motir-ai's answers into the room's refusals; everything else rethrows. */
function refusalOf(err: unknown): unknown {
  if (err instanceof MotirAiCodeGraphRefusedError) {
    return new ScipUploadCredentialRefusedError(err.problemCode);
  }
  if (err instanceof MotirAiUnavailableError) {
    return new ScipUploadCredentialRefusedError('codegraph_unavailable');
  }
  return err;
}

async function callAi<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw refusalOf(err);
  }
}

/** Read the row, assert `repository:manage` on its project, and resolve its
 *  repository. A row with no realized repository is the not-registered refusal,
 *  answered here with no motir-ai call. */
async function targetOf(rowId: string, ctx: ServiceContext): Promise<RepositoryTarget> {
  const found = await withWorkspaceServiceContext(ctx.workspaceId, async (tx) => {
    const row = await projectRepoRepository.findById(rowId, ctx.workspaceId, tx);
    if (!row) return null;
    const organizationId = await workspaceRepository.findOrganizationId(row.workspaceId, tx);
    return { row, organizationId };
  });
  if (!found) throw new ProjectRepoNotFoundError(rowId);
  const { row, organizationId } = found;
  await projectAccessService.assertPermission(row.projectId, ctx, 'repository:manage');
  if (!row.githubRepo || !organizationId) {
    throw new ScipUploadCredentialRefusedError('codegraph_repository_not_registered');
  }
  return {
    row,
    scope: {
      coreOrganizationId: organizationId,
      repoRef: `${row.githubRepo.owner}/${row.githubRepo.name}`,
    },
    hosted: isMotirHostedOwner(row.githubRepo.owner, await motirOwnedOrgLogins()),
  };
}

/** The provisioning App's address for a hosted repository's Actions. */
export async function coordinatesOf(
  githubRepo: NonNullable<CredentialRow['githubRepo']>,
): Promise<RepositoryCoordinates> {
  return {
    installationId: await hostInstallationIdOf(githubRepo.installationId),
    owner: githubRepo.owner,
    repo: githubRepo.name,
  };
}

/** Delete the secret and both variables. Each delete is `absent` on a 404, so a
 *  repeat is free. */
async function deleteFromActions(coordinates: RepositoryCoordinates): Promise<void> {
  await repositoryActionsConfigClient.deleteSecret(coordinates, SCIP_UPLOAD_TOKEN_SECRET);
  for (const name of SCIP_UPLOAD_VARIABLES) {
    await repositoryActionsConfigClient.deleteVariable(coordinates, name);
  }
}

export const scipUploadCredentialService = {
  /**
   * Mint ONE named upload credential for an IMPORTED row's repository. The answer
   * carries the token once; nothing is written into the repository.
   *
   * @throws ProjectRepoInvalidFieldError for a blank or refused name (422).
   * @throws ScipUploadCredentialManagedError on a hosted row; no outbound call.
   * @throws ScipUploadCredentialRefusedError for the three refusals; nothing written.
   */
  async mint(
    rowId: string,
    input: { name: string },
    ctx: ServiceContext,
  ): Promise<MintedScipUploadCredentialDto> {
    const name = input.name.trim();
    if (name.length === 0) {
      throw new ProjectRepoInvalidFieldError('name', 'the credential needs a name');
    }
    const target = await targetOf(rowId, ctx);
    if (target.hosted) throw new ScipUploadCredentialManagedError();

    let minted;
    try {
      minted = await mintCodeGraphUploadCredential({ ...target.scope, name });
    } catch (err) {
      // motir-ai's bound on the name (its length) is its own; its refusal is the
      // room's invalid-field answer, not a 500.
      if (
        err instanceof MotirAiBadRequestError &&
        !(err instanceof MotirAiCodeGraphRefusedError) &&
        (err.httpStatus === 400 || err.httpStatus === 422)
      ) {
        throw new ProjectRepoInvalidFieldError('name', err.detail);
      }
      throw refusalOf(err);
    }
    // motir-ai's mint answers no creation time; the credential was made inside this
    // request, so the moment its answer arrived stands for it until the next list
    // reads the code graph's own.
    const createdAt = new Date().toISOString();

    return {
      credentialId: minted.credentialId,
      name: minted.name,
      displayPrefix: minted.displayPrefix,
      createdAt,
      revokedAt: null,
      token: minted.token,
      repositoryId: minted.repositoryId,
      uploadUrl: minted.uploadUrl,
    };
  },

  /**
   * An IMPORTED row's credentials as the code graph lists them.
   *
   * @throws ScipUploadCredentialManagedError on a hosted row; no outbound call. A
   *         hosted repository's credential is Motir's own and has no surface.
   */
  async list(rowId: string, ctx: ServiceContext): Promise<ScipUploadCredentialDto[]> {
    const target = await targetOf(rowId, ctx);
    if (target.hosted) throw new ScipUploadCredentialManagedError();
    const credentials = await callAi(() => listCodeGraphUploadCredentials(target.scope));
    return credentials.map((credential) => ({
      credentialId: credential.credentialId,
      name: credential.name,
      displayPrefix: credential.displayPrefix,
      createdAt: credential.createdAt,
      revokedAt: credential.revokedAt,
    }));
  },

  /**
   * Revoke one credential of an IMPORTED row's repository.
   *
   * @throws ScipUploadCredentialManagedError on a hosted row; no outbound call.
   * @throws ScipUploadCredentialRefusedError for the refusals.
   */
  async revoke(
    rowId: string,
    credentialId: string,
    ctx: ServiceContext,
  ): Promise<RevokedScipUploadCredentialDto> {
    const target = await targetOf(rowId, ctx);
    if (target.hosted) throw new ScipUploadCredentialManagedError();
    const answer = await callAi(() =>
      revokeCodeGraphUploadCredential({ ...target.scope, credentialId }),
    );
    return { credentialId: answer.credentialId, revoked: answer.revoked };
  },

  /**
   * The takeover saga's step (MOTIR-12339): before the transfer, while the
   * provisioning App still reaches the repository, end Motir's hold on a hosted
   * repository's upload credential, in this order:
   *
   *   1. delete the secret and both variables — unconditionally, each `absent` on a
   *      404, so a retry is free;
   *   2. clear the row's installed id;
   *   3. revoke at the code graph EVERY live credential motir-ai lists for the
   *      repository. Every credential of a hosted repository is Motir's and nobody
   *      holds its token, so none should outlive the hand-over — including one a
   *      maintenance pass minted and had not installed yet.
   *
   * A list refused `codegraph_repository_not_registered` has nothing to revoke. Any
   * other failure (`codegraph_unavailable` included) throws, so the saga marks the
   * takeover failed and refuses the transfer; the Actions values are already gone,
   * and a retry repeats the free deletes and revokes what is still live.
   * A row with no realized repository, or one Motir does not host, has nothing here.
   */
  async removeFromRepository(rowId: string): Promise<void> {
    const subject = await withSystemContext(async (tx) => {
      const row = await projectRepoRepository.findScipUploadSubjectInTx(rowId, tx);
      if (!row) return null;
      const organizationId = await workspaceRepository.findOrganizationId(row.workspaceId, tx);
      return { row, organizationId };
    });
    if (!subject?.row.githubRepo) return;
    const { row, organizationId } = subject;
    const githubRepo = row.githubRepo!;
    if (!isMotirHostedOwner(githubRepo.owner, await motirOwnedOrgLogins())) return;

    await deleteFromActions(await coordinatesOf(githubRepo));
    await withWorkspaceServiceContext(row.workspaceId, (tx) =>
      projectRepoRepository.setScipUploadInstalledCredential(row.id, null, tx),
    );

    // A deployment with no motir-ai has no code graph to have minted a credential
    // in, so there is nothing to revoke — and a takeover must not stop on one.
    if (!organizationId || !isMotirAiConfigured()) return;
    const scope: CodeGraphUploadCredentialScope = {
      coreOrganizationId: organizationId,
      repoRef: `${githubRepo.owner}/${githubRepo.name}`,
    };
    let credentials;
    try {
      credentials = await callAi(() => listCodeGraphUploadCredentials(scope));
    } catch (err) {
      if (
        err instanceof ScipUploadCredentialRefusedError &&
        err.code === 'codegraph_repository_not_registered'
      ) {
        return;
      }
      throw err;
    }
    for (const credential of credentials) {
      if (credential.revokedAt !== null) continue;
      await callAi(() =>
        revokeCodeGraphUploadCredential({ ...scope, credentialId: credential.credentialId }),
      );
    }
  },
};
