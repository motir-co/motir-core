-- The record of a repository's first generated build (Story MOTIR-8361 ·
-- MOTIR-13154). Expand-only: one new table, one row per project repository (the
-- unique index on `project_repository_id` refuses a second first build).

-- CreateTable
CREATE TABLE "generation_manifest" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "project_repository_id" TEXT NOT NULL,
    "dispatch_run_id" TEXT,
    "hosting_use_case" "hosting_use_case" NOT NULL,
    "entities" JSONB NOT NULL DEFAULT '[]',
    "screens" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "generation_manifest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "generation_manifest_project_repository_id_key" ON "generation_manifest"("project_repository_id");

-- CreateIndex
CREATE INDEX "generation_manifest_workspace_id_idx" ON "generation_manifest"("workspace_id");

-- CreateIndex
CREATE INDEX "generation_manifest_project_id_idx" ON "generation_manifest"("project_id");

-- CreateIndex
CREATE INDEX "generation_manifest_dispatch_run_id_idx" ON "generation_manifest"("dispatch_run_id");

-- AddForeignKey
ALTER TABLE "generation_manifest" ADD CONSTRAINT "generation_manifest_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "generation_manifest" ADD CONSTRAINT "generation_manifest_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "generation_manifest" ADD CONSTRAINT "generation_manifest_project_repository_id_fkey" FOREIGN KEY ("project_repository_id") REFERENCES "project_repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "generation_manifest" ADD CONSTRAINT "generation_manifest_dispatch_run_id_fkey" FOREIGN KEY ("dispatch_run_id") REFERENCES "dispatch_run"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A workspace's data: the house tenancy shape. A workspace arm only: every
-- caller (the job and the later readers) reaches the store holding the
-- repository row, so no system arm is needed.
ALTER TABLE "generation_manifest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "generation_manifest" FORCE ROW LEVEL SECURITY;
CREATE POLICY "generation_manifest_active_workspace" ON "generation_manifest"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));
