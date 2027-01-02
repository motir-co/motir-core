-- What a later import may still do to an imported issue's parent (MOTIR-13906):
-- whether the parent is settled while a link is still owed, and which parent the
-- issue had when the import wrote it, so a parent a person set since is kept.
-- Expand-only: one boolean with a constant default and one nullable column. The
-- table's row-level security policies cover them.

-- AlterTable
ALTER TABLE "imported_issue" ADD COLUMN     "parent_before_id" TEXT,
ADD COLUMN     "parent_wired" BOOLEAN NOT NULL DEFAULT false;

-- An issue that owes its parent today: the parent it has now is taken as the one the
-- import left, which is how a later import treated it until now.
UPDATE "imported_issue" i
SET "parent_before_id" = w."parentId"
FROM "work_item" w
WHERE w."id" = i."work_item_id" AND i."edges_pending" AND w."parentId" IS NOT NULL;
