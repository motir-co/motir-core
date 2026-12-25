-- Putting one commit of a directly built app online (Story MOTIR-13272 · MOTIR-13484): one
-- row per repository and commit, carried from `going_online` to `online` or `failed`.
-- Expand-only: two new enum types, a new table, five indexes (one unique), four foreign
-- keys and one policy; it alters no existing table. Workspace tenant data under row-level
-- security. No GRANT: the app role's privileges come from the workspace RLS migration's
-- ALTER DEFAULT PRIVILEGES.

-- CreateEnum
CREATE TYPE "direct_deploy_state" AS ENUM ('going_online', 'online', 'failed');

-- CreateEnum
CREATE TYPE "direct_deploy_failure_code" AS ENUM ('image_build_failed', 'release_failed', 'release_in_progress', 'unknown');

-- CreateTable
CREATE TABLE "direct_deploy" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "project_repository_id" TEXT NOT NULL,
    "commit_sha" TEXT NOT NULL,
    "build_record_id" TEXT,
    "requested_by_user_id" TEXT,
    "state" "direct_deploy_state" NOT NULL DEFAULT 'going_online',
    "failure_code" "direct_deploy_failure_code",
    "failure_detail" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "direct_deploy_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "direct_deploy_workspace_id_idx" ON "direct_deploy"("workspace_id");

-- CreateIndex
CREATE INDEX "direct_deploy_project_repository_id_created_at_idx" ON "direct_deploy"("project_repository_id", "created_at");

-- CreateIndex
CREATE INDEX "direct_deploy_build_record_id_idx" ON "direct_deploy"("build_record_id");

-- CreateIndex
CREATE INDEX "direct_deploy_requested_by_user_id_idx" ON "direct_deploy"("requested_by_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "direct_deploy_project_repository_id_commit_sha_key" ON "direct_deploy"("project_repository_id", "commit_sha");

-- AddForeignKey
ALTER TABLE "direct_deploy" ADD CONSTRAINT "direct_deploy_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_deploy" ADD CONSTRAINT "direct_deploy_project_repository_id_fkey" FOREIGN KEY ("project_repository_id") REFERENCES "project_repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_deploy" ADD CONSTRAINT "direct_deploy_build_record_id_fkey" FOREIGN KEY ("build_record_id") REFERENCES "build_record"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_deploy" ADD CONSTRAINT "direct_deploy_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Row-level security — one PERMISSIVE FOR ALL policy against
-- `current_setting('app.workspace_id', true)` (an unset GUC yields NULL, so every row
-- is hidden). ENABLE + FORCE so the table owner is subject to it too.
ALTER TABLE "direct_deploy" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "direct_deploy" FORCE ROW LEVEL SECURITY;
CREATE POLICY "direct_deploy_active_workspace" ON "direct_deploy"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));
