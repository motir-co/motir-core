import { randomUUID } from 'node:crypto';
import type {
  HostedApplicationAccess,
  HostedApplicationState,
  HostedIdleMode,
  HostedReleaseState,
  HostingShape,
  HostingSize,
  HostingTarget,
  Prisma,
} from '@/generated/prisma/client';
import type { HostedApplicationWithReleases } from '@/lib/mappers/hostedApplicationMappers';

// Single-op data access for `hosted_application` — one production home per Motir
// repository row (Story MOTIR-9797 · MOTIR-10026). Reads and writes take a required `tx`;
// the table's `hosted_application_workspace_or_system` policy admits the system
// context the release paths run under and the bound workspace's own session.

/** Who restored a release (MOTIR-10035) and who asked for it (MOTIR-10103),
 *  for its DTO. */
const RELEASE_PEOPLE = {
  restoredBy: { select: { id: true, name: true } },
  requestedBy: { select: { id: true, name: true } },
} as const;
const WITH_RELEASES = {
  currentRelease: { include: RELEASE_PEOPLE },
  previousRelease: { include: RELEASE_PEOPLE },
} as const;
/** The default reads never select the database URL's ciphertext: only
 *  `findDatabaseById` does, for the production database service (MOTIR-10028). */
const WITHOUT_SECRET = { databaseUrlCiphertext: true } as const;

/** What the health prober reads of an application (MOTIR-12106). */
export interface HostedApplicationProbeTarget {
  id: string;
  workspaceId: string;
  projectId: string;
  projectRepositoryId: string;
  target: HostingTarget;
  productionAddress: string | null;
  projectKey: string;
  repositoryName: string;
  seedSource: string;
  currentRelease: {
    id: string;
    state: HostedReleaseState;
    commitSha: string;
    providerReleaseId: string | null;
    providerRef: string | null;
  } | null;
}

/** What the production usage meter reads of an application (MOTIR-12108). */
export interface HostedApplicationMeterTarget {
  id: string;
  workspaceId: string;
  organizationId: string;
  projectId: string;
  projectRepositoryId: string;
  target: HostingTarget;
  /** The takeover handover state (MOTIR-12126): a `grace` application is exempt
   *  from the out-of-credits actions (MOTIR-12143). */
  state: HostedApplicationState;
  /** When a `grace` application's window ends (MOTIR-12126); null otherwise. */
  stopsAt: Date | null;
  idleMode: HostedIdleMode;
  creditsExhaustedSince: Date | null;
  databaseProjectId: string | null;
  seedSource: string;
  hostingSize: HostingSize | null;
  hostingShape: HostingShape | null;
  /** The organisation's enterprise tenant AWS account's state, or null. */
  tenantAccountState: string | null;
  currentRelease: {
    id: string;
    state: HostedReleaseState;
    liveAt: Date | null;
    providerReleaseId: string | null;
    providerRef: string | null;
  } | null;
}

/** What the production database service reads of an application. */
export interface HostedApplicationDatabaseRow {
  id: string;
  workspaceId: string;
  projectRepositoryId: string;
  target: HostingTarget;
  databaseProjectId: string | null;
  databaseUrlCiphertext: string | null;
}

export interface HostedApplicationInsert {
  workspaceId: string;
  projectId: string;
  projectRepositoryId: string;
  target: HostingTarget;
  slug: string;
  productionAddress: string | null;
  /** The idle policy it starts with (MOTIR-12107), as its two columns. */
  idleMode: HostedIdleMode;
  idleSeconds: number | null;
}

/** The tombstone prefix a released application's slug is rewritten to
 *  (MOTIR-12126). `--` is reserved inside application labels by the address
 *  decision, so the shipped slug derivation can never produce it, and the old
 *  slug is free for another application in the workspace. */
export const RELEASED_SLUG_PREFIX = 'released--';

/** A released application's slug: `released--<id>`. */
export const releasedSlugOf = (id: string) => `${RELEASED_SLUG_PREFIX}${id}`;

