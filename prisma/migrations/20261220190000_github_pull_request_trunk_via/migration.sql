-- A pull request merged into another pull request's head branch has reached the trunk once
-- that branch's own pull request merges onto the default branch (MOTIR-13056). This column
-- records the merging pull request's number, written by the merge that carried it. Additive,
-- nullable, no default: every existing row reads "not carried" until the backfill script
-- (scripts/backfill-stacked-pull-request-trunk.ts) settles the ones already left behind.
ALTER TABLE "github_pull_request" ADD COLUMN "trunk_via_pull_request" INTEGER;
