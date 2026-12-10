-- `app_bind_local(setting, value)` — bind a setting for the CURRENT TRANSACTION
-- ONLY, through a call RDS Proxy does not pin on (MOTIR-12708).
--
-- Every transaction motir-core opens for a customer first binds who is asking —
-- `app.user_id`, `app.workspace_id`, `app.project_id`, `app.organization_id`,
-- `app.system_admin`, `app.bootstrap_slug`, `app.platform_staff` — and the
-- row-level security policies read those settings. They used to be bound with
-- `SELECT set_config(name, value, true)`, which AWS lists as PINNING an RDS Proxy
-- session even though the value is transaction-local: the proxy stops sharing the
-- connection until the client disconnects, so behind a proxy almost every
-- connection would be pinned. AWS's pinning page states that calling a stored
-- function does not pin, so the running services bind through this function.
--
-- WHAT IT IS, AND WHY EACH CLAUSE:
--   * It calls `pg_catalog.set_config(setting, value, true)` — the same built-in,
--     the same name, the same value and the same TRANSACTION-LOCAL lifetime, so
--     every policy sees exactly what it saw before and the binding is gone at
--     COMMIT or ROLLBACK. Returns the new value, as `set_config` does.
--   * SECURITY INVOKER (the default, stated): it runs with the CALLER's rights,
--     so it grants nothing the caller could not already do with `set_config`.
--   * NO `SET` clause: a function-level `SET` would make PostgreSQL save and
--     restore settings around the call, and a value set inside must OUTLIVE the
--     call for the rest of the transaction. The body is schema-qualified instead,
--     so a caller's `search_path` cannot substitute another `set_config`.
--   * VOLATILE: it changes state, and must never be folded or cached.
--   * `value` is a bound parameter at every call site, so a user id, workspace id
--     or slug never appears in a statement's text — out of SQL injection's reach
--     and out of monitoring traces.
--
-- Safe to apply before the code that uses it ships, and to roll the code back
-- after: the old `set_config` calls keep working with this function present.

CREATE OR REPLACE FUNCTION app_bind_local(setting text, value text)
RETURNS text
LANGUAGE sql
VOLATILE
SECURITY INVOKER
AS $$
  SELECT pg_catalog.set_config(setting, value, true)
$$;

COMMENT ON FUNCTION app_bind_local(text, text) IS
  'MOTIR-12708: set_config(setting, value, true) behind a stored function, so binding a transaction-local setting does not pin an RDS Proxy session.';

-- Any role that may call set_config may call this; it is the PUBLIC default for a
-- new function, written down so a reader does not have to know that.
GRANT EXECUTE ON FUNCTION app_bind_local(text, text) TO PUBLIC;