/** What a handover state move may set beside the state (MOTIR-12126). */
export interface HostedApplicationStateFields {
  stopsAt?: Date | null;
  handedOverAt?: Date | null;
  handedOverAccountId?: string | null;
}

/** An AWS-target application of an organisation, as the handover reads it. */
export interface HostedApplicationAwsRow {
  id: string;
  workspaceId: string;
  projectId: string;
  projectRepositoryId: string;
  slug: string;
  productionAddress: string | null;
  state: HostedApplicationState;
  upstreamAddress: string | null;
  currentReleaseId: string | null;
}

/** The teardown read of {@link hostedApplicationRepository.findTeardownByProjectRepository}. */
export interface HostedApplicationTeardown {
  id: string;
  projectRepositoryId: string;
  target: HostingTarget;
  state: HostedApplicationState;
  slug: string;
  productionAddress: string | null;
  productionAppName: string | null;
  currentReleaseId: string | null;
  previousReleaseId: string | null;
  databaseProjectId: string | null;
  customDomainCount: number;
}

/** What the teardown reads select. */
const TEARDOWN_SELECT = {
  id: true,
  projectRepositoryId: true,
  target: true,
  state: true,
  slug: true,
  productionAddress: true,
  productionAppName: true,
  currentReleaseId: true,
  previousReleaseId: true,
  databaseProjectId: true,
  _count: { select: { customDomains: true } },
} as const;

function toTeardown(
  row: Omit<HostedApplicationTeardown, 'customDomainCount'> & {
    _count: { customDomains: number };
  },
): HostedApplicationTeardown {
  const { _count, ...rest } = row;
  return { ...rest, customDomainCount: _count.customDomains };
}

