-- MOTIR-13739: the organization erasure sweep removes what the org hosts at its
-- providers before it deletes the hosted repositories, and records that as its
-- own first step (`docs/decisions/organization-deletion.md` §6).
--
-- Additive: no row changes. A request already past `git` keeps its step; the
-- workspace delete it still has to run tears hosting down itself.
ALTER TYPE "organization_erasure_step" ADD VALUE IF NOT EXISTS 'hosting' BEFORE 'git';
