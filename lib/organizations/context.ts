import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { retryOnceBeforeBody } from '@/lib/workspaces/retryBeforeBody';

// Runtime half of the organization-RLS pair (Story 6.10). The DB half lives in
// prisma/migrations/.../add_organization_tier: the `organization` and
// `organization_membership` tables ENABLE + FORCE row-level security, and their
// policies read two per-transaction GUCs —
//   app.user_id          — the authenticated user's id (so a user's own
//                          membership rows + the orgs they belong to are
//                          visible BEFORE any org context is bound; this is what
//                          the org switcher / bootstrap path read)
//   app.organization_id  — the ACTIVE org id (the org row itself + its
//                          membership rows are visible/mutable only when this
//                          matches; UPDATE/DELETE on org + membership gate on it)
//
// Until this layer existed the org repos (organizationRepository,
// organizationMembershipRepository — 6.10.3) carried `*InTx` reads that assumed
// these GUCs would be bound by "6.10.4's org-context layer". This file IS that
// layer.
//
// Why $transaction (not $executeRaw on the singleton): every binding is
// transaction-scoped — outside a transaction each statement is its own implicit
// txn, so the GUC would die between the bind and the next query, leaving the RLS
// policies seeing NULL and hiding everything. Wrapping the work in $transaction
// binds the GUCs to every query routed through `tx`. Why `app_bind_local(name,
// value)` (MOTIR-12708): `SET LOCAL` can't take a parameter binding, so a
// user-supplied id would be interpolated into the statement text (injection risk,
// and the id would reach monitoring traces); and a DIRECT `set_config(..., true)`,
// though parameterised, is on AWS's list of statements that pin an RDS Proxy
// session. `app_bind_local` is a stored function wrapping `set_config(name,
// value, true)` — same setting, same transaction-local lifetime, value still a
// bound parameter — and calling a stored function does not pin. (Mirrors
// lib/workspaces/context.ts exactly; the decision is
// docs/decisions/bound-read-transaction-shape.md § *Binding without pinning*.)

export interface OrganizationContext {
  userId: string;
  organizationId: string;
}

/**
 * Opens a Prisma transaction, binds the user + active-org GUCs the
 * organization RLS policies read, and invokes `fn` with the transaction
 * client. Every query issued through `tx` inside `fn` sees the GUCs and is
 * RLS-scoped to the org; once the transaction ends the GUCs are discarded.
 *
 * Used by the org-scoped write/read flows in organizationsService that operate
 * WITHIN a known active org (rename, member add/remove/role-change, the
 * cross-workspace roster) — the org-tier analogue of withWorkspaceContext.
 */
export async function withOrgContext<T>(
  ctx: OrganizationContext,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  // Retried once on a P2028 raised before `fn` starts, as in `withWorkspaceContext`.
  return retryOnceBeforeBody(
    (bodyStarted, settled) =>
      settled(
        db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT app_bind_local('app.user_id', ${ctx.userId})`;
          await tx.$executeRaw`SELECT app_bind_local('app.organization_id', ${ctx.organizationId})`;
          return bodyStarted(() => fn(tx));
        }),
      ),
    'org',
  );
}

/**
 * Opens a Prisma transaction binding ONLY the active-org GUC (no `app.user_id`),
 * then invokes `fn` with the transaction client. This is the context for a
 * TRUSTED SERVICE-TO-SERVICE writer that operates on one org WITHOUT an acting
 * user — the 8.1 billing-propagation inbound route (motir-ai writing
 * Stripe-derived subscription state, authenticated by the shared service bearer
 * at the route edge; see `lib/billing/serviceAuth.ts`).
 *
 * Why org-GUC-only is sufficient AND safe: the `organization` table's
 * `organization_mutate_active` UPDATE policy (add_organization_tier) gates purely
 * on `"id" = current_setting('app.organization_id')` — it requires NO user — so
 * binding the target org id admits the UPDATE for EXACTLY that one row and
 * nothing else. The bearer is the authorization; this GUC only RLS-scopes the
 * write. Unlike `withSystemContext` (which binds the cross-table system_admin
 * flag), this stays row-scoped to a single org, so it grants no broader reach.
 *
 * SECURITY: the org id here comes from the service-authenticated request body —
 * legitimate, because the policy confines the effect to that org's own row
 * (a caller cannot touch another org, nor any other table). Do NOT extend this
 * helper to also bind `app.user_id` or `app.system_admin` from request data.
 */
export async function withOrgServiceWriteContext<T>(
  organizationId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return retryOnceBeforeBody(
    (bodyStarted, settled) =>
      settled(
        db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT app_bind_local('app.organization_id', ${organizationId})`;
          return bodyStarted(() => fn(tx));
        }),
      ),
    'org_service_write',
  );
}

/**
 * Bind `app.organization_id` on a transaction that is ALREADY open — the one case the
 * `with*Context` wrappers above cannot serve, because the org id is not known until
 * partway through the transaction.
 *
 * The caller is `workspacesService.addMember` (MOTIR-2527): it opens a
 * `withWorkspaceContext` transaction to insert the workspace membership, learns the
 * workspace's organization from the row it then reads, and only THEN performs the
 * upward org auto-join — whose INSERT is gated by `org_membership_insert_active_or_bootstrap`
 * on this GUC. Splitting that into two transactions would break the atomicity the
 * upward-membership invariant depends on (6.10.2 §5i: you cannot be in a workspace
 * without being in its org), so the binding moves instead.
 *
 * `app_bind_local` binds transaction-LOCALLY, so the binding dies with `tx` exactly as
 * the wrappers' do. SECURITY: same constraint as `withOrgServiceWriteContext` — the id
 * must come from a TRUSTED resolution (here, the workspace row's own `organizationId`),
 * never from request input.
 */
export async function bindOrganizationContext(
  tx: Prisma.TransactionClient,
  organizationId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT app_bind_local('app.organization_id', ${organizationId})`;
}
