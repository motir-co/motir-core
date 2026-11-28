import { defineJob } from '../defineJob';

// SCIP UPLOAD CREDENTIAL MAINTENANCE sweep (Story MOTIR-12262 · MOTIR-12357) — Motir
// keeps a Motir-hosted repository's upload credential working with no person step:
// it installs one once the code graph registers the repository, writes back a
// variable that went missing or drifted, and rotates the credential when the Actions
// secret is gone (neither GitHub nor the code graph returns a token again).
//
// The first install normally happens sooner, in the `maintain-scip-upload-credential`
// step of `system.code-graph-index` right after the first index publishes; this sweep
// covers a repository registered any other way, finishes a pass that failed, and
// notices a hand-deleted secret within the hour. The work is the service's
// (`scipUploadManagedCredentialService.sweep`, the "handler is a service caller"
// rule).
//
// System-scoped: the discovery read runs under `withSystemContext`; every write to a
// row binds that row's workspace first. `retryPolicy: 'idempotent'`: each pass is a
// recompute from the code graph's list, the secret's presence and the row, so a
// retried sweep repeats nothing a finished pass did.

/**
 * Hourly, at :17 — off the top of the hour every other hourly job crowds. Hourly is
 * slower than `SUB_HOURLY_CADENCE`, so it needs no cadence exception; a missing secret
 * is put right within the hour.
 */
export const SCIP_UPLOAD_CREDENTIAL_MAINTENANCE_CRON = '17 * * * *';

export const scipUploadCredentialMaintenance = defineJob(
  {
    id: 'system.scip-upload-credential-maintenance',
    cron: SCIP_UPLOAD_CREDENTIAL_MAINTENANCE_CRON,
    catchUp: 'latest',
    retryPolicy: 'idempotent',
  },
  (ctx, services) =>
    ctx.step.run('sweep-scip-upload-credentials', () =>
      services.scipUploadManagedCredential.sweep(),
    ),
);
