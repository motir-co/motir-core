-- MOTIR-13914 (Story MOTIR-7139) — the commits a card's pull requests were at when its hold
-- for a release ended, so that a green result on them can be told from a new one.
--
-- Additive: every existing card starts with none, so there is no data step. `work_item`
-- already carries its tenancy and RLS policy.

-- AlterTable
ALTER TABLE "work_item" ADD COLUMN     "release_old_heads" TEXT[] DEFAULT ARRAY[]::TEXT[];
