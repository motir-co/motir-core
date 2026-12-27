import {
  ENVIRONMENT_CONFIG_KEY_ENV,
  environmentConfigCrypto,
} from '@/lib/environmentConfig/crypto';
import { EnvironmentSecretUndecryptableError } from '@/lib/environmentConfig/errors';
import { GENERATION_ENV } from '@/lib/generationJob/vocabulary';
import { isOrganizationSeedSource } from '@/lib/projectRepos/vocabulary';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { environmentConfigEntryRepository } from '@/lib/repositories/environmentConfigEntryRepository';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// THE APP'S OWN GATEWAY KEY, READ BACK (Story MOTIR-9816 · MOTIR-13590).
//
// The build-directly launch mints one gateway key per app and stores its value as the
// app repository's production secret, named by `GENERATION_ENV.gatewayToken`. A change
// run boots with that same key: this is the one read that hands it over. Nothing is
// minted here and nothing is written.
//
// A system-internal read, like `resolveEnvironment`: no session and no permission gate.
// The workspace id comes from the caller's own trusted record, never from request input.
// The value exists only in the answer; it is not logged and no error carries it.

function decrypt(entryName: string, ciphertext: string): string {
  try {
    return environmentConfigCrypto.decryptToken(ciphertext);
  } catch (err) {
    // A missing or malformed key is the crypto's own error naming the key, and is not
    // swallowed; any other failure is reported by the entry's name only.
    if (err instanceof Error && err.message.startsWith(ENVIRONMENT_CONFIG_KEY_ENV)) throw err;
    throw new EnvironmentSecretUndecryptableError(entryName);
  }
}

export const appGatewayTokenService = {
  /**
   * The key a change to this project's app runs with, or null when there is none to
   * read: no build record, a record that names no repository, a repository row that is
   * absent from the workspace or is a customer repository, or no stored entry.
   */
  async readForChange(projectId: string, scope: { workspaceId: string }): Promise<string | null> {
    const name = GENERATION_ENV.gatewayToken;
    const entry = await withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
      const record = await buildRecordRepository.findByProjectId(projectId, tx);
      if (!record?.repositoryId) return null;
      const repo = await projectRepoRepository.findById(record.repositoryId, scope.workspaceId, tx);
      if (!repo || isOrganizationSeedSource(repo.seedSource)) return null;
      return environmentConfigEntryRepository.findByName(
        { projectRepositoryId: repo.id, environment: 'production', name },
        tx,
      );
    });
    if (!entry) return null;
    return entry.isSecret ? decrypt(name, entry.value) : entry.value;
  },
};
