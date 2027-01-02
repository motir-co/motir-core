// When an import that reads `running` still has a process behind it (MOTIR-13885).
//
// The process that runs an import closes its row whatever ends the run. One case
// it cannot close is its own death (a deploy, a crash), and the row then reads
// `running` with nobody behind it. So a run renews its row as it works, and a row
// not renewed for a whole lease is taken as dead: it reads as `failed`, and the
// next run may claim it.

import type { Import } from '@/generated/prisma/client';

/** How often a run that is getting through issues writes its progress, which the
 *  run screen polls. */
export const IMPORT_RUN_PROGRESS_MS = 1_000;

/** How often a live run renews its row. */
export const IMPORT_RUN_HEARTBEAT_MS = 30_000;

/** How long a `running` row is believed without a renewal. Ten heartbeats, so a
 *  few that could not be written never cost a live run its claim. */
export const IMPORT_RUN_LEASE_MS = 10 * IMPORT_RUN_HEARTBEAT_MS;

/** A `running` row last renewed before this moment belongs to a dead process. */
export function importRunLeaseCutoff(): Date {
  return new Date(Date.now() - IMPORT_RUN_LEASE_MS);
}

/** The status to report for an import: a dead run has failed. */
export function effectiveImportStatus(row: Pick<Import, 'status' | 'updatedAt'>): Import['status'] {
  return row.status === 'running' && row.updatedAt < importRunLeaseCutoff() ? 'failed' : row.status;
}
