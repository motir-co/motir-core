-- Stopping a build and the budget check-in (Story MOTIR-13273 · MOTIR-13746): two job
-- statuses, the person's stop request, the pause with its answer, the snapshot a resumed run
-- is given back, and `stopped` as an outcome of a change and of a run's credit record.
-- Expand-only: values appended to three existing enum types, one new enum type, five
-- nullable columns with no default, one foreign key and its index. It drops, renames and
-- narrows nothing and rewrites no row. No new value is used here: Postgres refuses a value
-- added in the same transaction.
-- The job table's row-level security policy covers the new columns as it stands.

-- AlterEnum
ALTER TYPE "generation_job_status" ADD VALUE 'stopped';
ALTER TYPE "generation_job_status" ADD VALUE 'paused';

-- AlterEnum
ALTER TYPE "direct_change_outcome" ADD VALUE 'stopped';

-- AlterEnum
ALTER TYPE "direct_run_credit_outcome" ADD VALUE 'stopped';

-- CreateEnum
CREATE TYPE "generation_job_check_in_answer" AS ENUM ('keep_building', 'finish_up');

-- AlterTable
ALTER TABLE "generation_job" ADD COLUMN     "check_in_answer" "generation_job_check_in_answer",
ADD COLUMN     "paused_at" TIMESTAMP(3),
ADD COLUMN     "resume_snapshot" JSONB,
ADD COLUMN     "stop_requested_at" TIMESTAMP(3),
ADD COLUMN     "stop_requested_by_user_id" TEXT;

-- CreateIndex
CREATE INDEX "generation_job_stop_requested_by_user_id_idx" ON "generation_job"("stop_requested_by_user_id");

-- AddForeignKey
ALTER TABLE "generation_job" ADD CONSTRAINT "generation_job_stop_requested_by_user_id_fkey" FOREIGN KEY ("stop_requested_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
