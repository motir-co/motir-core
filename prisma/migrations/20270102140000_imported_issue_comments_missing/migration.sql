-- An imported issue whose comments the source could not give when the issue was created
-- (MOTIR-13886), so a later import adds them instead of treating them as already imported.
-- Expand-only: a constant default, so no table rewrite and no backfill. A row imported before this
-- column reads `false`, because nothing recorded which of those issues lost their comments.

-- AlterTable
ALTER TABLE "imported_issue" ADD COLUMN     "comments_missing" BOOLEAN NOT NULL DEFAULT false;
