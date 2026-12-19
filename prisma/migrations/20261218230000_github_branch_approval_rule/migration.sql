-- How many approvals GitHub requires into one branch of one repository
-- (MOTIR-13012). Expand-only: one new enum and one new table.
--
-- One row per `(repo_id, branch)`: every pull request into the same branch shares it.
-- `state` keeps "no approvals required" (`none`) apart from "could not be read"
-- (`unreadable`); a repository never conclusively read has no row at all.

-- CreateEnum
CREATE TYPE "github_branch_approval_state" AS ENUM ('required', 'none', 'unreadable');

-- CreateTable
CREATE TABLE "github_branch_approval_rule" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "repo_id" TEXT NOT NULL,
    "branch" TEXT NOT NULL,
    "state" "github_branch_approval_state" NOT NULL,
    "required_count" INTEGER,
    "read_at" TIMESTAMP(3) NOT NULL,
    "attempted_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "github_branch_approval_rule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "github_branch_approval_rule_workspace_id_idx" ON "github_branch_approval_rule"("workspace_id");

-- CreateIndex
CREATE INDEX "github_branch_approval_rule_attempted_at_idx" ON "github_branch_approval_rule"("attempted_at");

-- CreateIndex
CREATE UNIQUE INDEX "github_branch_approval_rule_repo_id_branch_key" ON "github_branch_approval_rule"("repo_id", "branch");

-- AddForeignKey
ALTER TABLE "github_branch_approval_rule" ADD CONSTRAINT "github_branch_approval_rule_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_branch_approval_rule" ADD CONSTRAINT "github_branch_approval_rule_repo_id_fkey" FOREIGN KEY ("repo_id") REFERENCES "github_repo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A workspace's data: the house tenancy shape.
ALTER TABLE "github_branch_approval_rule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "github_branch_approval_rule" FORCE ROW LEVEL SECURITY;
CREATE POLICY "github_branch_approval_rule_active_workspace" ON "github_branch_approval_rule"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));
