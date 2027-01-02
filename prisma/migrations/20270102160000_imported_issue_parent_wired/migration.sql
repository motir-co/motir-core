-- An imported issue that still owes a link, but whose parent is already wired
-- (MOTIR-13906): the run that comes back for the link leaves the parent alone.
-- Expand-only: one boolean with a constant default. An existing row reads "not
-- wired", which is what it meant before. The table's row-level security policies
-- cover the new column.

-- AlterTable
ALTER TABLE "imported_issue" ADD COLUMN     "parent_wired" BOOLEAN NOT NULL DEFAULT false;
