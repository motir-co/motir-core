-- The person's pick on the onboarding choice step (Story MOTIR-8360 · MOTIR-13102):
-- Build it directly or Make a plan. Expand-only: a new enum type, a new table, one
-- index, three foreign keys and one policy; it alters no existing table. Workspace
-- tenant data under row-level security. No use-case column, and no GRANT (the app
-- role's privileges come from the workspace RLS migration's ALTER DEFAULT PRIVILEGES).

-- CreateEnum
CREATE TYPE "onboarding_choice_kind" AS ENUM ('build_directly', 'plan');

-- CreateTable
CREATE TABLE "onboarding_choice" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "project_id" TEXT,
    "user_id" TEXT NOT NULL,
    "idea_text" TEXT NOT NULL,
    "choice" "onboarding_choice_kind" NOT NULL,
    "refusal_code" TEXT,
    "refusal_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "onboarding_choice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "onboarding_choice_workspace_id_idx" ON "onboarding_choice"("workspace_id");

-- AddForeignKey
ALTER TABLE "onboarding_choice" ADD CONSTRAINT "onboarding_choice_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_choice" ADD CONSTRAINT "onboarding_choice_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_choice" ADD CONSTRAINT "onboarding_choice_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security — one PERMISSIVE FOR ALL policy against
-- `current_setting('app.workspace_id', true)` (an unset GUC yields NULL, so every row
-- is hidden). ENABLE + FORCE so the table owner is subject to it too.
ALTER TABLE "onboarding_choice" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "onboarding_choice" FORCE ROW LEVEL SECURITY;
CREATE POLICY "onboarding_choice_active_workspace" ON "onboarding_choice"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));
