-- What one build-directly launch did (Story MOTIR-8363 · MOTIR-13206): one row per
-- recorded onboarding choice, carried from `launching` to `launched` or `failed`.
-- Expand-only: a new enum type, a new table, five indexes (one unique), five foreign
-- keys and one policy; it alters no existing table. Workspace tenant data under
-- row-level security. `choice_id` has NO foreign key to `onboarding_choice` (that table
-- cascades from the project and user it was recorded against, and the app's build
-- record must outlive the project the choice was made on). No GRANT: the app role's
-- privileges come from the workspace RLS migration's ALTER DEFAULT PRIVILEGES.

-- CreateEnum
CREATE TYPE "build_record_outcome" AS ENUM ('launching', 'launched', 'failed');

-- CreateTable
CREATE TABLE "build_record" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "choice_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "project_id" TEXT,
    "repository_id" TEXT,
    "hosting_use_case" "hosting_use_case",
    "gateway_key_ref" INTEGER,
    "generation_job_id" TEXT,
    "outcome" "build_record_outcome" NOT NULL,
    "claimed_at" TIMESTAMP(3) NOT NULL,
    "failure_code" TEXT,
    "failure_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "build_record_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "build_record_choice_id_key" ON "build_record"("choice_id");

-- CreateIndex
CREATE INDEX "build_record_workspace_id_idx" ON "build_record"("workspace_id");

-- CreateIndex
CREATE INDEX "build_record_project_id_idx" ON "build_record"("project_id");

-- CreateIndex
CREATE INDEX "build_record_repository_id_idx" ON "build_record"("repository_id");

-- CreateIndex
CREATE INDEX "build_record_generation_job_id_idx" ON "build_record"("generation_job_id");

-- AddForeignKey
ALTER TABLE "build_record" ADD CONSTRAINT "build_record_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_record" ADD CONSTRAINT "build_record_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_record" ADD CONSTRAINT "build_record_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_record" ADD CONSTRAINT "build_record_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "project_repository"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_record" ADD CONSTRAINT "build_record_generation_job_id_fkey" FOREIGN KEY ("generation_job_id") REFERENCES "generation_job"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Row-level security — one PERMISSIVE FOR ALL policy against
-- `current_setting('app.workspace_id', true)` (an unset GUC yields NULL, so every row
-- is hidden). ENABLE + FORCE so the table owner is subject to it too.
ALTER TABLE "build_record" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "build_record" FORCE ROW LEVEL SECURITY;
CREATE POLICY "build_record_active_workspace" ON "build_record"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));