export const hostedApplicationRepository = {
  async findById(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationWithReleases | null> {
    return tx.hostedApplication.findUnique({
      where: { id },
      include: WITH_RELEASES,
      omit: WITHOUT_SECRET,
    });
  },

  /**
   * What the host contract reads of the application a customer domain names
   * (ADR MOTIR-9521 §3) — run under the system context, since the contract is
   * anonymous and the domain row already proved which workspace it is.
   */
  async findForHostContract(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<{
    id: string;
    workspaceId: string;
    /** The row the launch created: the link to the app's build record. */
    projectRepositoryId: string;
    slug: string;
    target: HostingTarget;
    productionAppName: string | null;
    currentReleaseId: string | null;
    productionAddress: string | null;
    state: HostedApplicationState;
    /** Who may open it (MOTIR-12966); `applicationAccessOf` reads it and fails
     *  closed on a value it does not know. */
    access: string | null;
  } | null> {
    const row = await tx.hostedApplication.findUnique({
      where: { id },
      select: {
        id: true,
        workspaceId: true,
        projectRepositoryId: true,
        slug: true,
        target: true,
        productionAppName: true,
        currentReleaseId: true,
        productionAddress: true,
        state: true,
        access: true,
      },
    });
    return row;
  },

  async findByProjectRepository(
    projectRepositoryId: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationWithReleases | null> {
    return tx.hostedApplication.findUnique({
      where: { projectRepositoryId },
      include: WITH_RELEASES,
      omit: WITHOUT_SECRET,
    });
  },

  async findByProductionAddress(
    productionAddress: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationWithReleases | null> {
    return tx.hostedApplication.findUnique({
      where: { productionAddress },
      include: WITH_RELEASES,
      omit: WITHOUT_SECRET,
    });
  },

  /**
   * The workspace's applications as the Custom domains pane's picker names them
   * (MOTIR-9529): the id it sends, the owning project's name it shows and the
   * slug beside it, by name then slug. An application carries no name of its
   * own, so its project's is the one a member recognises.
   */
  async listForDomainPicker(
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<{ id: string; name: string; slug: string }[]> {
    const rows = await tx.hostedApplication.findMany({
      where: { workspaceId },
      select: { id: true, slug: true, project: { select: { name: true } } },
      orderBy: [{ project: { name: 'asc' } }, { slug: 'asc' }],
    });
    return rows.map((r) => ({ id: r.id, name: r.project.name, slug: r.slug }));
  },

  /** Every slug the workspace's applications hold — what a new slug must avoid. */
  async listSlugsInWorkspace(workspaceId: string, tx: Prisma.TransactionClient): Promise<string[]> {
    const rows = await tx.hostedApplication.findMany({
      where: { workspaceId },
      select: { slug: true },
    });
    return rows.map((r) => r.slug);
  },

  /**
   * Insert the repository's application unless one exists, ONE statement: the
   * unique index on `project_repository_id` arbitrates two first deploys inside
   * the statement, so the loser inserts nothing rather than failing. Returns the
   * new row's id, or null when the row already existed. `@default(cuid())` and
   * `@updatedAt` are Prisma-side, so the INSERT supplies both (the
   * `repoDeploymentRepository` precedent).
   */
  async insertIfAbsent(
    input: HostedApplicationInsert,
    tx: Prisma.TransactionClient,
  ): Promise<string | null> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "hosted_application" (
        "id", "workspace_id", "project_id", "project_repository_id", "target",
        "slug", "production_address", "idle_mode", "idle_seconds", "created_at", "updated_at"
      )
      VALUES (
        ${randomUUID()}, ${input.workspaceId}, ${input.projectId},
        ${input.projectRepositoryId}, ${input.target}::"hosting_target", ${input.slug},
        ${input.productionAddress}, ${input.idleMode}::"hosted_idle_mode", ${input.idleSeconds}::int,
        NOW(), NOW()
      )
      ON CONFLICT ("project_repository_id") DO NOTHING
      RETURNING "id"
    `;
    return rows[0]?.id ?? null;
  },

  async setProductionAddress(
    id: string,
    productionAddress: string | null,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.hostedApplication.update({ where: { id }, data: { productionAddress } });
  },

  async setSlug(id: string, slug: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.hostedApplication.update({ where: { id }, data: { slug } });
  },

  async setPointers(
    id: string,
    pointers: { currentReleaseId: string | null; previousReleaseId: string | null },
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.hostedApplication.update({ where: { id }, data: pointers });
  },

  /** Record the provider app the application runs on. A repeat with the same
   *  name writes nothing. */
  async setProductionAppName(
    id: string,
    appName: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.hostedApplication.updateMany({
      where: { id, OR: [{ productionAppName: null }, { productionAppName: { not: appName } }] },
      data: { productionAppName: appName },
    });
  },

  /** Record production switched on (MOTIR-10027): the app, when it was first
   *  enabled and when its deploy token was last minted. */
  async markProductionEnabled(
    id: string,
    input: { appName: string; enabledAt: Date; mintedAt: Date },
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.hostedApplication.update({
      where: { id },
      data: {
        productionAppName: input.appName,
        productionEnabledAt: input.enabledAt,
        productionTokenMintedAt: input.mintedAt,
      },
    });
  },

  /** Forget that production was switched on (MOTIR-12132): a takeover that
   *  failed before the transfer removed the deploy credential and variables, so
   *  the backfill's next `enableProduction` must run its full path again. */
  async clearProductionEnablement(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.hostedApplication.update({
      where: { id },
      data: { productionEnabledAt: null, productionTokenMintedAt: null },
    });
  },

  /** The application's database columns, ciphertext included — the one read
   *  that selects it (MOTIR-10028). */
  async findDatabaseById(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationDatabaseRow | null> {
    return tx.hostedApplication.findUnique({
      where: { id },
      select: {
        id: true,
        workspaceId: true,
        projectRepositoryId: true,
        target: true,
        databaseProjectId: true,
        databaseUrlCiphertext: true,
      },
    });
  },

  /**
   * Record the application's production database, ONCE: the UPDATE matches only
   * while no ciphertext is stored, so a second writer changes nothing. Returns
   * whether this call wrote it.
   */
  async setDatabase(
    id: string,
    input: { databaseProjectId: string; databaseUrlCiphertext: string },
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.hostedApplication.updateMany({
      where: { id, databaseUrlCiphertext: null },
      data: input,
    });
    return count === 1;
  },

  /**
   * Take the application row's `FOR UPDATE` lock, and report whether it matched.
   * A lock over zero rows locks nothing and reports success, so the caller turns
   * `false` into a refusal (the `workspaceRepository.lockByIdForUpdate` rule).
   */
  /**
   * What deleting a hosted repository must tear down of its application
   * (MOTIR-11981; design/repository-set §19): the production app, its database,
   * the releases that name it and how many custom domains are bound to it. A
   * select, not the release list — the teardown needs only the pointers.
   */
  async findTeardownByProjectRepository(
    projectRepositoryId: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationTeardown | null> {
    const row = await tx.hostedApplication.findUnique({
      where: { projectRepositoryId },
      select: TEARDOWN_SELECT,
    });
    return row ? toTeardown(row) : null;
  },

  /** The same teardown read, by the application's own id — what the stop at
   *  the end of a grace window reads (MOTIR-12135). */
  async findTeardownById(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationTeardown | null> {
    const row = await tx.hostedApplication.findUnique({ where: { id }, select: TEARDOWN_SELECT });
    return row ? toTeardown(row) : null;
  },

  /** The same teardown read for every application of a workspace, oldest first —
   *  what deleting the workspace must tear down (MOTIR-13739). */
  async listTeardownsByWorkspace(
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationTeardown[]> {
    const rows = await tx.hostedApplication.findMany({
      where: { workspaceId },
      select: TEARDOWN_SELECT,
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(toTeardown);
  },

  /** Lock every application of a workspace until `tx` ends, in id order, so no
   *  release or enablement can write one while its workspace is deleted. */
  async lockByWorkspace(workspaceId: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$queryRaw`
      SELECT "id" FROM "hosted_application"
      WHERE "workspace_id" = ${workspaceId} ORDER BY "id" FOR UPDATE
    `;
  },

  /**
   * Forget the application's production database once the provider has deleted
   * it (MOTIR-12135): the database project id and the encrypted URL, so a
   * retried stop has no database left to delete and nothing can decrypt a URL
   * to a database that no longer exists. Idempotent.
   */
  async clearDatabase(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.hostedApplication.updateMany({
      where: { id },
      data: { databaseProjectId: null, databaseUrlCiphertext: null },
    });
  },

  /**
   * Delete an application row once its production app and database are gone
   * (MOTIR-11981). Its releases cascade with it, and every custom domain bound
   * to it is released by the schema's own `SetNull`. Idempotent: an
   * already-deleted row deletes nothing.
   */
  async deleteById(id: string, tx: Prisma.TransactionClient): Promise<number> {
    const result = await tx.hostedApplication.deleteMany({ where: { id } });
    return result.count;
  },

  /**
   * Forget production's releases and app name once the app is destroyed
   * (MOTIR-11981), so a retried teardown has nothing left on the host to reach.
   */
  async clearProductionPointers(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.hostedApplication.updateMany({
      where: { id },
      data: { currentReleaseId: null, previousReleaseId: null, productionAppName: null },
    });
  },

  // ── The takeover handover (Story MOTIR-9800 · MOTIR-12126) ────────────────

  /**
   * Move the application's handover state to `to`, ONLY while it is in `from`,
   * setting `fields` beside it. One conditional UPDATE, so a caller is
   * look-before-act without a separate read; returns whether it wrote.
   */
  async setStateIfIn(
    id: string,
    from: readonly HostedApplicationState[],
    to: HostedApplicationState,
    fields: HostedApplicationStateFields,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.hostedApplication.updateMany({
      where: { id, state: { in: [...from] } },
      data: { state: to, ...fields },
    });
    return count === 1;
  },

  /** Record the address an AWS app's own front door answers on without Motir. */
  async setUpstreamAddress(
    id: string,
    upstreamAddress: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.hostedApplication.update({ where: { id }, data: { upstreamAddress } });
  },

  /**
   * Release a KEPT application's addresses when Motir stops serving it (the
   * address decision §3): `productionAddress` cleared and `slug` rewritten to its
   * tombstone, so both are free for another application. The row, its id and its
   * state are kept. The UPDATE matches only while either is still held, so a
   * second call changes nothing; returns whether it wrote.
   */
  async releaseAddresses(id: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const tombstone = releasedSlugOf(id);
    const { count } = await tx.hostedApplication.updateMany({
      where: { id, OR: [{ productionAddress: { not: null } }, { slug: { not: tombstone } }] },
      data: { productionAddress: null, slug: tombstone },
    });
    return count === 1;
  },

  /** The workspaces holding an application on one of `targets` — where the
   *  export expiry sweep looks (MOTIR-12134), read under the system context
   *  (the policy's system arm is on USING). */
  async listWorkspaceIdsByTargets(
    targets: readonly string[],
    tx: Prisma.TransactionClient,
  ): Promise<string[]> {
    const rows = await tx.hostedApplication.findMany({
      where: { target: { in: targets as HostingTarget[] } },
      select: { workspaceId: true },
      distinct: ['workspaceId'],
      orderBy: { workspaceId: 'asc' },
    });
    return rows.map((row) => row.workspaceId);
  },

  /** What a grace-window notice reads of its application (MOTIR-12136): its
   *  state, `stopsAt`, when it was handed over, and the repository it runs, by
   *  name. */
  async findForGraceNotice(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<{
    id: string;
    workspaceId: string;
    projectRepositoryId: string;
    state: HostedApplicationState;
    stopsAt: Date | null;
    handedOverAt: Date | null;
    repositoryName: string;
  } | null> {
    const row = await tx.hostedApplication.findUnique({
      where: { id },
      select: {
        id: true,
        workspaceId: true,
        projectRepositoryId: true,
        state: true,
        stopsAt: true,
        handedOverAt: true,
        projectRepository: { select: { name: true } },
      },
    });
    if (!row) return null;
    const { projectRepository, ...rest } = row;
    return { ...rest, repositoryName: projectRepository.name };
  },

  /** Every `grace` application whose `stopsAt` is after `after` and at or before
   *  `before`, soonest first — what the grace-notice reminder sweep walks
   *  (MOTIR-12136). */
  async listInGraceStoppingBetween(
    after: Date,
    before: Date,
    tx: Prisma.TransactionClient,
  ): Promise<{ id: string; workspaceId: string; stopsAt: Date | null }[]> {
    return tx.hostedApplication.findMany({
      where: { state: 'grace', stopsAt: { gt: after, lte: before } },
      select: { id: true, workspaceId: true, stopsAt: true },
      orderBy: { stopsAt: 'asc' },
    });
  },

  /** Every `grace` application whose `stopsAt` is at or before `before`, soonest
   *  first — what the stop job walks. */
  async listInGraceStoppingBy(
    before: Date,
    tx: Prisma.TransactionClient,
  ): Promise<{ id: string; workspaceId: string; stopsAt: Date | null }[]> {
    return tx.hostedApplication.findMany({
      where: { state: 'grace', stopsAt: { lte: before } },
      select: { id: true, workspaceId: true, stopsAt: true },
      orderBy: { stopsAt: 'asc' },
    });
  },

  /**
   * The AWS-target applications of every workspace in the organisation — what
   * the organisation-wide handover moves, read under the system context (the
   * policy's system arm is on USING).
   */
  async listAwsByOrganization(
    organizationId: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationAwsRow[]> {
    return tx.hostedApplication.findMany({
      where: { target: 'aws', workspace: { organizationId } },
      select: {
        id: true,
        workspaceId: true,
        projectId: true,
        projectRepositoryId: true,
        slug: true,
        productionAddress: true,
        state: true,
        upstreamAddress: true,
        currentReleaseId: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  },

  /** The application's stored idle policy columns (MOTIR-12107), or null when
   *  no such application exists. */
  async findIdlePolicy(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<{ idleMode: HostedIdleMode; idleSeconds: number | null } | null> {
    return tx.hostedApplication.findUnique({
      where: { id },
      select: { idleMode: true, idleSeconds: true },
    });
  },

  /** Store the application's idle policy (MOTIR-12107). The caller holds the
   *  row's lock; the table's CHECK refuses seconds without `suspend`. */
  async setIdlePolicy(
    id: string,
    policy: { idleMode: HostedIdleMode; idleSeconds: number | null },
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.hostedApplication.update({ where: { id }, data: policy });
  },

  /** Who may open the application (MOTIR-12966), or null when it is gone. */
  async findAccessById(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationAccess | null> {
    const row = await tx.hostedApplication.findUnique({ where: { id }, select: { access: true } });
    return row?.access ?? null;
  },

  /** Store who may open the application (MOTIR-12966). The caller binds the
   *  row's workspace. */
  async setAccess(
    id: string,
    access: HostedApplicationAccess,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.hostedApplication.update({ where: { id }, data: { access } });
  },

  /**
   * The applications the health prober reads (MOTIR-12106): every one with a
   * current release. The caller drops the customer repositories by
   * `isOrganizationSeedSource`; ids only, oldest first, so one run's order is
   * stable.
   */
  async listWithCurrentRelease(
    tx: Prisma.TransactionClient,
  ): Promise<Array<{ id: string; seedSource: string }>> {
    const rows = await tx.hostedApplication.findMany({
      where: { currentReleaseId: { not: null } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, projectRepository: { select: { seedSource: true } } },
    });
    return rows.map((r) => ({ id: r.id, seedSource: r.projectRepository.seedSource }));
  },

  /** What the health prober reads of one application and its current release
   *  (MOTIR-12106), or null when it is gone. */
  async findProbeTarget(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationProbeTarget | null> {
    const row = await tx.hostedApplication.findUnique({
      where: { id },
      select: {
        id: true,
        workspaceId: true,
        projectId: true,
        projectRepositoryId: true,
        target: true,
        productionAddress: true,
        project: { select: { identifier: true } },
        projectRepository: { select: { name: true, seedSource: true } },
        currentRelease: {
          select: {
            id: true,
            state: true,
            commitSha: true,
            providerReleaseId: true,
            providerRef: true,
          },
        },
      },
    });
    if (!row) return null;
    const { project, projectRepository, ...rest } = row;
    return {
      ...rest,
      projectKey: project.identifier,
      repositoryName: projectRepository.name,
      seedSource: projectRepository.seedSource,
    };
  },

  /**
   * What the production usage meter reads of one application, its repository,
   * its organisation's tenant account and its current release (MOTIR-12108), or
   * null when it is gone. Run under the system context: the meter walks every
   * workspace's applications.
   */
  async findMeterTarget(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationMeterTarget | null> {
    const row = await tx.hostedApplication.findUnique({
      where: { id },
      select: {
        id: true,
        workspaceId: true,
        projectId: true,
        projectRepositoryId: true,
        target: true,
        state: true,
        stopsAt: true,
        idleMode: true,
        creditsExhaustedSince: true,
        databaseProjectId: true,
        workspace: {
          select: {
            organizationId: true,
            organization: { select: { hostingTenantAccount: { select: { state: true } } } },
          },
        },
        projectRepository: {
          select: { seedSource: true, hostingSize: true, hostingShape: true },
        },
        currentRelease: {
          select: {
            id: true,
            state: true,
            liveAt: true,
            providerReleaseId: true,
            providerRef: true,
          },
        },
      },
    });
    if (!row) return null;
    const { workspace, projectRepository, ...rest } = row;
    return {
      ...rest,
      organizationId: workspace.organizationId,
      tenantAccountState: workspace.organization.hostingTenantAccount?.state ?? null,
      seedSource: projectRepository.seedSource,
      hostingSize: projectRepository.hostingSize,
      hostingShape: projectRepository.hostingShape,
    };
  },

  /** The meter's application ids: every application ever released, oldest
   *  first — one with no current release may still owe a day's charge. */
  async listMeteredIds(tx: Prisma.TransactionClient): Promise<string[]> {
    const rows = await tx.hostedApplication.findMany({
      where: { releases: { some: { liveAt: { not: null } } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    return rows.map((r) => r.id);
  },

  /** Record since when the organisation's balance has been below zero on every
   *  one of its applications in `ids` — set on the transition only, so an
   *  existing date is kept — or clear it (`since: null`). Returns the ids whose
   *  value changed. The caller is bound to the applications' workspace. */
  async setCreditsExhaustedSince(
    ids: readonly string[],
    since: Date | null,
    tx: Prisma.TransactionClient,
  ): Promise<string[]> {
    const changing = await tx.hostedApplication.findMany({
      where: {
        id: { in: [...ids] },
        creditsExhaustedSince: since === null ? { not: null } : null,
      },
      select: { id: true },
    });
    if (changing.length === 0) return [];
    await tx.hostedApplication.updateMany({
      where: { id: { in: changing.map((c) => c.id) } },
      data: { creditsExhaustedSince: since },
    });
    return changing.map((c) => c.id);
  },

  /** The applications of the organisation's workspaces, with their workspace and
   *  whether each is already below zero — the set a balance reading of that
   *  organisation updates, and the state its transition is decided from. */
  async listByOrganization(
    organizationId: string,
    tx: Prisma.TransactionClient,
  ): Promise<Array<{ id: string; workspaceId: string; creditsExhaustedSince: Date | null }>> {
    return tx.hostedApplication.findMany({
      where: { workspace: { organizationId } },
      orderBy: { id: 'asc' },
      select: { id: true, workspaceId: true, creditsExhaustedSince: true },
    });
  },

  /**
   * Of the applications in `ids`, those RUNNING in production — a live current
   * release, on a repository Motir made — with the names the out-of-credits
   * notification shows (MOTIR-12166): oldest first. Run under the system context:
   * an organisation's applications span its workspaces.
   */
  async listRunningForCreditsNotice(
    ids: readonly string[],
    tx: Prisma.TransactionClient,
  ): Promise<
    Array<{
      id: string;
      workspaceId: string;
      projectKey: string;
      repositoryName: string;
      seedSource: string;
      state: HostedApplicationState;
      target: HostingTarget;
      hostingShape: HostingShape | null;
    }>
  > {
    if (ids.length === 0) return [];
    const rows = await tx.hostedApplication.findMany({
      where: {
        id: { in: [...ids] },
        currentRelease: { is: { state: 'live', liveAt: { not: null } } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        workspaceId: true,
        state: true,
        target: true,
        project: { select: { identifier: true } },
        projectRepository: { select: { name: true, seedSource: true, hostingShape: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspaceId,
      projectKey: r.project.identifier,
      repositoryName: r.projectRepository.name,
      seedSource: r.projectRepository.seedSource,
      state: r.state,
      target: r.target,
      hostingShape: r.projectRepository.hostingShape,
    }));
  },

  async lockForUpdate(id: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "hosted_application" WHERE "id" = ${id} FOR UPDATE
    `;
    return rows.length > 0;
  },

  /**
   * Lock the application's row until `tx` ends and answer the state it holds under that
   * lock; null when there is no such row. What an expiry release and a takeover both take
   * before either claims the application (MOTIR-13526).
   */
  async lockState(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostedApplicationState | null> {
    const rows = await tx.$queryRaw<Array<{ state: HostedApplicationState }>>`
      SELECT "state" FROM "hosted_application" WHERE "id" = ${id} FOR UPDATE
    `;
    return rows[0]?.state ?? null;
  },

  /**
   * Serialize the rollbacks of ONE application (MOTIR-10035): a
   * transaction-scoped advisory lock, released when `tx` ends. Held across the
   * deploy port's rollback, which the row lock must never be.
   */
  async lockRollback(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hosted-application-rollback:${id}`}, 0))`;
  },

  /**
   * Serialize the stops of ONE application (MOTIR-12135) — the sweep's and an
   * admin's Stop now: a transaction-scoped advisory lock, released when `tx`
   * ends, held across the provider calls and the final export, which the row
   * lock must never be.
   */
  async lockStop(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hosted-application-stop:${id}`}, 0))`;
  },
};
