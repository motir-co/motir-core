-- MOTIR-13850 (Story MOTIR-7138) — a live project's RELEASE TRAINS: the train, its
-- scheduled releases, and the repositories each active train claims.
--
-- Additive: three enum types and three tables, no existing object altered. All three
-- tables are workspace tenant data under row-level security, the shape the
-- environment-configuration tables carry.

-- CreateEnum
CREATE TYPE "release_train_cadence" AS ENUM ('weekly', 'every_n_weeks', 'monthly', 'quarterly');

-- CreateEnum
CREATE TYPE "release_version_scheme" AS ENUM ('calendar', 'semantic', 'free_name');

-- CreateEnum
CREATE TYPE "release_stage" AS ENUM ('planned', 'released');

-- CreateTable
CREATE TABLE "release_train" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "cadence" "release_train_cadence" NOT NULL,
    "cadence_interval_weeks" INTEGER,
    "next_release_date" DATE NOT NULL,
    "timezone" TEXT NOT NULL,
    "version_scheme" "release_version_scheme" NOT NULL DEFAULT 'calendar',
    "version_label" TEXT,
    "paused_at" TIMESTAMP(3),
    "archived_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "release_train_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "release" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "train_id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "release_date" DATE NOT NULL,
    "stage" "release_stage" NOT NULL DEFAULT 'planned',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "release_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "release_train_repository" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "train_id" TEXT NOT NULL,
    "project_repository_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "release_train_repository_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "release_train_workspace_id_idx" ON "release_train"("workspace_id");

-- CreateIndex
CREATE INDEX "release_train_project_id_idx" ON "release_train"("project_id");

-- CreateIndex
CREATE INDEX "release_workspace_id_idx" ON "release"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "release_train_id_release_date_key" ON "release"("train_id", "release_date");

-- CreateIndex
CREATE UNIQUE INDEX "release_train_repository_project_repository_id_key" ON "release_train_repository"("project_repository_id");

-- CreateIndex
CREATE INDEX "release_train_repository_workspace_id_idx" ON "release_train_repository"("workspace_id");

-- CreateIndex
CREATE INDEX "release_train_repository_train_id_idx" ON "release_train_repository"("train_id");

-- AddForeignKey
ALTER TABLE "release_train" ADD CONSTRAINT "release_train_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release_train" ADD CONSTRAINT "release_train_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release" ADD CONSTRAINT "release_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release" ADD CONSTRAINT "release_train_id_fkey" FOREIGN KEY ("train_id") REFERENCES "release_train"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release_train_repository" ADD CONSTRAINT "release_train_repository_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release_train_repository" ADD CONSTRAINT "release_train_repository_train_id_fkey" FOREIGN KEY ("train_id") REFERENCES "release_train"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release_train_repository" ADD CONSTRAINT "release_train_repository_project_repository_id_fkey" FOREIGN KEY ("project_repository_id") REFERENCES "project_repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ===========================================================================
-- The database's own refusals: a backstop for a path that bypasses the service,
-- which throws the typed refusal first.
-- ===========================================================================
ALTER TABLE "release_train" ADD CONSTRAINT "release_train_name_not_blank_check"
  CHECK (btrim("name") <> '');
ALTER TABLE "release_train" ADD CONSTRAINT "release_train_timezone_not_blank_check"
  CHECK (btrim("timezone") <> '');
-- An interval of at least 1 on `every_n_weeks`, and none on any other cadence.
ALTER TABLE "release_train" ADD CONSTRAINT "release_train_cadence_interval_check"
  CHECK (
    ("cadence" = 'every_n_weeks') = ("cadence_interval_weeks" IS NOT NULL)
    AND ("cadence_interval_weeks" IS NULL OR "cadence_interval_weeks" >= 1)
  );
-- A non-blank label on `semantic` and `free_name`, and none on `calendar`.
ALTER TABLE "release_train" ADD CONSTRAINT "release_train_version_label_check"
  CHECK (
    ("version_scheme" = 'calendar') = ("version_label" IS NULL)
    AND ("version_label" IS NULL OR btrim("version_label") <> '')
  );
ALTER TABLE "release" ADD CONSTRAINT "release_version_not_blank_check"
  CHECK (btrim("version") <> '');

-- ===========================================================================
-- Row-level security: one PERMISSIVE FOR ALL policy per table against
-- `current_setting('app.workspace_id', true)` (unset yields NULL, so every row is
-- hidden). ENABLE + FORCE so the table owner is subject to it too. Grants come from
-- the workspace RLS migration's ALTER DEFAULT PRIVILEGES.
-- ===========================================================================
ALTER TABLE "release_train" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "release_train" FORCE ROW LEVEL SECURITY;
CREATE POLICY "release_train_active_workspace" ON "release_train"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));

ALTER TABLE "release" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "release" FORCE ROW LEVEL SECURITY;
CREATE POLICY "release_active_workspace" ON "release"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));

ALTER TABLE "release_train_repository" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "release_train_repository" FORCE ROW LEVEL SECURITY;
CREATE POLICY "release_train_repository_active_workspace" ON "release_train_repository"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));
