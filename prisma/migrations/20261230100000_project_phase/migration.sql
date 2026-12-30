-- MOTIR-13807 (Story MOTIR-7137) — a project gains a PHASE: `developing` (still being
-- built, every merged change ships) or `live` (launched, may ship on a release train).
--
-- Additive: the enum type and one NOT NULL column whose default makes every existing
-- row `developing`, so there is no data step. `project` already carries its tenancy and
-- RLS policy, so a new column brings no policy change.

CREATE TYPE "project_phase" AS ENUM ('developing', 'live');

ALTER TABLE "project"
  ADD COLUMN "phase" "project_phase" NOT NULL DEFAULT 'developing';
