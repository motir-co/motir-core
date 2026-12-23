import { motirSystemContext } from '@/lib/ai/serviceAuth';
import { environmentConfigService } from '@/lib/services/environmentConfigService';

// The post-success step of the first-build generator job (Story MOTIR-8363 ·
// MOTIR-13209). A job that ends `succeeded` and recorded more than one destination
// has produced an app that needs the starter's shell, which `isAppShellEnabled` turns
// on only for the exact string 'true'. This sets that flag as a NON-SECRET entry of the
// repository's production environment through `environmentConfigService` — the code
// that owns the name check, the row lock, the change row and the
// `environment.config.changed` event — signed by the Motir system account bound to the
// job's workspace (the account enters every workspace as a manager by identity). It
// asks the person nothing, never writes 'false', never deletes the entry, and NEVER
// THROWS: a flag failure must not turn a succeeded build into a failure, so every
// refusal comes back as a typed `failed` outcome for the caller to log.

/** The starter reads this variable (`lib/app-shell/flags.ts` in the starter). */
export const APP_SHELL_FLAG_NAME = 'APP_SHELL_ENABLED';
const APP_SHELL_FLAG_VALUE = 'true';

export type GenerationAppShellOutcome =
  | { outcome: 'enabled' }
  | { outcome: 'already_set' }
  | { outcome: 'left_unset' }
  | { outcome: 'failed'; code: string };

/** A stable, value-free code for whatever refused the write. */
function failureCode(err: unknown): string {
  if (err instanceof Error && err.name && err.name !== 'Error') return err.name;
  return 'write_failed';
}

export const generationAppShellService = {
  /**
   * Enable the starter's app shell for a repository whose generator job just
   * succeeded, when the job recorded more than one destination. Idempotent: an entry
   * already reading 'true' (non-secret) is left alone and no change is recorded.
   */
  async applyForSucceededJob(input: {
    workspaceId: string;
    projectRepositoryId: string;
    hasMultipleDestinations: boolean | null;
  }): Promise<GenerationAppShellOutcome> {
    if (input.hasMultipleDestinations !== true) return { outcome: 'left_unset' };
    try {
      const ctx = await motirSystemContext(input.workspaceId);
      const entries = await environmentConfigService.list(
        input.projectRepositoryId,
        'production',
        ctx,
      );
      const current = entries.find((entry) => entry.name === APP_SHELL_FLAG_NAME);
      if (current && !current.isSecret && current.value === APP_SHELL_FLAG_VALUE) {
        return { outcome: 'already_set' };
      }
      await environmentConfigService.set(
        input.projectRepositoryId,
        'production',
        { name: APP_SHELL_FLAG_NAME, value: APP_SHELL_FLAG_VALUE, isSecret: false },
        ctx,
      );
      return { outcome: 'enabled' };
    } catch (err) {
      return { outcome: 'failed', code: failureCode(err) };
    }
  },
};
