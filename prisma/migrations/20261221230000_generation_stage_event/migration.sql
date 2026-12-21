-- The stage events of a first-build generation job (Story MOTIR-8361 ·
-- MOTIR-13150). Expand-only: one new enum and one new table.
--
-- One row per `(generation_job_id, sequence_number)`: the unique index is the
-- ordering guarantee, and a racing duplicate append surfaces as a typed error.
-- `generation_job_id` carries no foreign key, so this table and the job record
-- another work item owns can land in either order. The rows go with their
-- workspace (CASCADE).

-- CreateEnum
CREATE TYPE "generation_stage" AS ENUM ('reading_idea', 'designing_domain', 'writing_schema', 'writing_screens', 'finishing');

-- CreateTable
CREATE TABLE "generation_stage_event" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "generation_job_id" TEXT NOT NULL,
    "sequence_number" INTEGER NOT NULL,
    "stage" "generation_stage" NOT NULL,
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "generation_stage_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "generation_stage_event_workspace_id_idx" ON "generation_stage_event"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "generation_stage_event_generation_job_id_sequence_number_key" ON "generation_stage_event"("generation_job_id", "sequence_number");

-- AddForeignKey
ALTER TABLE "generation_stage_event" ADD CONSTRAINT "generation_stage_event_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A workspace's data: the house tenancy shape.
ALTER TABLE "generation_stage_event" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "generation_stage_event" FORCE ROW LEVEL SECURITY;
CREATE POLICY "generation_stage_event_active_workspace" ON "generation_stage_event"
  FOR ALL
  USING ("workspace_id" = current_setting('app.workspace_id', true))
  WITH CHECK ("workspace_id" = current_setting('app.workspace_id', true));
