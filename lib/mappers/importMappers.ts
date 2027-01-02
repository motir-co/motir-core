// Prisma `Import` → `ImportDto` (Story 7.16 · MOTIR-941). Pure mapping, no I/O —
// the service calls it just before returning (the 4-layer rule).

import type { ImportDto, ImportRunProgressRecord } from '@/lib/dto/import';
import { effectiveImportStatus } from '@/lib/import/engine/importRunLease';
import type { ImportMapping } from '@/lib/import/engine/types';
import type { ImportRow } from '@/lib/repositories/importRepository';

const NO_PROGRESS: ImportRunProgressRecord = { log: [], incomplete: [], errorCode: null };

export function toImportDto(row: ImportRow): ImportDto {
  const status = effectiveImportStatus(row);
  const progress = (row.runProgress as ImportRunProgressRecord | null) ?? NO_PROGRESS;
  // A dead run wrote no reason of its own.
  const died = status === 'failed' && row.status === 'running';
  return {
    id: row.id,
    source: row.source,
    sourceRef: row.sourceRef,
    status,
    // `mapping` is stored as typed JSON (the user-confirmed config); it round-trips
    // as `ImportMapping`.
    mapping: (row.mapping as ImportMapping | null) ?? null,
    counts: {
      created: row.createdCount,
      updated: row.updatedCount,
      skipped: row.skippedCount,
      failed: row.failedCount,
    },
    plannedCount: row.plannedCount,
    stopRequested: status === 'running' && row.stopRequestedAt !== null,
    progress: died ? { ...progress, errorCode: 'UNKNOWN' } : progress,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
