-- An import runs as a background job and can be stopped (MOTIR-13898): the run's
-- identity, the connection it reads with, what its screen shows, the stop request,
-- and per issue what the run did with it and whether its parent and links are still
-- to be wired. Expand-only: one value appended to an existing enum type (used by no
-- statement here, as Postgres requires), nullable columns, and one boolean with a
-- constant default. The tables' row-level security policies cover the new columns.

-- AlterEnum
ALTER TYPE "import_status" ADD VALUE 'stopped';

-- AlterTable
ALTER TABLE "import" ADD COLUMN     "planned_count" INTEGER,
ADD COLUMN     "run_connection" JSONB,
ADD COLUMN     "run_id" TEXT,
ADD COLUMN     "run_owner" TEXT,
ADD COLUMN     "run_progress" JSONB,
ADD COLUMN     "stop_requested_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "imported_issue" ADD COLUMN     "edges_pending" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "run_id" TEXT,
ADD COLUMN     "run_plan" TEXT;
