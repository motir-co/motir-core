// How a transaction-local GUC binding is WRITTEN in real SQL — the one fact both
// tenancy scanners (`bareTransactionScan`, `contextArmScan`) read off a string
// literal to place a transaction's binding (MOTIR-12708).
//
// Two forms bind, and both are recognised:
//   * `app_bind_local('<name>', …)` — the form every running service uses since
//     MOTIR-12708 (`prisma/migrations/20261209230000_app_bind_local`): a stored
//     function wrapping `set_config(name, value, true)`, because a DIRECT
//     `set_config` pins an RDS Proxy session and a stored-function call does not.
//   * `set_config('<name>', …)` — what that function calls, and what lib/ code
//     wrote before it. It still BINDS, so a scanner asking "is this statement
//     bound?" must still read it as a binding. Whether it may be SENT by ordinary
//     traffic is a different question, answered by
//     `tests/rls/proxy-pinning-guard.test.ts`, which forbids it in the code the
//     services run. Keeping the two questions in two guards is what stops a
//     tenancy scanner from going quiet the day someone writes the old form.
//
// The setting's NAME is matched as a literal immediately after the opening
// parenthesis, which is why every binding keeps its name literal in the SQL and
// passes only the VALUE as a parameter.

/** The SQL functions whose call binds a setting for the current transaction. */
export const GUC_BIND_FUNCTIONS = ['app_bind_local', 'set_config'] as const;

/**
 * Does `sqlText` (one literal fragment of a statement) bind a setting whose name
 * starts with `namePrefix`? Pass `'app.'` for "any app GUC", or a full name with
 * its closing quote (`"app.workspace_id'"`) for exactly one.
 */
export function bindsGucText(sqlText: string, namePrefix: string): boolean {
  return GUC_BIND_FUNCTIONS.some((fn) => sqlText.includes(`${fn}('${namePrefix}`));
}
