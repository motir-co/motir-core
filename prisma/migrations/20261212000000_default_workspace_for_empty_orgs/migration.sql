-- MOTIR-12789 — give every organization that holds NO workspace its default one.
--
-- Until this change the org menu's "Create organization"
-- (`organizationsService.createOrganization`) inserted the org and its owner
-- membership only, so a new org held no workspace and nothing could be created
-- in it: every project create answered `NO_WORKSPACE`. It now creates the
-- default workspace in the same transaction, as signup always has. This backfill
-- gives the orgs made before the fix the same shape: a workspace named after the
-- org, on the org's slug, with the org's owner as its `manager`.
--
-- Skipped, and reported: an org that is CLOSING (`closing_since`) or ERASED
-- (`erased_at`) — `workspacesService.createWorkspace` refuses a new workspace in
-- one (`assertOrgNotClosing`) — and an org with no owner, which the one-owner
-- invariant (20260925120000) leaves no way to reach.
--
-- The slug: the org's own, as the create path uses, unless a workspace already
-- holds it (org slugs and workspace slugs are unique separately, and the old
-- create path checked only the org's); then the org's slug plus a 4-character
-- suffix, the create path's own retry shape.
--
-- ONE `DO` block, so the file is a single statement the migration test replays
-- verbatim. IDEMPOTENT: a second run finds no org without a workspace.
--
-- RLS: `workspace` and `workspace_membership` are FORCE ROW LEVEL SECURITY; this
-- runs as the migration role, the BYPASSRLS owner, as every data migration in
-- this directory does. One `RAISE NOTICE` per org: the deploy log is the report.
DO $$
DECLARE
  org RECORD;
  owner_id TEXT;
  ws_slug TEXT;
  ws_id TEXT;
BEGIN
  FOR org IN
    SELECT o."id", o."name", o."slug", o."closing_since", o."erased_at"
      FROM "organization" o
     WHERE NOT EXISTS (SELECT 1 FROM "workspace" w WHERE w."organizationId" = o."id")
     ORDER BY o."createdAt", o."id"
  LOOP
    IF org."closing_since" IS NOT NULL OR org."erased_at" IS NOT NULL THEN
      RAISE NOTICE 'MOTIR-12789 organization % (%): closing or erased, left without a workspace',
        org."id", org."slug";
      CONTINUE;
    END IF;

    SELECT m."userId" INTO owner_id
      FROM "organization_membership" m
     WHERE m."organizationId" = org."id" AND m."role" = 'owner'
     ORDER BY m."createdAt", m."id"
     LIMIT 1;
    IF owner_id IS NULL THEN
      RAISE NOTICE 'MOTIR-12789 organization % (%): no owner, left without a workspace',
        org."id", org."slug";
      CONTINUE;
    END IF;

    ws_slug := org."slug";
    WHILE EXISTS (SELECT 1 FROM "workspace" w WHERE w."slug" = ws_slug) LOOP
      ws_slug := org."slug" || '-' || substr(md5(random()::text), 1, 4);
    END LOOP;

    ws_id := gen_random_uuid()::text;
    INSERT INTO "workspace" ("id", "organizationId", "name", "slug", "createdAt", "updatedAt")
    VALUES (ws_id, org."id", org."name", ws_slug, now(), now());
    INSERT INTO "workspace_membership"
      ("id", "userId", "workspaceId", "workspace_role", "createdAt", "updatedAt")
    VALUES (gen_random_uuid()::text, owner_id, ws_id, 'manager', now(), now());

    RAISE NOTICE 'MOTIR-12789 organization % (%): default workspace % (%) managed by %',
      org."id", org."slug", ws_id, ws_slug, owner_id;
  END LOOP;
END $$;
