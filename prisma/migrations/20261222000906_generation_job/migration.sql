-- One first-build generation job (Story MOTIR-8361 · MOTIR-13155). Expand-only:
-- two new enums and one new table. `project_repository_id` carries no foreign key
-- (the job outlives a repository row's removal as a record of what ran), and the
-- stage events and manifest reference the job by its opaque id.

-- CreateEnum
CREATE TYPE "generation_job_status" AS ENUM ('queued', 'running', 'succeeded', 'failed', 'stopped_for_no_credit');

-- CreateEnum
CREATE TYPE "generation_repository_state" AS ENUM ('unchanged', 'moved', 'unverified');

-- CreateTable
CREATE TABLE "generation_job" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "project_repository_id" TEXT NOT NULL,
    "hosting_use_case" "hosting_use_case" NOT NULL,
    "status" "generation_job_status" NOT NULL DEFAULT 'queued',
    "reason" TEXT,
    "refused_paths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "entities" JSONB,
    "screens" JSONB,
    "commit_sha" TEXT,
    "has_multiple_destinations" BOOLEAN,
    "no_credit" BOOLEAN NOT NULL DEFAULT false,
    "base_commit_sha" TEXT,
    "repository_state" "generation_repository_state",
    "repository_head_sha" TEXT,
    "report_token_hash" TEXT NOT NULL,
    "write_credential_ciphertext" TEXT,
    "started_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "generation_job_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "generation_job_workspace_id_idx" ON "generation_job"("workspace_id");

-- CreateIndex
CREATE INDEX "generation_job_project_repository_id_idx" ON "generation_job"("project_repository_id");

-- AddForeignKey
ALTER TABLE "generation_job" ADD CONSTRAINT "generation_job_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A workspace's data: the house tenancy shape.
ALTER TABLE "generation_job" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "generation_job" FORCE ROW LEVEL SECURITY;
CREATE POLICY "generation_job_active_workspace" ON "generation_job"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));
