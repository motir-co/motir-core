import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobDefinitions } from '@/lib/jobs/registry';
import { jobSchedules, SUB_HOURLY_CADENCE } from '@/lib/jobs/schedules';
import {
  SCIP_UPLOAD_CREDENTIAL_MAINTENANCE_CRON,
  scipUploadCredentialMaintenance,
} from '@/lib/jobs/definitions/scipUploadCredentialMaintenance';
import { scipUploadManagedCredentialService } from '@/lib/services/scipUploadManagedCredentialService';
import { JobTestEngine } from '../helpers/jobs';

// The hourly sweep that keeps Motir-hosted repositories' SCIP upload credentials
// working (Story MOTIR-12262 · MOTIR-12357). The pass itself is pinned by
// `tests/scipUpload/scipUploadManagedCredential.test.ts`; this pins the job: its
// registration, its schedule, and that its one step hands the whole run to the
// service and returns the service's summary as the memo.

afterEach(() => {
  vi.restoreAllMocks();
});

describe('system.scip-upload-credential-maintenance', () => {
  it('is registered hourly at :17, catches up latest, and retries as idempotent', () => {
    expect(jobDefinitions).toContain(scipUploadCredentialMaintenance);
    expect(scipUploadCredentialMaintenance.id).toBe('system.scip-upload-credential-maintenance');
    expect(scipUploadCredentialMaintenance.retryPolicy).toBe('idempotent');
    expect(SCIP_UPLOAD_CREDENTIAL_MAINTENANCE_CRON).toBe('17 * * * *');
    expect(SCIP_UPLOAD_CREDENTIAL_MAINTENANCE_CRON).not.toBe(SUB_HOURLY_CADENCE);
    expect(jobSchedules()).toContainEqual(
      expect.objectContaining({
        functionId: 'system.scip-upload-credential-maintenance',
        cron: SCIP_UPLOAD_CREDENTIAL_MAINTENANCE_CRON,
      }),
    );
  });

  it('runs one step that sweeps through the service and returns its summary', async () => {
    const summary = { scanned: 3, installed: 2, waiting: 1, repairing: 0, skipped: 0 };
    const sweep = vi.spyOn(scipUploadManagedCredentialService, 'sweep').mockResolvedValue(summary);
    const engine = new JobTestEngine({ function: scipUploadCredentialMaintenance });
    const outcome = await engine.execute({
      events: [{ name: 'system.scip-upload-credential-maintenance', data: {} }],
    });
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(outcome.ctx.step.run.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'job-run:start',
      'sweep-scip-upload-credentials',
      'job-run:succeeded',
    ]);
    expect(outcome.result).toEqual(summary);
  });
});
