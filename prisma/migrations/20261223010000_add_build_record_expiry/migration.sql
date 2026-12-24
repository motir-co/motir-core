-- What a build record says about the app after its launch (Story MOTIR-8365 · MOTIR-13390):
-- when the app is due to be taken down, when it was, and whether the builder's standing
-- could not be read. Expand-only: three new columns (two nullable, one with a default) and
-- two indexes. It drops, renames and rewrites nothing, so the release before it keeps
-- reading and writing the table. No GRANT: the app role's table privileges cover columns
-- added later. No policy change: none of these columns carries tenancy.

-- AlterTable
ALTER TABLE "build_record" ADD COLUMN "expires_at" TIMESTAMP(3),
ADD COLUMN "expired_at" TIMESTAMP(3),
ADD COLUMN "standing_unreadable" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "build_record_expires_at_idx" ON "build_record"("expires_at");

-- CreateIndex
CREATE INDEX "build_record_user_id_idx" ON "build_record"("user_id");
