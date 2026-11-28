-- What Motir's own maintenance of a Motir-hosted repository's SCIP upload credential
-- has reached (MOTIR-12357 · story MOTIR-12262). A hosted repository's credential is
-- generated, installed, repaired and rotated by Motir with no person step, so the row
-- records how far the last pass got rather than anything a person did.
--
-- None of these columns holds a token: the token lives only in the repository's
-- Actions secret. The pending id is a CREDENTIAL ID, kept between the mint and the
-- secret write so a pass that dies there leaves a record the next pass revokes; the
-- code-graph repository id and upload host are the two values the mint answered,
-- kept because the code graph's list answers neither and the variable repair needs
-- both.
--
-- ADDITIVE: six NULLABLE columns on an existing tenant table, nothing backfilled, and
-- no policy changes — `project_repository`'s RLS covers them. The two text columns
-- with a fixed vocabulary are held to it by CHECK constraints, the house form for a
-- small closed set that is not worth a Postgres enum type.
ALTER TABLE "project_repository"
  ADD COLUMN "scip_upload_managed_state" TEXT,
  ADD COLUMN "scip_upload_repair_step" TEXT,
  ADD COLUMN "scip_upload_pending_credential_id" TEXT,
  ADD COLUMN "scip_upload_codegraph_repository_id" TEXT,
  ADD COLUMN "scip_upload_url" TEXT,
  ADD COLUMN "scip_upload_maintenance_claimed_until" TIMESTAMP(3);

ALTER TABLE "project_repository"
  ADD CONSTRAINT "project_repository_scip_upload_managed_state_check"
  CHECK ("scip_upload_managed_state" IN ('installed', 'repairing', 'waiting_for_code_graph'));

ALTER TABLE "project_repository"
  ADD CONSTRAINT "project_repository_scip_upload_repair_step_check"
  CHECK ("scip_upload_repair_step" IN ('mint', 'secret', 'variables', 'revoke_old'));
