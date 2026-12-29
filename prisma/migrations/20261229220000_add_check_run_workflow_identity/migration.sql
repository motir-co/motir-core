-- MOTIR-13770: a suite roll-up says whether its run was CANCELLED, and every row may name
-- the workflow its run belongs to, so a run cancelled before its first check can be
-- retired by a later run of the same workflow instead of reading as a failed check.
-- Additive and nullable (or defaulted): the previous release neither reads nor writes these.
ALTER TABLE "github_check_run" ADD COLUMN "suite_cancelled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "workflow_id" TEXT,
ADD COLUMN "workflow_name" TEXT,
ADD COLUMN "workflow_run_url" TEXT;
