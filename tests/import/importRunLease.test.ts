import { describe, expect, it } from 'vitest';
import type { Import } from '@/generated/prisma/client';
import { IMPORT_RUN_LEASE_MS } from '@/lib/import/engine/importRunLease';
import { toImportDto } from '@/lib/mappers/importMappers';
import { toMigrateLatestImportDto } from '@/lib/mappers/migrateOnboardingMappers';

// A dead run keeps the migrate wizard's importer disabled for as long as it reads
// `running`, so both import DTOs report it as failed (MOTIR-13885).

function importRow(status: Import['status'], renewedMsAgo: number): Import {
  const updatedAt = new Date(Date.now() - renewedMsAgo);
  return {
    id: 'imp-1',
    workspaceId: 'ws-1',
    projectId: 'p-1',
    source: 'github',
    sourceRef: null,
    mapping: null,
    status,
    createdCount: 50,
    updatedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    plannedCount: null,
    runId: 'run-1',
    runOwner: 'pass-1',
    runConnection: null,
    runProgress: null,
    stopRequestedAt: new Date(),
    createdById: null,
    createdAt: updatedAt,
    updatedAt,
  };
}

describe('the status an import reports', () => {
  it.each([
    { status: 'running', renewedMsAgo: 0, reported: 'running' },
    { status: 'running', renewedMsAgo: IMPORT_RUN_LEASE_MS - 5_000, reported: 'running' },
    { status: 'running', renewedMsAgo: IMPORT_RUN_LEASE_MS + 5_000, reported: 'failed' },
    { status: 'succeeded', renewedMsAgo: IMPORT_RUN_LEASE_MS + 5_000, reported: 'succeeded' },
  ] as const)('$status, renewed $renewedMsAgo ms ago, reads $reported', (c) => {
    const row = importRow(c.status, c.renewedMsAgo);
    expect(toImportDto(row).status).toBe(c.reported);
    expect(toMigrateLatestImportDto(row).status).toBe(c.reported);
  });

  it('gives a dead run a reason, and no longer calls it stopping', () => {
    const live = toImportDto(importRow('running', 0));
    expect(live).toMatchObject({ stopRequested: true, progress: { errorCode: null } });
    const dead = toImportDto(importRow('running', IMPORT_RUN_LEASE_MS + 5_000));
    expect(dead).toMatchObject({ stopRequested: false, progress: { errorCode: 'UNKNOWN' } });
  });
});
