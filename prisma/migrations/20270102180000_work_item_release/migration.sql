-- MOTIR-13913 (Story MOTIR-7139) — a card's RELEASE: which one it is in, whether a person
-- put it there, the parent it came with, and since when it is held at To Do.
--
-- Additive: four columns, every existing card in no release, so there is no data step.
-- Both keys empty themselves when what they name is deleted. `work_item` already carries
-- its tenancy and RLS policy.

-- AlterTable
ALTER TABLE "work_item" ADD COLUMN     "release_added_by_person" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "release_added_with_id" TEXT,
ADD COLUMN     "release_held_since" TIMESTAMP(3),
ADD COLUMN     "release_id" TEXT;

-- CreateIndex
CREATE INDEX "work_item_release_id_idx" ON "work_item"("release_id");

-- CreateIndex
CREATE INDEX "work_item_release_added_with_id_idx" ON "work_item"("release_added_with_id");

-- AddForeignKey
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_release_id_fkey" FOREIGN KEY ("release_id") REFERENCES "release"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_release_added_with_id_fkey" FOREIGN KEY ("release_added_with_id") REFERENCES "work_item"("id") ON DELETE SET NULL ON UPDATE CASCADE;
