-- The `released` state of a project-repository row (Story MOTIR-8365 · MOTIR-13392): Motir
-- took the app down and archived the repository it had created. Additive, no backfill: no
-- stored row carries it until the code that ships with it writes one.
--
-- Anchored AFTER 'created' because the datamodel declares the value there. An unanchored
-- ADD VALUE appends it at the end, and `prisma migrate diff --exit-code` then reports the
-- two enum orders as drift.
ALTER TYPE "project_repo_state" ADD VALUE 'released' AFTER 'created';
