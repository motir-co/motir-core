-- MOTIR-13481 — a production release holds a lease while it is `releasing`.
--
-- The process running the release renews `lease_expires_at` for as long as it
-- runs, so a row whose lease has lapsed is a release whose process stopped, and
-- it is settled to `failed` instead of refusing every later release. NULL on a
-- row that never held one: every release that has ended, and one opened by a
-- process still on the version before this column (read by its age instead,
-- `hostedReleaseRepository`).
--
-- The index serves the sweep's read of the lapsed rows across all workspaces.
-- No policy changes: the table's row-level security already covers the column.
ALTER TABLE "hosted_release" ADD COLUMN "lease_expires_at" TIMESTAMPTZ(3);
CREATE INDEX "hosted_release_state_lease_expires_at_idx" ON "hosted_release"("state", "lease_expires_at");
