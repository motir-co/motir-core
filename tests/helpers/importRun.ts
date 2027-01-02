import { randomUUID } from 'node:crypto';
import {
  importPersistService,
  type ImportRunProgress,
  type RunImportParams,
} from '@/lib/import/engine/importPersistService';
import type { ImportEngineDeps } from '@/lib/import/engine/importEngineService';
import { importRunLeaseCutoff } from '@/lib/import/engine/importRunLease';
import { ImportAlreadyRunningError } from '@/lib/import/errors';
import { importRepository } from '@/lib/repositories/importRepository';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

/** Run an import the way `importService` does, with the connector a test injects:
 *  claim it, take the run, then the engine. */
export async function* claimAndRunImport(
  params: Omit<RunImportParams, 'run'>,
  deps?: ImportEngineDeps,
): AsyncGenerator<ImportRunProgress> {
  const runId = await claimImport(params);
  yield* runImportPass(params, runId, deps);
}

/** Claim an import for a new run; answers the run's id. */
export async function claimImport(params: Omit<RunImportParams, 'run'>): Promise<string> {
  const { importId, mapping, ctx } = params;
  const runId = randomUUID();
  const claimed = await withWorkspaceServiceContext(ctx.workspaceId, (tx) =>
    importRepository.claimForRun(
      importId,
      { runId, mapping: mapping as object, connection: {} },
      importRunLeaseCutoff(),
      tx,
    ),
  );
  if (!claimed) throw new ImportAlreadyRunningError(importId);
  return runId;
}

/** One pass of a claimed run's job. */
export async function* runImportPass(
  params: Omit<RunImportParams, 'run'>,
  runId: string,
  deps?: ImportEngineDeps,
): AsyncGenerator<ImportRunProgress> {
  const owner = randomUUID();
  const row = await withWorkspaceServiceContext(params.ctx.workspaceId, (tx) =>
    importRepository.takeRun(params.importId, { runId, owner }, tx),
  );
  if (!row) throw new Error(`run ${runId} could not be taken`);
  const processedBefore = row.createdCount + row.updatedCount + row.skippedCount + row.failedCount;
  yield* importPersistService.runImport(
    { ...params, run: { runId, owner, processedBefore } },
    deps,
  );
}
