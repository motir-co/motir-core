-- MOTIR-12509 — no repository is refused for its size any more.
--
-- motir-codegraph removed its `repository_too_large` refusal, so motir-core no
-- longer pauses a repository with `paused_index_repository_too_large` or records
-- the refused size on `github_repo.index_refused_*`. Rows written before this
-- release still carry both, and each one keeps a repository out of indexing:
--
--   * the pause kept the repository out of both catch-up sweep arms: the
--     paused arm skipped this reason by name, and the retry arm takes only
--     unpaused rows, so a size pause never lifted by itself;
--   * the refused-at stamp kept it out of the retry arm too, and drove the
--     retired `/code` block and onboarding refusal.
--
-- Clearing the pause hands these repositories back to the catch-up sweep, which
-- re-dispatches the ones whose graph is missing or behind. The three
-- `index_refused_*` columns are `@ignore`d in this release and dropped in the
-- next one (docs/decisions/delivery-reader-migration.md §6a); this only clears
-- their values. Data only and idempotent: a second run matches no row.
UPDATE "github_repo"
SET "index_paused_reason" = NULL,
    "index_paused_at" = NULL
WHERE "index_paused_reason" = 'paused_index_repository_too_large';

UPDATE "github_repo"
SET "index_refused_size_bytes" = NULL,
    "index_refused_cap_bytes" = NULL,
    "index_refused_at" = NULL
WHERE "index_refused_at" IS NOT NULL
   OR "index_refused_size_bytes" IS NOT NULL
   OR "index_refused_cap_bytes" IS NOT NULL;
