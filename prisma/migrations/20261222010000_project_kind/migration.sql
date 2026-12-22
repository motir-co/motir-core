-- MOTIR-13165 (Story MOTIR-13098) — a project gains a KIND: `regular` (every project
-- that existed before kinds) or `build_directly` (the project Motir creates for an app
-- built directly).
--
-- Additive: the enum type and one NOT NULL column whose default makes every existing
-- row `regular`, so there is no data step. `project` already carries its tenancy and
-- RLS policy, so a new column brings no policy change.

CREATE TYPE "project_kind" AS ENUM ('regular', 'build_directly');

ALTER TABLE "project"
  ADD COLUMN "kind" "project_kind" NOT NULL DEFAULT 'regular';
