-- Changing a directly built app (Story MOTIR-9816 · MOTIR-13574): one row per change
-- request, one conversation thread per app with its turns, a mode on the generation job
-- (first build or change) and the three stages a change reaches.
-- Expand-only: five new enum types, three new tables with their indexes and foreign keys,
-- one new column with a default, three values appended to an existing enum type, and one
-- policy per new table. It drops and renames nothing and rewrites no existing row: every
-- job that exists reads its mode as `first_build` through the column default.
-- The three stage values are ADDED to `generation_stage` (never a re-created type), after
-- the first build's five, so a release that is still running during the deploy keeps
-- writing the values it knows; no row in this migration holds a change stage value.
-- The three tables are workspace tenant data under row-level security. No GRANT: the app
-- role's privileges come from the workspace RLS migration's ALTER DEFAULT PRIVILEGES.
-- No partial unique index for the one-running-change rule: that guard lives in the change
-- job's own transaction.

-- CreateEnum
CREATE TYPE "generation_job_mode" AS ENUM ('first_build', 'change');

-- CreateEnum
CREATE TYPE "direct_change_outcome" AS ENUM ('live', 'failed', 'refused', 'stopped_for_no_credit');

-- CreateEnum
CREATE TYPE "direct_change_refusal_code" AS ENUM ('no_credit', 'budget_exhausted', 'change_scope_refusal', 'change_already_running');

-- CreateEnum
CREATE TYPE "direct_change_turn_role" AS ENUM ('user', 'assistant');

-- CreateEnum
CREATE TYPE "direct_change_turn_kind" AS ENUM ('message', 'clarifying_question', 'change_summary', 'change_scope_refusal');

-- AlterEnum
ALTER TYPE "generation_stage" ADD VALUE 'change_entities_schema';
ALTER TYPE "generation_stage" ADD VALUE 'change_screens';
ALTER TYPE "generation_stage" ADD VALUE 'change_domain_logic';

-- AlterTable
ALTER TABLE "generation_job" ADD COLUMN "mode" "generation_job_mode" NOT NULL DEFAULT 'first_build';

-- CreateTable
CREATE TABLE "direct_change" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "project_repository_id" TEXT NOT NULL,
    "requested_by_user_id" TEXT,
    "change_text" TEXT NOT NULL,
    "hosting_use_case" "hosting_use_case" NOT NULL,
    "generation_job_id" TEXT,
    "outcome" "direct_change_outcome",
    "commit_sha" TEXT,
    "refusal_code" "direct_change_refusal_code",
    "credits_spent" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "direct_change_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "direct_change_thread" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "project_repository_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "direct_change_thread_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "direct_change_turn" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "thread_id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "role" "direct_change_turn_role" NOT NULL,
    "kind" "direct_change_turn_kind" NOT NULL,
    "text" TEXT NOT NULL,
    "detail" JSONB,
    "job_id" TEXT,
    "author_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "direct_change_turn_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "direct_change_workspace_id_idx" ON "direct_change"("workspace_id");

-- CreateIndex
CREATE INDEX "direct_change_project_id_created_at_idx" ON "direct_change"("project_id", "created_at");

-- CreateIndex
CREATE INDEX "direct_change_project_repository_id_idx" ON "direct_change"("project_repository_id");

-- CreateIndex
CREATE INDEX "direct_change_requested_by_user_id_idx" ON "direct_change"("requested_by_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "direct_change_generation_job_id_key" ON "direct_change"("generation_job_id");

-- CreateIndex
CREATE UNIQUE INDEX "direct_change_thread_project_repository_id_key" ON "direct_change_thread"("project_repository_id");

-- CreateIndex
CREATE INDEX "direct_change_thread_workspace_id_idx" ON "direct_change_thread"("workspace_id");

-- CreateIndex
CREATE INDEX "direct_change_turn_workspace_id_idx" ON "direct_change_turn"("workspace_id");

-- CreateIndex
CREATE INDEX "direct_change_turn_author_user_id_idx" ON "direct_change_turn"("author_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "direct_change_turn_thread_id_seq_key" ON "direct_change_turn"("thread_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "direct_change_turn_thread_id_job_id_role_key" ON "direct_change_turn"("thread_id", "job_id", "role");

-- AddForeignKey
ALTER TABLE "direct_change" ADD CONSTRAINT "direct_change_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_change" ADD CONSTRAINT "direct_change_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_change" ADD CONSTRAINT "direct_change_project_repository_id_fkey" FOREIGN KEY ("project_repository_id") REFERENCES "project_repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_change" ADD CONSTRAINT "direct_change_generation_job_id_fkey" FOREIGN KEY ("generation_job_id") REFERENCES "generation_job"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_change" ADD CONSTRAINT "direct_change_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_change_thread" ADD CONSTRAINT "direct_change_thread_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_change_thread" ADD CONSTRAINT "direct_change_thread_project_repository_id_fkey" FOREIGN KEY ("project_repository_id") REFERENCES "project_repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_change_turn" ADD CONSTRAINT "direct_change_turn_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_change_turn" ADD CONSTRAINT "direct_change_turn_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "direct_change_thread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_change_turn" ADD CONSTRAINT "direct_change_turn_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Row-level security — one PERMISSIVE FOR ALL policy per table against
-- `current_setting('app.workspace_id', true)` (an unset GUC yields NULL, so every row
-- is hidden). ENABLE + FORCE so the table owner is subject to it too.
ALTER TABLE "direct_change" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "direct_change" FORCE ROW LEVEL SECURITY;
CREATE POLICY "direct_change_active_workspace" ON "direct_change"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));

ALTER TABLE "direct_change_thread" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "direct_change_thread" FORCE ROW LEVEL SECURITY;
CREATE POLICY "direct_change_thread_active_workspace" ON "direct_change_thread"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));

ALTER TABLE "direct_change_turn" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "direct_change_turn" FORCE ROW LEVEL SECURITY;
CREATE POLICY "direct_change_turn_active_workspace" ON "direct_change_turn"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));
