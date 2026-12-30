-- A preview-image run that failed because an idle AWS account's network was removed is run
-- again once the network is back (MOTIR-13742): when the network went missing and when it
-- came back, the run a preview waits to have run again, and the head that had its one re-run.
-- Expand-only: nullable columns, no default and no backfill.

-- AlterTable
ALTER TABLE "hosting_tenant_account" ADD COLUMN     "network_missing_since" TIMESTAMP(3),
ADD COLUMN     "network_ready_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "preview_deployment" ADD COLUMN     "image_rerun_run_id" TEXT,
ADD COLUMN     "image_rerun_sha" TEXT;
