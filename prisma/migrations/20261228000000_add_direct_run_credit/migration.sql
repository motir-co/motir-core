-- What one build-directly run cost (Story MOTIR-8367 · MOTIR-13654): one row per run of a
-- directly built app, its first build or one change, keyed by the run's generation job.
-- Expand-only: two new enum types and one new table with its indexes, foreign keys and
-- policies. It alters no existing table, column, index or enum value.
-- `generation_job_id` has no foreign key on purpose: it is the idempotency key, and the
-- figure must outlive the job row. No GRANT: the app role's privileges come from the
-- workspace RLS migration's ALTER DEFAULT PRIVILEGES.

-- CreateEnum
CREATE TYPE "direct_run_credit_segment" AS ENUM ('free', 'paying', 'member', 'unknown');

-- CreateEnum
CREATE TYPE "direct_run_credit_outcome" AS ENUM ('succeeded', 'failed', 'stopped_for_no_credit');

-- CreateTable
CREATE TABLE "direct_run_credit" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "build_record_id" TEXT NOT NULL,
    "run_kind" "generation_job_mode" NOT NULL,
    "generation_job_id" TEXT NOT NULL,
    "hosting_use_case" "hosting_use_case" NOT NULL,
    "segment" "direct_run_credit_segment" NOT NULL,
    "outcome" "direct_run_credit_outcome",
    "gateway_key_ref" INTEGER,
    "credits_spent" INTEGER NOT NULL DEFAULT 0,
    "is_final" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "direct_run_credit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "direct_run_credit_generation_job_id_key" ON "direct_run_credit"("generation_job_id");

-- CreateIndex
CREATE INDEX "direct_run_credit_workspace_id_idx" ON "direct_run_credit"("workspace_id");

-- CreateIndex
CREATE INDEX "direct_run_credit_build_record_id_created_at_idx" ON "direct_run_credit"("build_record_id", "created_at");

-- AddForeignKey
ALTER TABLE "direct_run_credit" ADD CONSTRAINT "direct_run_credit_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_run_credit" ADD CONSTRAINT "direct_run_credit_build_record_id_fkey" FOREIGN KEY ("build_record_id") REFERENCES "build_record"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security — one PERMISSIVE FOR ALL policy against
-- `current_setting('app.workspace_id', true)` (an unset GUC yields NULL, so every row
-- is hidden). ENABLE + FORCE so the table owner is subject to it too.
ALTER TABLE "direct_run_credit" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "direct_run_credit" FORCE ROW LEVEL SECURITY;
CREATE POLICY "direct_run_credit_active_workspace" ON "direct_run_credit"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));

-- The operator report reads every workspace's runs in one system-context transaction.
-- FOR SELECT, so a system context alone can write, raise or delete no row.
CREATE POLICY "direct_run_credit_system_read" ON "direct_run_credit"
  FOR SELECT
  USING (coalesce(current_setting('app.system_admin', true), '') = 'true');
