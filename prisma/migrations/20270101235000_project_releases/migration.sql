-- MOTIR-13850 (Story MOTIR-7138) — a live project's RELEASES: a version, the calendar
-- day it ships, an optional description and a stage.
--
-- Additive: one enum type and one table, no existing object altered. The table is
-- workspace tenant data under row-level security, the shape the environment-configuration
-- tables carry.

-- CreateEnum
CREATE TYPE "release_stage" AS ENUM ('planned', 'released');

-- CreateTable
CREATE TABLE "release" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "release_date" DATE NOT NULL,
    "description" TEXT,
    "stage" "release_stage" NOT NULL DEFAULT 'planned',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "release_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "release_workspace_id_idx" ON "release"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "release_project_id_version_key" ON "release"("project_id", "version");

-- AddForeignKey
ALTER TABLE "release" ADD CONSTRAINT "release_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release" ADD CONSTRAINT "release_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A version that says nothing is no version, whichever path writes it.
ALTER TABLE "release" ADD CONSTRAINT "release_version_not_blank_check"
  CHECK (btrim("version") <> '');

-- ===========================================================================
-- Row-level security: one PERMISSIVE FOR ALL policy against
-- `current_setting('app.workspace_id', true)` (unset yields NULL, so every row is
-- hidden). ENABLE + FORCE so the table owner is subject to it too. Grants come from
-- the workspace RLS migration's ALTER DEFAULT PRIVILEGES.
-- ===========================================================================
ALTER TABLE "release" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "release" FORCE ROW LEVEL SECURITY;
CREATE POLICY "release_active_workspace" ON "release"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));
