import type { ApplicationAccessDto } from '@/lib/dto/applicationAccess';
import { deployEligibilityRefusal } from '@/lib/hosting/deployEligibility';
import {
  ApplicationAccessNotPermittedError,
  ApplicationNotFoundError,
  CustomerRepositoryNotDeployableError,
  NoProductionApplicationError,
} from '@/lib/hosting/errors';
import {
  NotProjectAdminError,
  PermissionDeniedError,
  ProjectNotFoundError,
} from '@/lib/projects/errors';
import {
  applicationAccessOf,
  type ApplicationAccess,
} from '@/lib/publicAddresses/applicationAccess';
import { hostedApplicationRepository } from '@/lib/repositories/hostedApplicationRepository';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import { projectAccessService, type AccessActorContext } from '@/lib/services/projectAccessService';
import { bindWorkspaceContext, withSystemContext } from '@/lib/workspaces/context';

// WHO MAY OPEN A HOSTED APPLICATION (MOTIR-12966): read it, and change it for a
// project administrator. The host contract reads the stored value on every
// answer (`hostedApplicationRepository.findForHostContract`), so a change holds
// for its next read with no redeploy — within the contract's own 30-second cache
// bound, which this does not change.
//
// Unlike the idle policy, a change is not a deploy: nothing is redeployed, so
// the takeover's release freeze does not apply and the setting stays readable
// and changeable on an application that is being handed over.
//
// ⚠️ A customer repository has no hosted application and no setting (Decision
// MOTIR-5769, D1): reads and writes refuse it. Pull-request previews stay
// members-only always; they are not hosted applications and never reach here.

export interface ReadApplicationAccessInput {
  projectRepositoryId: string;
  /** Whether the viewer may change it — the caller's permission read. */
  isAdministrator: boolean;
}

export interface SetApplicationAccessInput {
  projectRepositoryId: string;
  access: ApplicationAccess;
  actor: AccessActorContext;
}

/** The repository's project, refusing an unknown repository and a customer one. */
async function projectIdOf(projectRepositoryId: string): Promise<string> {
  const repo = await withSystemContext((tx) =>
    projectRepoRepository.findDeployFactsInTx(projectRepositoryId, tx),
  );
  if (!repo) throw new ApplicationNotFoundError(projectRepositoryId);
  if (deployEligibilityRefusal(repo) === 'customer_repository') {
    throw new CustomerRepositoryNotDeployableError(projectRepositoryId);
  }
  return repo.projectId;
}

/** The stored access, read as the contract reads it (failing closed). */
async function storedAccess(applicationId: string): Promise<ApplicationAccess> {
  const stored = await withSystemContext((tx) =>
    hostedApplicationRepository.findAccessById(applicationId, tx),
  );
  return applicationAccessOf(stored);
}

/** The repository's application's access and whether the viewer may change it.
 *  No application yet ⇒ no access. */
async function readApplicationAccess(
  input: ReadApplicationAccessInput,
): Promise<ApplicationAccessDto> {
  await projectIdOf(input.projectRepositoryId);
  const app = await hostedApplicationService.getApplicationForRepositorySystem(
    input.projectRepositoryId,
  );
  if (!app) return { access: null, editable: false };
  return { access: await storedAccess(app.id), editable: input.isAdministrator };
}

async function assertMayChange(
  projectId: string,
  projectRepositoryId: string,
  actor: AccessActorContext,
): Promise<void> {
  try {
    await projectAccessService.assertPermission(projectId, actor, 'project:administer');
  } catch (error) {
    if (
      error instanceof NotProjectAdminError ||
      error instanceof PermissionDeniedError ||
      error instanceof ProjectNotFoundError
    ) {
      throw new ApplicationAccessNotPermittedError(projectRepositoryId);
    }
    throw error;
  }
}

/** Store the access under the application's workspace, taken from its stored
 *  row and never from input. */
async function store(applicationId: string, access: ApplicationAccess): Promise<void> {
  await withSystemContext(async (tx) => {
    if (!(await hostedApplicationRepository.lockForUpdate(applicationId, tx))) {
      throw new ApplicationNotFoundError(applicationId);
    }
    const row = (await hostedApplicationRepository.findById(applicationId, tx))!;
    await bindWorkspaceContext(tx, row.workspaceId);
    await hostedApplicationRepository.setAccess(applicationId, access, tx);
  });
}

/**
 * Change who may open the repository's application, for a project
 * administrator. Answers the access now stored. Every refusal is typed and
 * changes nothing.
 */
async function setApplicationAccess(
  input: SetApplicationAccessInput,
): Promise<ApplicationAccessDto> {
  const { projectRepositoryId, access, actor } = input;
  const projectId = await projectIdOf(projectRepositoryId);
  const app = await hostedApplicationService.getApplicationForRepositorySystem(projectRepositoryId);
  if (!app) throw new NoProductionApplicationError(projectRepositoryId);
  await assertMayChange(projectId, projectRepositoryId, actor);
  await store(app.id, access);
  return readApplicationAccess({ projectRepositoryId, isAdministrator: true });
}

export const hostedApplicationAccessService = {
  readApplicationAccess,
  setApplicationAccess,
};
