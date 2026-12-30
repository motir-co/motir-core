-- Bug MOTIR-13820 — delete every `watcher` row held by the Motir system account.
--
-- The account was auto-added as a watcher of each item it filed or commented on.
-- Nobody reads its notifications, and its address (`system@motir.internal`) is
-- reserved and cannot receive mail, so each row only queued mail that bounces and
-- counted one watcher too many. `watchersService.autoWatch` no longer adds it; the
-- rows already stored are deleted ONCE, here, at deploy. A no-op wherever the
-- account does not exist (self-hosted builds have none).
--
-- The address repeats `MOTIR_SYSTEM_USER_EMAIL` (`lib/ai/systemPrincipal.ts`): a
-- migration is a point in time and cannot import the application.
--
-- RLS: `watcher` is FORCE ROW LEVEL SECURITY and its ONLY policy is keyed on
-- `app.workspace_id`, so no system binding reaches a row. This block does not lean
-- on the migration role being the BYPASSRLS owner: it binds `app.system_admin`
-- transaction-locally to LIST the workspaces (`workspace_system_read`), then binds
-- each one in turn for its DELETE. The integration test replays the file under
-- both roles.
--
-- IDEMPOTENT: a second run finds nothing to delete. One `DO` block, so the file is
-- a single statement the test replays verbatim. No schema change.
DO $$
DECLARE
  motir_id text;
  ws text;
  n integer;
  removed integer := 0;
BEGIN
  SELECT u."id" INTO motir_id FROM "user" u WHERE u."email" = 'system@motir.internal';
  IF motir_id IS NULL THEN
    RAISE NOTICE 'MOTIR-13820: no Motir system account here; nothing to remove';
    RETURN;
  END IF;

  PERFORM set_config('app.system_admin', 'true', true);

  FOR ws IN SELECT w."id" FROM "workspace" w LOOP
    PERFORM set_config('app.workspace_id', ws, true);

    DELETE FROM "watcher" wa
     USING "work_item" wi
     WHERE wi."id" = wa."work_item_id"
       AND wi."workspaceId" = ws
       AND wa."user_id" = motir_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    removed := removed + n;
  END LOOP;

  PERFORM set_config('app.workspace_id', '', true);
  PERFORM set_config('app.system_admin', '', true);

  RAISE NOTICE 'MOTIR-13820: removed % watcher row(s) held by the Motir system account', removed;
END $$;
