-- When taking an expired app down began (Story MOTIR-8365 · MOTIR-13397). Once it is set, the
-- release is finished whatever the builder's standing becomes. Expand-only: one new nullable
-- column. It drops, renames and rewrites nothing, so the release before it keeps reading and
-- writing the table. No GRANT: the app role's table privileges cover columns added later. No
-- policy change: the column carries no tenancy.

-- AlterTable
ALTER TABLE "build_record" ADD COLUMN "release_started_at" TIMESTAMP(3);
