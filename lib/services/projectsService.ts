import { Prisma, type Project } from '@/generated/prisma/client';
import { folderRepository } from '@/lib/repositories/folderRepository';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { projectKeyAliasRepository } from '@/lib/repositories/projectKeyAliasRepository';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import { workspaceMembershipRepository } from '@/lib/repositories/workspaceMembershipRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { entitlementsService } from '@/lib/services/entitlementsService';
import {
  withWorkspaceContext,
  type TransactionBudget,
  type WorkspaceContext,
} from '@/lib/workspaces/context';
import { readReachRole } from '@/lib/workspaces/membershipGate';
import { organizationMembershipRepository } from '@/lib/repositories/organizationMembershipRepository';
import { userRepository } from '@/lib/repositories/userRepository';
import { readProjectForService } from '@/lib/workspaces/tenantRead';
import { NotAMemberError } from '@/lib/workspaces/errors';
import {
  AliasNotFoundError,
  IdentifierCollisionError,
  IdentifierReservedError,
  IdentifierTakenError,
  IdentifierUnchangedError,
  InvalidIdentifierError,
  InvalidProjectImageError,
  InvalidProjectNameError,
  ProjectAccessDeniedError,
  ProjectNotFoundError,
  ProjectOverviewTooLongError,
  ProjectTaglineTooLongError,
  ProjectTagsInvalidError,
  ProjectWorkspaceMismatchError,
} from '@/lib/projects/errors';
import { PROJECT_IMAGE_MAX_BYTES, isProjectImageType } from '@/lib/projects/imageUpload';
import { FileTooLargeError, UnsupportedFileTypeError } from '@/lib/blob/errors';
import { putPublicAsset } from '@/lib/blob/uploader';
import {
  isOwnProjectImageRef,
  projectImagePrefix,
  storedAssetKey,
} from '@/lib/blob/referencedUrls';
import { deletePublicAsset } from '@/lib/blob/uploader';
import {
  PUBLIC_OVERVIEW_MAX_LENGTH,
  PUBLIC_TAGLINE_MAX_LENGTH,
  PUBLIC_TAGS_MAX_COUNT,
  PUBLIC_TAG_MAX_LENGTH,
} from '@/lib/publicProjects/limits';
import { resolveProjectByKeyWithAliasInTx } from '@/lib/projects/resolveByKey';
import { DEFAULT_BUG_FOLDER_NAME } from '@/lib/projects/bugDestination';
import { keyForAppend } from '@/lib/workItems/positioning';
import { toProjectDTO } from '@/lib/mappers/projectMappers';
import { workflowsService } from '@/lib/services/workflowsService';
import { boardsService } from '@/lib/services/boardsService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { codeGraphOffboardingService } from '@/lib/services/codeGraphOffboardingService';
import { projectRunnerGroupService } from '@/lib/services/projectRunnerGroupService';
import { workspacesService } from '@/lib/services/workspacesService';
import type { ProjectDTO, ProjectKind } from '@/lib/dto/projects';
import { generateProjectName } from '@/lib/projects/projectNameGenerator';

// Projects service — business logic for the Project entity. Owns all
// $transaction calls, the membership gate, identifier/slug derivation +
// collision-retry, and DTO mapping. Mirrors workspacesService: each retry
// opens a FRESH transaction because a P2002 poisons the current one.
//
// Subtask 1.3.2 adds:
//   * getActiveProject(userId, workspaceId) — resolves the member's
//     activeProjectId, falls back to the workspace's first non-archived
//     project, returns a DTO or null.
//   * RLS-aware writes — every project-scoped write (create/rename/archive/
//     setActiveProject/list) now runs inside withWorkspaceContext so the
//     project RLS policy added in 20260529202445_add_project_rls permits
//     the operation under the non-bypass motir_app role. The membership
//     assertion stays as the application-layer gate (defense in depth: the
//     assertion gives a typed NotAMemberError, the RLS policy is the
//     structural backstop). Under the dev/CI superuser role (BYPASSRLS) the
//     withWorkspaceContext wrapper is a behavioral no-op, so the existing
//     1.3.1 counter test stays green without modification.

// ── Identifier derivation rule ──────────────────────────────────────────
// The identifier is a 3-5 char, uppercase, workspace-unique handle that
// prefixes work-item keys (e.g. "PROD-42"). Rule:
//   1. Uppercase the name and strip everything that isn't A-Z or 0-9.
//   2. Take the first 5 of those characters as the base.
//   3. If fewer than 3 remain (short or symbol-only names), right-pad with
//      'X' up to 3 chars so the identifier is always at least 3 chars
//      ("X" → "XXX", "Hi" → "HIX", "A1" → "A1X").
//   4. Empty after stripping (e.g. "!!!") falls back to "PRJ".
// On a workspace-unique collision we append a numeric suffix to the base,
// keeping the whole thing within 5 chars by trimming the base as needed
// ("PROD" → "PROD1" … "PROD9" → "PRO10" …).
const IDENTIFIER_MIN_LENGTH = 3;
const IDENTIFIER_MAX_LENGTH = 5;
const IDENTIFIER_FALLBACK = 'PRJ';
const SLUG_MAX_LENGTH = 60;
const SLUG_SUFFIX_LENGTH = 4;
const SLUG_SUFFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const RETRY_ATTEMPTS = 5;

/**
 * Normalize the authored public hero TAGS (Story 6.16 · Subtask 6.16.3): trim
 * each, drop empties, de-duplicate case-insensitively (keeping the first
 * spelling + author order), and enforce the caps. A single tag over
 * {@link PUBLIC_TAG_MAX_LENGTH} or more than {@link PUBLIC_TAGS_MAX_COUNT} tags
 * (after cleaning) throws {@link ProjectTagsInvalidError}. Returns the cleaned,
 * ordered array stored verbatim on the project.
 */
function normalizePublicTags(raw: string[]): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue; // drop empties
    if (trimmed.length > PUBLIC_TAG_MAX_LENGTH) {
      throw new ProjectTagsInvalidError(
        'tag_too_long',
        `Each tag must be at most ${PUBLIC_TAG_MAX_LENGTH} characters.`,
      );
    }
    const dedupeKey = trimmed.toLowerCase();
    if (seen.has(dedupeKey)) continue; // dedupe (case-insensitive)
    seen.add(dedupeKey);
    tags.push(trimmed);
  }
  if (tags.length > PUBLIC_TAGS_MAX_COUNT) {
    throw new ProjectTagsInvalidError(
      'too_many',
      `At most ${PUBLIC_TAGS_MAX_COUNT} tags are allowed.`,
    );
  }
  return tags;
}

export function deriveIdentifierBase(name: string): string {
  const cleaned = name.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length === 0) return IDENTIFIER_FALLBACK;
  const base = cleaned.slice(0, IDENTIFIER_MAX_LENGTH);
  return base.padEnd(IDENTIFIER_MIN_LENGTH, 'X');
}

// Normalize a caller-supplied identifier the same way (uppercase, strip,
// clamp to 3-5 chars) so an explicit identifier still obeys the column's
// shape contract.
function normalizeIdentifier(identifier: string): string {
  const cleaned = identifier.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length === 0) return IDENTIFIER_FALLBACK;
  return cleaned.slice(0, IDENTIFIER_MAX_LENGTH).padEnd(IDENTIFIER_MIN_LENGTH, 'X');
}

// STRICT key-shape guard for an EXPLICIT key change (Story 6.8 `changeKey`),
// distinct from `normalizeIdentifier` above: the create path COERCES a derived
// or caller-supplied identifier into shape (pad/clamp), but an admin renaming
// the key must be REJECTED on a malformed value rather than silently mutated —
// renaming every issue to a key the admin never typed is a surprising,
// hard-to-undo change (Jira likewise rejects a malformed key — rung 1). The
// shape is the shipped column contract: 3–5 chars, uppercase A–Z / 0–9.
const IDENTIFIER_SHAPE = /^[A-Z0-9]{3,5}$/;
function isValidIdentifierShape(identifier: string): boolean {
  return IDENTIFIER_SHAPE.test(identifier);
}

// Module-private sentinel: the create-path identifier the loop is about to use
// is RESERVED by a project_key_alias (Story 6.8 — a new project must not take a
// retired key). Thrown inside the create transaction so the existing
// catch-and-re-suffix path advances to the next candidate, exactly as it does
// for a P2002 unique violation. Never escapes the service.
class ReservedIdentifierSentinel extends Error {}

// Append a numeric suffix while staying within IDENTIFIER_MAX_LENGTH by
// trimming the base end as the suffix grows.
function identifierWithSuffix(base: string, suffix: number): string {
  const suffixStr = String(suffix);
  const keep = Math.max(1, IDENTIFIER_MAX_LENGTH - suffixStr.length);
  return `${base.slice(0, keep)}${suffixStr}`;
}

export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX_LENGTH);
  return slug || 'project';
}

function randomSlugSuffix(): string {
  let out = '';
  for (let i = 0; i < SLUG_SUFFIX_LENGTH; i++) {
    out += SLUG_SUFFIX_ALPHABET[Math.floor(Math.random() * SLUG_SUFFIX_ALPHABET.length)];
  }
  return out;
}

function isUniqueViolation(err: unknown): err is Prisma.PrismaClientKnownRequestError {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * What asking for the conversion to a regular project found:
 *   converted        the project was a build-directly project and is now regular
 *   already_regular  it was regular already, so nothing was written
 */
export interface ConvertProjectToRegularResult {
  status: 'converted' | 'already_regular';
}

export interface CreateProjectInput {
  workspaceId: string;
  actorUserId: string;
  name: string;
  identifier?: string;
  /** The project's kind (Story MOTIR-13098); absent ⇒ `regular`, so every shipped caller is unchanged. */
  kind?: ProjectKind;
}

// 8.8.28 — best-effort mirror of a KNOWN project id onto the user's global
// last-active pointer (`User.lastActiveProjectId`). The pointer is a
// cross-device landing convenience read by 8.8.27's resolver; it is a
// post-commit side-effect of an active-project change, so a failure here must
// NEVER propagate into the switch that triggered it (notes.html: a post-commit
// side-effect is fire-and-forget — swallow + log, don't fail the main op).
async function recordLastActiveProjectBestEffort(userId: string, projectId: string): Promise<void> {
  try {
    await workspacesService.recordLastActiveProject(userId, projectId);
  } catch (err) {
    console.warn('[projectsService] failed to record global last-active pointer; ignoring', {
      userId,
      projectId,
      error: err instanceof Error ? err.message : err,
    });
  }
}

/**
 * INSERT one project + its three seeds, inside a caller-supplied transaction.
 *
 * Extracted from `createProject` (MOTIR-4870) so `ensureDefaultProject` can
 * create a project WITHOUT nesting a second `withWorkspaceContext` inside the
 * one holding its workspace-row lock — nesting would deadlock on the same
 * connection, the same reason `workspacesService.resolveActiveWorkspace` runs
 * its self-heal outside its own transaction.
 *
 * ⚠️ ONE writer of the project row. The alternative — `ensureDefaultProject`
 * re-implementing the cap check, the reserved-key guard and the two seeds —
 * would be a second source of truth for what a project IS, and the next thing
 * a project needs at birth would be added to exactly one of them.
 *
 * The caller owns the transaction, the RLS binding, and the retry loop: this
 * throws `ReservedIdentifierSentinel` or a P2002 on a taken candidate and does
 * not re-suffix, because a poisoned transaction can only be retried from
 * outside itself.
 */
async function insertProjectWithSeedsInTx(
  input: {
    workspaceId: string;
    name: string;
    slug: string;
    identifier: string;
    /** The member creating the project — the seeded Bugs folder's creator. */
    actorUserId: string;
    /** The kind the row is created with (Story MOTIR-13098). */
    kind: ProjectKind;
  },
  tx: Prisma.TransactionClient,
): Promise<Project> {
  // §4 project cap (8.1.11): block before any work when the org is at
  // its free-tier project ceiling. Org resolved UP from the workspace;
  // the assert locks the org row FOR UPDATE (inert off-cloud / scaled).
  const capOrgId = await workspaceRepository.findOrganizationId(input.workspaceId, tx);
  if (capOrgId) await entitlementsService.assertWithinProjectCap(capOrgId, tx);
  // Reserved-key guard (Story 6.8): a new project must not take a key
  // reserved by another project's retired-key alias. The alias table is
  // a SEPARATE table from `project`, so a reserved key does NOT trip the
  // project's unique index — it needs an explicit check. Throwing the
  // sentinel rolls back this attempt and re-suffixes in the catch,
  // exactly like a P2002 (nothing has been written yet).
  const reserved = await projectKeyAliasRepository.findByWorkspaceAndIdentifier(
    input.workspaceId,
    input.identifier,
    tx,
  );
  if (reserved) throw new ReservedIdentifierSentinel();
  const created = await projectRepository.create(
    {
      workspaceId: input.workspaceId,
      name: input.name,
      slug: input.slug,
      identifier: input.identifier,
      kind: input.kind,
    },
    tx,
  );
  // Seed the default status workflow in the SAME transaction (Subtask
  // 2.2.2): a project either has its workflow or doesn't exist. A
  // P2002 on identifier/slug rolls back the project AND its seed; the
  // next retry re-seeds in a fresh transaction.
  await workflowsService.seedDefaultWorkflow(created.id, input.workspaceId, tx);
  // Then seed the default Kanban board (Subtask 3.1.2) in the SAME
  // transaction — it reads the statuses just written above to project
  // one column per status, so it MUST run after the workflow seed and
  // within the same tx (the statuses aren't visible outside it yet).
  await boardsService.seedDefaultBoard(created.id, input.workspaceId, tx);
  // And the BUGS FOLDER (Story MOTIR-4927 · MOTIR-4935), in the SAME
  // transaction: a project either has its bug destination or doesn't exist, so
  // a retried identifier collision leaves no orphan folder behind. A FOLDER, not
  // a work item — MOTIR-5296 decided the holder carries no status, no edges and
  // no rollup, so no board, report, ready list or onboarding read ever sees it.
  // The name is a LABEL; the pointer below is what makes it the destination.
  const bugsFolder = await folderRepository.create(
    {
      workspaceId: input.workspaceId,
      projectId: created.id,
      parentFolderId: null,
      name: DEFAULT_BUG_FOLDER_NAME,
      // A brand-new project has no root folders yet, so this is the first key.
      position: keyForAppend(null),
      createdById: input.actorUserId,
    },
    tx,
  );
  return projectRepository.setBugDestinationFolder(created.id, bugsFolder.id, tx);
}

/**
 * The resolver's third answer (MOTIR-4870): the actor IS a member of this
 * workspace and the workspace has no non-archived project.
 *
 * `getActiveProject` used to return `null` for this AND for "not a member",
 * and the two need opposite treatment — the first is the state the invariant
 * forbids and heals, the second is a real null nothing should paper over. A
 * sentinel keeps them apart inside the transaction, where the membership row
 * has already been read and the distinction is free.
 */
const NO_PROJECT_IN_WORKSPACE = Symbol('no-project-in-workspace');

/**
 * The budget the active-project resolver runs under (MOTIR-6254) — raised from
 * Prisma's 5000 ms default because of what the transaction WAITS for, never
 * because of what it does. The same argument, and the same number, as the 2FA
 * gate's `TWO_FACTOR_GATE_TX` (MOTIR-5866).
 *
 * It does almost nothing: two indexed reads (the membership with its
 * workspace, the pinned project) and, only when the pointer has to heal, the
 * project list and ONE single-row UPDATE. Production still expired it once
 * (2026-09-24, `GET /api/workbench/stream`): *5000 ms, however 6455 ms passed*,
 * refused at COMMIT — so every statement had returned, the last one late,
 * behind a lock or a stall no transaction this small can cause or avoid.
 *
 * ⚠️ THE DEFAULT NEVER SHORTENED THAT WAIT. Prisma does not cancel the statement
 * in flight when the timer fires; it refuses the commit after the statement
 * returns. So the request waited the full 6.4 s and THEN answered 500, and a
 * heal that had already written the pointer rolled it back. The resolver sits
 * under the (authed) layout and ~130 pages, actions and routes, so the wrong
 * answer after a stall is a 500 on whichever request was unlucky.
 *
 * ⚠️ AND THE ONE LOCK IT TAKES IS TAKEN LAST. The heal's UPDATE of the member's
 * own membership row is the transaction's final statement, followed only by
 * the commit, so a longer ceiling cannot lengthen how long that lock is held:
 * everything the extra time covers happens BEFORE the lock is taken, or while
 * waiting for somebody else's. `maxWaitMs` stays Prisma's default — this is
 * about a transaction that STARTED and then waited, not about waiting for a
 * connection to start one.
 */
const ACTIVE_PROJECT_RESOLVE_TX: TransactionBudget = { timeoutMs: 30_000, maxWaitMs: 2_000 };

/**
 * The resolution half of `getActiveProject`, in ONE transaction — split out
 * (MOTIR-4870) so the self-heal can run BETWEEN two calls of it rather than
 * inside one, which the nested-transaction deadlock forbids.
 *
 * Returns the DTO, `null` when the actor is not a member of this workspace, or
 * {@link NO_PROJECT_IN_WORKSPACE} when they are a member and the workspace
 * holds no non-archived project.
 *
 * ⚠️ MODULE-PRIVATE, and not merely by preference: the sentinel is a `unique
 * symbol`, so a method on the exported service literal puts an unnameable type
 * in that literal's inferred shape and `tsc -b` refuses to emit a declaration
 * for every consumer of it (TS2527, then TS6305 across the job tests). Keeping
 * it here keeps the sentinel off the public surface, which is where it belongs
 * anyway — `getActiveProject` is the door, and the only caller that treats it.
 */
async function resolveActiveProjectInContext(
  userId: string,
  workspaceId: string,
): Promise<ProjectDTO | null | typeof NO_PROJECT_IN_WORKSPACE> {
  return withWorkspaceContext(
    { userId, workspaceId },
    async (tx) => {
      const membership = await workspaceMembershipRepository.findByUserAndWorkspaceWithWorkspace(
        userId,
        workspaceId,
        tx,
      );
      if (!membership) {
        // THE ORG OWNER — AND, SINCE MOTIR-6168, AN ORG ADMIN — REACHES A WORKSPACE
        // THEY NEVER JOINED (MOTIR-6308), and
        // the active-project POINTER lives on a membership row they do not have.
        // Returning null here sent every project-scoped page to `/sign-in`, which
        // bounced a signed-in reader back to `/workbench` — a redirect loop, found
        // by the story's acceptance walk (MOTIR-6316). So the Owner resolves to
        // the workspace's first non-archived project, read-only: nothing is
        // PERSISTED here, because there is no row to hold the pointer and reaching
        // a workspace must not put the Owner on its roster. Anyone else without a
        // membership is still refused (null), exactly as before.
        //
        // The Owner's CHOICE of project there is remembered on the one pointer
        // they do own, `User.lastActiveProjectId` — `setActiveProject` writes it
        // for them instead of the membership row — so it is honoured first when
        // it names a project of THIS workspace.
        if (
          !(await organizationMembershipRepository.isOrgManagerOfWorkspaceOrg(
            userId,
            workspaceId,
            tx,
          ))
        ) {
          return null;
        }
        const user = await userRepository.findById(userId, tx);
        if (user?.lastActiveProjectId) {
          const chosen = await projectRepository.findById(user.lastActiveProjectId, tx);
          if (chosen && chosen.workspaceId === workspaceId) return toProjectDTO(chosen);
        }
        const [first] = await projectRepository.findByWorkspace(workspaceId, tx);
        return first ? toProjectDTO(first) : null;
      }

      if (membership.activeProjectId) {
        const pinned = await projectRepository.findById(membership.activeProjectId, tx);
        // Accept the pinned project whether archived or not (#29.2): an
        // archived active project is surfaced (with archivedAt set) so the
        // shell shows the "Archived" pill. Only a genuinely unresolvable
        // pointer — hard-deleted (the FK's onDelete: SetNull would have
        // nulled it, but belt + suspenders) or cross-workspace — falls
        // through to recovery below.
        // …and only while the member can still ENTER it (MOTIR-6319): a pointer
        // written by a forged call, or left behind when access was revoked, is
        // treated as unset rather than handed back.
        if (
          pinned &&
          pinned.workspaceId === workspaceId &&
          (await projectAccessService.filterBrowsable([pinned], { userId, workspaceId }, tx))
            .length > 0
        ) {
          return toProjectDTO(pinned);
        }
      }

      // No resolvable pinned project. Recover to the first non-archived
      // project if one exists (#29.3), persisting it so the pointer heals.
      const projects = await projectRepository.findByWorkspace(workspaceId, tx);
      // A MEMBER with no project — the healable state, told apart from the
      // `null` above (MOTIR-4870). `getActiveProject` is what acts on it.
      if (projects.length === 0) return NO_PROJECT_IN_WORKSPACE;
      // Recover only to a project the member can ENTER (MOTIR-6319), taking the
      // first in the switcher's own order (`filterBrowsable` keeps its input's
      // order, and `findByWorkspace` is the order `listProjects` returns) — so the
      // fallback cannot disagree with the switcher about which projects exist for
      // this person. A workspace that has projects, none of them enterable, is
      // NOT the healable state: healing would create a project for someone who
      // may not have one. It resolves to NO project (Story MOTIR-6169 ·
      // MOTIR-6548), and every project-scoped page sends that reader to the
      // no-project landing (`NO_PROJECT_PATH`) rather than to `/sign-in`, which
      // would bounce a signed-in reader straight back.
      const [first] = await projectAccessService.filterBrowsable(
        projects,
        { userId, workspaceId },
        tx,
      );
      if (!first) return null;

      if (membership.activeProjectId) {
        // The pointer was SET but didn't resolve — a real inconsistency
        // (deleted / cross-workspace). Worth a warning so we can watch it.
        console.warn(
          '[projectsService.getActiveProject] active-project pointer unresolvable; auto-recovering',
          {
            userId,
            workspaceId,
            staleProjectId: membership.activeProjectId,
            recoveredProjectId: first.id,
          },
        );
      }
      await workspaceMembershipRepository.setActiveProject(userId, workspaceId, first.id, tx);
      return toProjectDTO(first);
    },
    ACTIVE_PROJECT_RESOLVE_TX,
  );
}

export const projectsService = {
  /**
   * Create a project in a workspace. Asserts the actor is a member, derives
   * a workspace-unique 3-5-char uppercase identifier + a slug from the name
   * (or normalizes a caller-supplied identifier), and inserts in one
   * transaction. On a unique-violation we re-suffix BOTH fields and retry
   * in a FRESH transaction — a P2002 poisons the current one, so we can't
   * catch-and-continue inside a single `tx`. After RETRY_ATTEMPTS we throw
   * IdentifierCollisionError. Returns a DTO, never a raw Prisma row.
   *
   * Why re-suffix BOTH fields on every retry rather than just the colliding
   * one: Prisma 7's `P2002.meta.target` is `undefined` against Postgres 16
   * on the project table (PRODECT_FINDINGS #15), so we can't reliably tell
   * which unique index fired. Unconditionally advancing both is the
   * durable correctness fix — identifier monotonicity is preserved by the
   * `attempt + 1` numeric suffix; slug gets a fresh random suffix per
   * retry. Trade-off: a slug-only collision wastes one identifier suffix
   * value (PROD → PROD1) even though PROD was actually fine. Acceptable —
   * identifier suffixes are cheap and human-readable.
   */
  async createProject(input: CreateProjectInput): Promise<ProjectDTO> {
    await projectsService.assertMembership(input.actorUserId, input.workspaceId);

    const trimmedName = input.name.trim();
    const identifierBase = input.identifier
      ? normalizeIdentifier(input.identifier)
      : deriveIdentifierBase(trimmedName);
    const slugBase = slugify(trimmedName);

    let identifier = identifierBase;
    let slug = slugBase;
    let lastIdentifier = identifier;

    for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt++) {
      lastIdentifier = identifier;
      try {
        // The INSERT must happen INSIDE withWorkspaceContext so the project
        // RLS policy's WITH CHECK passes (it requires the new row's
        // workspaceId to equal the active-workspace GUC). Each retry opens
        // a FRESH withWorkspaceContext transaction — a P2002 poisons the
        // current one, so we can't catch-and-continue inside a single tx.
        const project = await withWorkspaceContext(
          { userId: input.actorUserId, workspaceId: input.workspaceId },
          (tx) =>
            insertProjectWithSeedsInTx(
              {
                workspaceId: input.workspaceId,
                name: trimmedName,
                slug,
                identifier,
                actorUserId: input.actorUserId,
                kind: input.kind ?? 'regular',
              },
              tx,
            ),
        );
        return toProjectDTO(project);
      } catch (err) {
        // A P2002 (live identifier/slug collision) OR a reserved-alias hit both
        // mean "this candidate is taken" — re-suffix BOTH fields and retry in a
        // fresh transaction (see method docstring).
        if (isUniqueViolation(err) || err instanceof ReservedIdentifierSentinel) {
          identifier = identifierWithSuffix(identifierBase, attempt + 1);
          slug = `${slugBase}-${randomSlugSuffix()}`;
          continue;
        }
        throw err;
      }
    }
    throw new IdentifierCollisionError(lastIdentifier);
  },

  /**
   * IDEMPOTENT SELF-HEAL: guarantee this workspace has at least one project,
   * returning its first non-archived one (MOTIR-4870).
   *
   * The project-tier analogue of `workspacesService.ensureDefaultWorkspace`,
   * and deliberately the same SHAPE, because the invariant is the same shape:
   * *you are always in a project* is a property of the WORKSPACE, not an event
   * at registration. Three paths produce a project-less workspace and a
   * registration hook would close only the first:
   *
   *   1. a brand-new account (`provisionForNewUser` → `createWorkspace`);
   *   2. a workspace created later from the org menu — `createWorkspace`
   *      inserts the workspace and its owner memberships and nothing else;
   *   3. archiving the last project, which `archiveProject` leaves resolving
   *      to nothing.
   *
   * Enforced in the same two places the workspace analogue is: best-effort
   * right after `createWorkspace` (so the row exists before anyone looks) and
   * lazily from `getActiveProject` (so it is TRUE rather than usually-true).
   *
   * ⚠️ CONCURRENCY — the lock is on the WORKSPACE row, and the count is
   * re-read INSIDE it. Two parallel first-requests (two tabs right after
   * signup) must not each mint a project: the second blocks on the lock, then
   * re-reads a non-empty list and returns the first caller's project.
   * `lockByIdForUpdate` returns FALSE when the row matched nothing — a
   * `SELECT … FOR UPDATE` over zero rows locks nothing and reports success —
   * so a false is a refusal, never a lock.
   *
   * ⚠️ AND IT RUNS UNDER `withWorkspaceContext`, NOT A BARE `db.$transaction`.
   * `project`'s RLS policy gates on `app.workspace_id`, so an unbound read
   * returns zero rows for a workspace that HAS projects — RLS removes rows, it
   * does not raise. The idempotency guard would then fail OPEN and this method
   * would mint a duplicate on every call, which is exactly what MOTIR-2874 did
   * one tier up with `ensureDefaultWorkspace`'s membership count. The FOR
   * UPDATE lock serialises the race and cannot see what RLS hid, so the
   * binding is doing the work here, not the lock.
   *
   * Each slug/identifier-collision retry opens a FRESH transaction, because a
   * P2002 poisons the current one; the lock is re-taken and the count re-read
   * on every attempt, so the idempotency survives the retries too.
   *
   * ⚠️ A COLLISION CLIMBS A THREE-RUNG LADDER (Story MOTIR-8239 · MOTIR-8528).
   * A taken candidate — a unique violation or a reserved retired key, which
   * the loop cannot tell apart and does not need to — advances it:
   *
   *   1. a FRESH draw, for every attempt but the last, with that draw's name,
   *      identifier and slug derived together — so the name, the key and the
   *      address keep describing the same words. A suffixed key would make the
   *      key disagree with the name the person reads.
   *   2. once the draws are spent, the LAST drawn name with the shipped
   *      numeric identifier suffix and random slug suffix. The seeding still
   *      COMPLETES — an exhausted draw is a degraded success, never an error —
   *      and it is recorded as ONE structured `console.warn` naming the
   *      workspace and the name, so it is a fact somebody can find.
   *   3. `IdentifierCollisionError`, only when that suffixed candidate is held
   *      as well — no candidate the loop knows is free.
   *
   * `createProject` keeps its own suffix-only loop: a name a person typed is
   * never redrawn.
   */
  async ensureDefaultProject(input: {
    workspaceId: string;
    actorUserId: string;
  }): Promise<ProjectDTO | null> {
    await projectsService.assertMembership(input.actorUserId, input.workspaceId);

    // The default project carries a GENERATED, deliberately random-looking
    // name — "quiet-harbor-4821" (Story MOTIR-8239) — so the person can see it
    // is a placeholder and renames it in project settings. Not the workspace's
    // name (a project named after the workspace that holds it reads as a
    // duplicate, and a second project then needs a name the first one took),
    // and not the user's (a second workspace's default would carry the first
    // one's owner). It is drawn ONCE per seeding, before the retry loop, and
    // the identifier and slug are derived from the drawn name, so all three
    // handles agree.
    //
    // ⚠️ The workspace read is KEPT although its name is no longer used: it is
    // the existence-and-membership probe that turns a vanished workspace into
    // a NotAMemberError before any write.
    //
    // ⚠️ Read BOUND. `workspace` is a tenant-root table with no public arm, so
    // an unbound `findById` compares the policy against NULL and answers null
    // for a workspace that exists — the same fail-closed-and-dishonest shape
    // `readMembership`'s header documents, and it would surface here as a
    // spurious NotAMemberError under the non-bypass role only.
    const workspace = await withWorkspaceContext(
      { userId: input.actorUserId, workspaceId: input.workspaceId },
      (tx) => workspaceRepository.findByIdInTx(input.workspaceId, tx),
    );
    if (!workspace) throw new NotAMemberError(input.actorUserId, input.workspaceId);
    // The name this attempt inserts. Re-drawn on a collision (rung 1), so it is
    // a per-attempt local rather than the first draw's.
    let name = generateProjectName();
    let identifier = deriveIdentifierBase(name);
    let slug = slugify(name);
    let suffixed = false;
    let lastIdentifier = identifier;

    for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt++) {
      lastIdentifier = identifier;
      // Set only when THIS call's insert ran — an idempotent return of an
      // existing project is not an exhausted draw.
      let inserted = false;
      try {
        const project = await withWorkspaceContext(
          { userId: input.actorUserId, workspaceId: input.workspaceId },
          async (tx) => {
            const locked = await workspaceRepository.lockByIdForUpdate(input.workspaceId, tx);
            if (!locked) throw new NotAMemberError(input.actorUserId, input.workspaceId);

            // Re-read INSIDE the lock — this is the idempotency check, and the
            // whole point of taking the lock first.
            const existing = await projectRepository.findByWorkspace(input.workspaceId, tx);
            // A workspace that HAS projects answers with the first one the CALLER
            // can enter, or with nothing (Story MOTIR-6169 · MOTIR-6548): a Limited
            // member added to no project must not be handed someone else's project,
            // and must not be given a new one either. Only an EMPTY workspace is
            // healed by a create, exactly as before.
            if (existing.length > 0) {
              const [enterable] = await projectAccessService.filterBrowsable(
                existing,
                { userId: input.actorUserId, workspaceId: input.workspaceId },
                tx,
              );
              return enterable ?? null;
            }

            const created = await insertProjectWithSeedsInTx(
              {
                workspaceId: input.workspaceId,
                name,
                slug,
                identifier,
                actorUserId: input.actorUserId,
                kind: 'regular',
              },
              tx,
            );
            inserted = true;
            return created;
          },
        );
        if (inserted && suffixed) {
          // Rung 2 landed: record the degraded completion. A warning, not an
          // error — the person still gets a project and lands where they meant
          // to — and console is this codebase's diagnostic channel.
          console.warn('[projectsService.ensureDefaultProject] generated-name draws exhausted', {
            workspaceId: input.workspaceId,
            name,
            identifier,
            slug,
          });
        }
        return project ? toProjectDTO(project) : null;
      } catch (err) {
        if (isUniqueViolation(err) || err instanceof ReservedIdentifierSentinel) {
          if (attempt + 1 < RETRY_ATTEMPTS - 1) {
            // Rung 1 — a fresh draw, all three handles derived from it.
            name = generateProjectName();
            identifier = deriveIdentifierBase(name);
            slug = slugify(name);
          } else {
            // Rung 2 — the draws are spent: the last drawn name with the
            // shipped suffixes. Should this candidate be held too, the loop
            // ends and rung 3 throws below.
            identifier = identifierWithSuffix(deriveIdentifierBase(name), 1);
            slug = `${slugify(name)}-${randomSlugSuffix()}`;
            suffixed = true;
          }
          continue;
        }
        throw err;
      }
    }
    // Rung 3 — every candidate the ladder knows is held.
    throw new IdentifierCollisionError(lastIdentifier);
  },

  /**
   * Rename a project. Asserts membership, updates the name in a
   * transaction. Slug + identifier are stable (not regenerated) — they are
   * durable handles that work-item keys and URLs depend on.
   */
  async renameProject(input: {
    projectId: string;
    workspaceId: string;
    actorUserId: string;
    name: string;
  }): Promise<ProjectDTO> {
    await projectsService.assertMembership(input.actorUserId, input.workspaceId);
    const trimmed = input.name.trim();
    // The cross-workspace guard (assertProjectInWorkspace) and the UPDATE
    // both run inside withWorkspaceContext so (a) the project RLS policy
    // exposes the row to the read under motir_app, and (b) the UPDATE's
    // WITH CHECK predicate is satisfied by the same workspace GUC.
    const project = await withWorkspaceContext(
      { userId: input.actorUserId, workspaceId: input.workspaceId },
      async (tx) => {
        await projectsService.assertProjectInWorkspaceInTx(input.projectId, input.workspaceId, tx);
        return projectRepository.update(input.projectId, { name: trimmed }, tx);
      },
    );
    return toProjectDTO(project);
  },

  /**
   * Soft-delete (archive) a project. Asserts membership, stamps archivedAt
   * in a transaction. Never hard-deletes — work-item history (Story 1.4)
   * survives the archive.
   *
   * Also clears the ACTOR's own `activeProjectId` pointer when it referenced
   * the just-archived project (PRODECT_FINDINGS #29 + the gap #16 logged in
   * the 1.3.2 tests). This is what makes the archived-active states coherent
   * across members:
   *   - The actor who archived "moves on" — their pointer drops to null and
   *     `getActiveProject` recovers to the next non-archived project (or the
   *     empty state when none remain). This preserves the silent-fallback
   *     behaviour the 1.3.4 projects-flow already relies on.
   *   - OTHER members who had the same project pinned keep their pointer, so
   *     `getActiveProject` surfaces it for them with the "Archived" pill
   *     (#29.2) until they switch — rather than silently swapping it out.
   * Done in the SAME transaction as the archive so the row can't be left
   * pointing at a project that was archived a moment earlier.
   *
   * PROJECT-ADMIN gated (Story 6.5.3): archive is a destructive lifecycle
   * action that only a project admin (or workspace owner/admin — the always-pass
   * tier) may take — the verified Jira rule the Details "Danger zone" UI renders
   * (a non-admin member sees Details WITHOUT the zone). The gate is enforced
   * server-side too, INSIDE the transaction, so the UI hide isn't the only
   * guard: a non-admin who reaches the Server Action directly is rejected
   * (NotProjectAdminError → 403; a non-browser reads as ProjectNotFoundError →
   * 404, so a private project stays hidden). Before 6.4 introduced project roles
   * this write was only membership-gated; the gate tightens it to match the AC.
   */
  async archiveProject(input: {
    projectId: string;
    workspaceId: string;
    actorUserId: string;
  }): Promise<void> {
    await projectsService.assertMembership(input.actorUserId, input.workspaceId);
    await withWorkspaceContext(
      { userId: input.actorUserId, workspaceId: input.workspaceId },
      async (tx) => {
        await projectsService.assertProjectInWorkspaceInTx(input.projectId, input.workspaceId, tx);
        await projectAccessService.assertCanManage(
          input.projectId,
          { userId: input.actorUserId, workspaceId: input.workspaceId },
          tx,
        );
        await projectRepository.archive(input.projectId, tx);

        const membership = await workspaceMembershipRepository.findByUserAndWorkspaceWithWorkspace(
          input.actorUserId,
          input.workspaceId,
          tx,
        );
        if (membership?.activeProjectId === input.projectId) {
          await workspaceMembershipRepository.setActiveProject(
            input.actorUserId,
            input.workspaceId,
            null,
            tx,
          );
        }
      },
    );

    // POST-COMMIT, BEST-EFFORT — delete the project's own GitHub Actions runner
    // group (MOTIR-1972 · `docs/decisions/ci-runner-fleet.md` §7.3). Archive is
    // this product's terminal project lifecycle action (there is no hard delete
    // and no un-archive path), so it is the project-deletion edge the card names.
    //
    // An abandoned group is not billable, but it IS a live access list naming
    // repositories in Motir's org with nothing pointing at it — the kind of stale
    // grant that is only ever discovered by an incident. Deleting it also means an
    // archived project can no longer have a runner provisioned for it, which is
    // the right answer: MOTIR-1921 refuses when the group id is gone rather than
    // falling back to the org-wide `Default` group.
    //
    // Outside the transaction and quiet by contract: the project IS archived, and
    // failing that write because GitHub was unreachable would be a worse outcome
    // than a group that has to be tidied later. (The sync is self-healing, so if
    // an un-archive path is ever added, the project's next establish re-creates
    // the group.)
    await projectRunnerGroupService.deleteQuietly({
      projectId: input.projectId,
      workspaceId: input.workspaceId,
    });

    // POST-COMMIT, BEST-EFFORT — enqueue the project's derived CODE GRAPH for
    // removal after the retention window (MOTIR-2166 ·
    // `docs/decisions/code-graph-index-fleet.md` §14.3). Archive is the trigger
    // for the same reason it is the runner-group trigger above: it is this
    // product's terminal project lifecycle action, and there is no hard delete to
    // hang one on.
    //
    // WHOLE PROJECT, no `repoRefs` — the graph set is enumerated on motir-ai's
    // side from its own coordination rows, not from this workspace's connected
    // repos. That difference is load-bearing: §14.1's finding is that the
    // inventory here can be gone while the artifacts remain, so enumerating
    // locally would silently skip exactly the orphans the decision is about.
    //
    // WINDOWED, not immediate: the project row survives an archive, so the scope
    // stays readable and the removal is reversible for 30 days. Quiet by
    // contract — the project IS archived, and failing that because a queue write
    // did not land would report a false failure for work the database kept.
    await codeGraphOffboardingService.enqueueQuietly({
      coreWorkspaceId: input.workspaceId,
      coreProjectIds: [input.projectId],
      reason: 'project_archived',
    });
  },

  /**
   * Turn a build-directly project into a REGULAR one — the project's kind and
   * nothing else. No name, member, repository, build record or expiry is
   * touched, and nothing is planned, enqueued, written to code or deployed: the
   * built app is exactly what it was.
   *
   * ONE-WAY and IDEMPOTENT. `regular` is the only kind this writes, and the
   * decision is taken on the row re-read AFTER its lock: a concurrent second
   * confirm waits for the first, then reads `regular` and answers
   * `already_regular`, so a double submit or a retry after a lost answer is one
   * conversion and never an error.
   *
   * PROJECT-ADMIN gated inside the transaction, the same rule as archive.
   */
  async convertProjectToRegularProject(input: {
    projectId: string;
    workspaceId: string;
    actorUserId: string;
  }): Promise<ConvertProjectToRegularResult> {
    await projectsService.assertMembership(input.actorUserId, input.workspaceId);
    return withWorkspaceContext(
      { userId: input.actorUserId, workspaceId: input.workspaceId },
      async (tx) => {
        await projectsService.assertProjectInWorkspaceInTx(input.projectId, input.workspaceId, tx);
        await projectAccessService.assertCanManage(
          input.projectId,
          { userId: input.actorUserId, workspaceId: input.workspaceId },
          tx,
        );
        await projectRepository.lockById(input.projectId, tx);
        const project = await projectRepository.findById(input.projectId, tx);
        if (!project) throw new ProjectNotFoundError(input.projectId);
        if (project.kind === 'regular') return { status: 'already_regular' };
        await projectRepository.updateKind(input.projectId, 'regular', tx);
        return { status: 'converted' };
      },
    );
  },

  /**
   * List the non-archived projects in a workspace the actor may BROWSE, as DTOs.
   * Asserts the actor is a member first — the application-layer tenant gate (RLS
   * is the structural backstop, landing in 1.3.2). Then applies the Story 6.4
   * project-access gate (Subtask 6.4.6): a `private` project the actor isn't a
   * member of is filtered OUT, so the switcher / nav / command palette only ever
   * lists projects the actor can actually open (no shown-then-denied). Workspace
   * owner/admin keep every project; the filter resolves roles in one batch (no
   * N+1) inside the same workspace transaction.
   *
   * `tokenProjectId` is the acting API token's project binding (MOTIR-2607): a
   * bound token lists exactly its one project, the same set every per-key read
   * lets it open (MOTIR-5763). Session callers and device tokens omit it.
   */
  async listProjects(
    workspaceId: string,
    actorUserId: string,
    tokenProjectId?: string,
  ): Promise<ProjectDTO[]> {
    await projectsService.assertMembership(actorUserId, workspaceId);
    const actor = {
      userId: actorUserId,
      workspaceId,
      ...(tokenProjectId !== undefined ? { tokenProjectId } : {}),
    };
    const browsable = await withWorkspaceContext(actor, async (tx) => {
      const projects = await projectRepository.findByWorkspace(workspaceId, tx);
      return projectAccessService.filterBrowsable(projects, actor, tx);
    });
    return browsable.map((project) => toProjectDTO(project));
  },

  /**
   * A reader who can ENTER a public project opened its Visitor link (Story
   * MOTIR-6170 · MOTIR-6648): make that project their active one, so the member
   * route they are sent to shows it. Re-derives the reader's standing through
   * `resolveVisitor` rather than trusting whoever sent them here, and returns the
   * project's workspace for the caller's active-workspace cookie — or `null` when
   * the verdict is not `enter` (the Visitor layout then decides again).
   *
   * The active-project write is the shipped switch ({@link setActiveProject}).
   * A reader who enters without a membership row to hold the pointer (the case
   * that switch refuses) still gets the workspace: the redirect is a convenience,
   * and refusing it would strand a reader who is entitled to the project.
   */
  async enterFromVisitorLink(
    identifier: string,
    userId: string,
  ): Promise<{ workspaceId: string } | null> {
    const verdict = await projectAccessService.resolveVisitor(identifier, { user: { id: userId } });
    if (verdict.kind !== 'enter') return null;
    const { project } = verdict;
    try {
      await projectsService.setActiveProject({
        userId,
        workspaceId: project.workspaceId,
        projectId: project.id,
      });
    } catch (err) {
      if (!(err instanceof NotAMemberError) && !(err instanceof ProjectNotFoundError)) throw err;
    }
    return { workspaceId: project.workspaceId };
  },

  /**
   * Set the user's active project within a workspace (or clear it with
   * null). Asserts membership and that the project belongs to the
   * workspace, then updates the membership row in a transaction.
   *
   * 8.8.28 — the primary active-project switch point: after the per-membership
   * pointer commits, also mirror the choice onto the user's GLOBAL last-active
   * pointer so a fresh session/device lands back here (8.8.27's resolver). The
   * mirror is best-effort and runs only for a real selection (skipped on a
   * `null` clear — there is no project to land on).
   */
  async setActiveProject(input: {
    userId: string;
    workspaceId: string;
    projectId: string | null;
  }): Promise<void> {
    await projectsService.assertMembership(input.userId, input.workspaceId);
    await withWorkspaceContext(
      { userId: input.userId, workspaceId: input.workspaceId },
      async (tx) => {
        if (input.projectId !== null) {
          const project = await projectsService.assertProjectInWorkspaceInTx(
            input.projectId,
            input.workspaceId,
            tx,
          );
          // The PROJECT tier is the gate, not the workspace (MOTIR-6319): a
          // workspace member may pin only a project they can ENTER — the same
          // `filterBrowsable` the switcher lists by. Anything else answers
          // exactly as a missing project does, so a forged call learns nothing.
          const enterable = await projectAccessService.filterBrowsable(
            [project],
            { userId: input.userId, workspaceId: input.workspaceId },
            tx,
          );
          if (enterable.length === 0) throw new ProjectNotFoundError(input.projectId);
        }
        // The org Owner may act in a workspace they never joined (MOTIR-6308),
        // and there is then no membership row to hold the pointer. Their choice
        // is carried by `User.lastActiveProjectId` alone — written below — which
        // `resolveActiveProjectInContext` reads for them. Writing a membership
        // row instead would put the Owner on the workspace's roster.
        const membership = await workspaceMembershipRepository.findByUserAndWorkspaceInTx(
          input.userId,
          input.workspaceId,
          tx,
        );
        if (!membership) return null;
        return workspaceMembershipRepository.setActiveProject(
          input.userId,
          input.workspaceId,
          input.projectId,
          tx,
        );
      },
    );

    if (input.projectId !== null) {
      await recordLastActiveProjectBestEffort(input.userId, input.projectId);
    }
  },

  /**
   * 8.8.28 — record the user's GLOBAL last-active project from a WORKSPACE they
   * just switched into: a direct workspace switch, the workspace an org switch
   * re-points to, or a freshly-created workspace once it has a project. Resolves
   * the destination workspace's active project via `getActiveProject` and
   * mirrors it onto `User.lastActiveProjectId`. Entirely best-effort: a
   * workspace with no resolvable project (e.g. brand-new, still empty) is a
   * silent no-op, and any failure — resolution or the pointer write — is
   * swallowed, because recording the landing target must never fail the switch
   * that triggered it.
   */
  async recordLastActiveProjectForWorkspace(userId: string, workspaceId: string): Promise<void> {
    try {
      const active = await projectsService.getActiveProject(userId, workspaceId);
      if (active) {
        await recordLastActiveProjectBestEffort(userId, active.id);
      }
    } catch (err) {
      console.warn(
        '[projectsService.recordLastActiveProjectForWorkspace] failed to resolve/record global last-active pointer; ignoring',
        { userId, workspaceId, error: err instanceof Error ? err.message : err },
      );
    }
  },

  /**
   * Asserts the user is a member of the workspace, throwing NotAMemberError
   * otherwise. Reuses the workspaces-domain error rather than duplicating a
   * project-specific one.
   *
   * The hottest of the twelve gates MOTIR-2527 re-routed — every one of the 1048
   * measured `NotAMemberError`s came through this line. `readMembership` binds the
   * GUCs `membership_visible_active_or_own` reads; the `db`-singleton lookup it
   * replaces bound none, so under `motir_app` the row was invisible and a workspace
   * OWNER was told they were not a member of their own workspace.
   */
  async assertMembership(userId: string, workspaceId: string): Promise<void> {
    // `readReachRole`, not a bare membership read (MOTIR-6308): the org Owner
    // acts in every workspace of the org, member or not.
    const role = await readReachRole(userId, workspaceId);
    if (!role) throw new NotAMemberError(userId, workspaceId);
  },

  /**
   * Asserts the project exists and belongs to the given workspace. Guards
   * cross-workspace writes (a member of workspace A can't rename/archive a
   * project that lives in workspace B). Returns the Project for callers
   * that want it.
   *
   * USERLESS (MOTIR-2685): the signature carries a `workspaceId` and no actor, so the
   * read binds the WORKSPACE tier — `readProjectForService` → `withWorkspaceServiceContext`.
   * It used to say "uses the `db` singleton — only safe under the BYPASSRLS dev role",
   * which was accurate and was also a defect left standing: unbound, the
   * `project_workspace_or_system_read` policy compared against NULL under `motir_app`,
   * so this gate threw `ProjectNotFoundError` for a project the caller owns rather than
   * admitting it. The `workspaceId` comes from the caller's already-resolved service
   * context, never off the wire (`withWorkspaceServiceContext`'s security constraint);
   * the in-tx variant below is still what a caller inside a bound transaction uses.
   *
   * Both refusals stay, and the distinction is deliberate (see `getByKey` below for why
   * the caller-supplied path must NOT make it).
   *
   * ⚠️ BUT WHICH ONE YOU GET DEPENDS ON THE ROLE (MOTIR-2776). Under BYPASSRLS the read
   * returns the foreign row and the explicit comparison refuses it —
   * `ProjectWorkspaceMismatchError`. Under `motir_app` the policy hides the row first,
   * so `!project` fires and the refusal is `ProjectNotFoundError`; the comparison below
   * is then unreachable, BY DESIGN and not by accident.
   *
   * That is the better of the two answers and is why it was adopted rather than worked
   * around: a mismatch error confirms to its caller that the id exists somewhere else in
   * the system, which is exactly what tenant isolation should not disclose. Every
   * comparable tool 404s a resource you cannot see. Nothing is lost at the transport —
   * the only consumer that names both (`app/api/_test/work-items/route.ts`) maps them to
   * the same `notFound()`, so no route, DTO or copy distinguishes them.
   *
   * The comparison stays as DEFENCE IN DEPTH: it is what still refuses a foreign row if
   * a policy is ever wrong, and it is the arm that carries the check off-cloud and in any
   * bypass context. Unreachable-under-the-role is not the same as dead.
   */
  async assertProjectInWorkspace(projectId: string, workspaceId: string): Promise<Project> {
    const project = await readProjectForService(projectId, workspaceId);
    if (!project) throw new ProjectNotFoundError(projectId);
    if (project.workspaceId !== workspaceId) {
      throw new ProjectWorkspaceMismatchError(projectId, workspaceId);
    }
    return project;
  },

  /**
   * Resolve a project by its `PROD`-style `identifier` ("key") within the
   * actor's workspace — the lookup the agent-dispatch endpoints (`GET
   * /api/ready` 7.0.4, `POST /api/ready/next` 7.0.5) use to turn a stable
   * `?projectKey=PROD` into a `projectId` the work-items service can scope on.
   *
   * No existence leak (PRODECT_FINDINGS #26). Scoping the read to
   * `ctx.workspaceId` makes "no such project" and "a project that exists in
   * ANOTHER workspace" indistinguishable — both return null here and throw the
   * SAME `ProjectNotFoundError`, which the route maps to 404 (never a 403 that
   * would confirm a cross-tenant key exists). This deliberately differs from
   * `assertProjectInWorkspace`, whose `ProjectWorkspaceMismatchError` is for
   * INTERNAL callers that already hold a trusted id; `getByKey` takes
   * caller-supplied input off the wire, so it must not distinguish the cases.
   *
   * The `key` is upper-cased before lookup: identifiers are canonical
   * uppercase (the derivation rule above), so a CLI passing `prod` resolves
   * the same project as `PROD` — friendlier for the BYOK consumer, and never
   * ambiguous because two identifiers can't differ only by case under the
   * unique constraint.
   *
   * RLS-aware: the read runs inside `withWorkspaceContext` so the project RLS
   * policy exposes the row under the non-bypass motir_app role (the wrapper
   * binds the workspace GUC the policy keys on); under the dev/CI BYPASSRLS
   * role the wrapper is a behavioural no-op.
   */
  async getByKey(key: string, ctx: WorkspaceContext): Promise<ProjectDTO> {
    const { project } = await projectsService.resolveByKey(key, ctx);
    return project;
  },

  /**
   * Alias-aware project-by-key resolution (Story 6.8 · Subtask 6.8.2) — the READ
   * counterpart to the live-only write resolver (`resolveProjectByKeyInTx`,
   * which the admin write path keeps alias-blind on purpose). Resolves the LIVE
   * identifier first and the retired-key alias table on a miss — via the single
   * central `resolveProjectByKeyWithAliasInTx`, so alias resolution lives in
   * exactly ONE place — and returns the project DTO PLUS a `viaAlias` flag so the
   * CALLER decides serve-vs-redirect: the `/api/projects/[key]` routes SERVE on
   * an alias hit (old keys just work — the DTO carries the canonical identifier,
   * the verified Jira REST behaviour), while the issue pages 308-redirect to the
   * canonical URL. Browse-gated exactly like the old getByKey, so a non-browser
   * reads as ProjectNotFoundError → 404 (no existence leak) whether the key is
   * live or an alias — the gate runs inside the tx so its membership reads share
   * the RLS workspace GUC. `getByKey` now delegates here, so the agent-dispatch
   * endpoints transparently resolve retired keys too; the hot path stays a
   * single project-row fetch (no alias query on a live hit).
   *
   * ⚠️ THE GATE'S OWN REFUSAL IS TRANSLATED HERE, AND THAT IS THE CONTRACT
   * (MOTIR-5320). `assertCanBrowse` refuses a non-browser with
   * `ProjectAccessDeniedError`, which is NOT a `ProjectNotFoundError` — so until
   * this translation existed the sentence above was false for a workspace member
   * who is not on a private project: every route mapping only the not-found error
   * let the refusal escape as a 500, and every route whose mapper knew the denial
   * answered 403 with the project's internal id in the body. It is re-thrown as
   * the SAME `ProjectNotFoundError(key)` the resolver throws on a miss, so the
   * refusal carries the key the caller typed and nothing else — the answer is
   * byte-identical to a key that was never created. The token-binding refusal the
   * gate raises (already a not-found, but naming the project id) takes the same
   * path. Translated at the owner rather than mapped per route, so a route that
   * resolves by key is correct without knowing this; `tests/permissions/
   * storyGate.test.ts` guard 4 holds the other half — every such route maps the
   * not-found error at all.
   */
  async resolveByKey(
    key: string,
    ctx: WorkspaceContext,
  ): Promise<{ project: ProjectDTO; viaAlias: boolean }> {
    return withWorkspaceContext(ctx, async (tx) => {
      const { project, viaAlias } = await resolveProjectByKeyWithAliasInTx(
        key,
        ctx.workspaceId,
        tx,
      );
      try {
        await projectAccessService.assertCanBrowse(project.id, ctx, tx);
      } catch (err) {
        if (err instanceof ProjectAccessDeniedError || err instanceof ProjectNotFoundError) {
          throw new ProjectNotFoundError(key);
        }
        throw err;
      }
      return { project: toProjectDTO(project), viaAlias };
    });
  },

  /**
   * In-transaction variant of assertProjectInWorkspace. Production-correct:
   * the read happens through the supplied `tx`, so under the non-bypass
   * motir_app role the project RLS policy gates the row using the same
   * workspace GUC bound by the enclosing withWorkspaceContext. (The
   * non-tx variant above queries via `db` and would return NULL on an
   * RLS-enabled connection without the GUC — only the BYPASSRLS dev role
   * makes it work.)
   */
  async assertProjectInWorkspaceInTx(
    projectId: string,
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<Project> {
    const project = await projectRepository.findById(projectId, tx);
    if (!project) throw new ProjectNotFoundError(projectId);
    // Same role-dependent taxonomy as `assertProjectInWorkspace` above (MOTIR-2776):
    // under `motir_app` the policy hides a foreign row, so this arm is unreachable and
    // the refusal arrives as `ProjectNotFoundError`. It stays as defence in depth.
    if (project.workspaceId !== workspaceId) {
      throw new ProjectWorkspaceMismatchError(projectId, workspaceId);
    }
    return project;
  },

  /**
   * Resolve the user's active project within a workspace. Returns a
   * ProjectDTO (or null when no resolvable project exists). Resolution
   * order:
   *
   *   1. The membership row's `activeProjectId` pointer — IF it's still set
   *      and the project still exists in this workspace. Per PRODECT_FINDINGS
   *      #29.2 we now ACCEPT an archived pinned project here and surface it
   *      (the DTO carries `archivedAt`) so the shell can flag it with an
   *      "Archived" pill, rather than silently swapping the user onto a
   *      different project. The actor who archives a project has their own
   *      pointer cleared by `archiveProject`, so this branch only surfaces an
   *      archived project for OTHER members who still had it pinned.
   *   2. Recovery — the pointer is null (never set / cleared on archive) or
   *      stale (points at a hard-deleted or cross-workspace project) while
   *      ≥1 non-archived project exists. PRODECT_FINDINGS #29.3: auto-select
   *      the first non-archived project (createdAt asc — same ordering as the
   *      switcher), PERSIST it back onto the membership row so the pointer
   *      self-heals, and — when the pointer was set-but-unresolvable (a real
   *      inconsistency, not merely unset) — log a structured warning so we
   *      can measure how often it fires in production.
   *   3. null — no resolvable pinned project AND no non-archived projects
   *      (a fresh workspace, or one whose every project is archived).
   *
   * Reads + the recovery write run inside withWorkspaceContext so the project
   * RLS policy exposes rows (and the membership UPDATE's WITH CHECK passes)
   * under the non-bypass motir_app role; under the dev BYPASSRLS role the
   * wrapper is a behavioral no-op. Threading the membership read through the
   * same transaction keeps the resolver atomic: the pointer and the project
   * it names are read in the same snapshot, so a concurrent setActiveProject
   * can't shear the result.
   */
  /**
   * Whether the no-project shell offers this person a door to CREATE a project
   * (Story MOTIR-6169 · MOTIR-6548 · `design/shell/no-project--limited.mock.html`
   * S3). There is no create-project permission in the catalogue — any workspace
   * member may create one — so the door follows ENTRY instead: it is withheld
   * from a LIMITED member (not a Manager), who would be handed a project they
   * are not added to and so could not enter. Everyone else keeps it: a Full
   * member whose every project is Members only, a Manager, and the org Owner /
   * an Admin reaching a workspace they never joined (no membership row).
   */
  async canOfferCreateProject(userId: string, workspaceId: string): Promise<boolean> {
    return withWorkspaceContext({ userId, workspaceId }, async (tx) => {
      const membership = await workspaceMembershipRepository.findByUserAndWorkspaceWithWorkspace(
        userId,
        workspaceId,
        tx,
      );
      if (!membership) return true;
      return membership.workspaceRole === 'manager' || membership.accessScope !== 'limited';
    });
  },

  async getActiveProject(userId: string, workspaceId: string): Promise<ProjectDTO | null> {
    const resolved = await resolveActiveProjectInContext(userId, workspaceId);
    if (resolved !== NO_PROJECT_IN_WORKSPACE) return resolved;

    // ── The self-heal (MOTIR-4870) ────────────────────────────────────────
    // A member of this workspace, and the workspace has no project. That is
    // the one state "you are always in a project" forbids, and it is reached
    // by three paths, not one: a fresh registration, a workspace created from
    // the org menu (`createWorkspace` seeds no project), and archiving the
    // last project.
    //
    // ⚠️ It runs OUTSIDE the transaction above, for the same reason
    // `workspacesService.resolveActiveWorkspace` runs ITS self-heal outside
    // its own: `ensureDefaultProject` owns a transaction with a FOR UPDATE
    // lock, and nesting one inside another on the same connection deadlocks.
    await projectsService.ensureDefaultProject({ workspaceId, actorUserId: userId });

    // Re-resolve rather than returning the ensured row directly: the resolver
    // is what PERSISTS the `activeProjectId` pointer, and re-entering it heals
    // the pointer through the one code path that owns that write instead of a
    // second copy of it. Bounded to ONE retry by construction — the sentinel
    // on a second pass means the heal produced nothing, and a resolver that
    // looped here would spin on whatever prevented it.
    const healed = await resolveActiveProjectInContext(userId, workspaceId);
    return healed === NO_PROJECT_IN_WORKSPACE ? null : healed;
  },

  // ── Story 6.8 — edit project details + change project key ──────────────────
  // All three write methods are PROJECT-ADMIN gated (the 6.4.3 capability, via
  // projectAccessService.assertCanManage: a non-browser reads as
  // ProjectNotFoundError → 404 so the project stays hidden; a browser who is not
  // an admin → NotProjectAdminError → 403). The project is resolved by its
  // workspace-scoped key INSIDE the transaction (one method = one transaction)
  // so the gate read and the write share a snapshot, and a key naming a project
  // in ANOTHER workspace is indistinguishable from a missing one (no existence
  // leak — same shape as getByKey / projectMembersService).

  /**
   * Read a project's details (the editable Details surface, Story 6.8.4) — the
   * DTO WITH `previousKeys` loaded. BROWSE-gated (assertCanBrowse): anyone who
   * can see the project reads its details; the read-only-for-non-admins
   * rendering is the UI's concern (6.4.6 grammar). Separate from `getByKey`
   * (which the agent-dispatch endpoints use) precisely so the hot key-resolution
   * path keeps its single project-row fetch with no alias join.
   */
  async getDetails(key: string, ctx: WorkspaceContext): Promise<ProjectDTO> {
    return withWorkspaceContext(ctx, async (tx) => {
      const project = await resolveProjectByKeyInTx(key, ctx.workspaceId, tx);
      await projectAccessService.assertCanBrowse(project.id, ctx, tx);
      const aliases = await projectKeyAliasRepository.findManyByProject(project.id, tx);
      return toProjectDTO(project, aliases);
    });
  },

  /**
   * Update a project's name and/or avatar (Story 6.8). Admin-gated. `name` is
   * trimmed + non-empty; the `slug` is NOT regenerated — it is a create-time
   * artifact no URL consumes (recorded decision), so a rename keeps every
   * existing slug-addressed link working. `image` is the project's LOGO — an
   * object key gated to this project's own prefix; `null` clears it (the project
   * then renders no mark at all), and an absent field is left untouched. Returns
   * the DTO with `previousKeys` (the details-surface shape).
   */
  async updateDetails(input: {
    key: string;
    ctx: WorkspaceContext;
    name?: string;
    image?: string | null;
  }): Promise<ProjectDTO> {
    // The object key of a REPLACED/removed project image, captured inside the
    // transaction and collected only AFTER it commits (below). A blob delete is
    // an external side effect: inside the tx it would hold the row lock across
    // network I/O, and — the reason that actually bites — a rolled-back update
    // would leave the row still pointing at an object we had already destroyed.
    let oldImageKeyToDelete: string | null = null;

    const dto = await withWorkspaceContext(input.ctx, async (tx) => {
      const project = await resolveProjectByKeyInTx(input.key, input.ctx.workspaceId, tx);
      await projectAccessService.assertCanManage(project.id, input.ctx, tx);

      const data: { name?: string; image?: string | null } = {};
      if (input.name !== undefined) {
        const trimmed = input.name.trim();
        if (!trimmed) throw new InvalidProjectNameError();
        data.name = trimmed;
      }
      if (input.image !== undefined) {
        const image = input.image; // string (set) | null (remove)
        // A non-null value must be OUR object under THIS project's prefix — the
        // gate that stops one project pointing its mark at another's blob.
        if (image !== null && !isOwnProjectImageRef(image, project.id)) {
          throw new InvalidProjectImageError();
        }
        data.image = image;
        // The prior image is ours to collect iff it is actually CHANGING and it
        // is one of our own objects. `storedAssetKey` reduces either storage form
        // (a bare key, or an absolute URL on the configured public base) to the
        // object the GC deletes.
        if (project.image && project.image !== image) {
          oldImageKeyToDelete = storedAssetKey(project.image);
        }
      }

      const updated = await projectRepository.update(project.id, data, tx);
      const aliases = await projectKeyAliasRepository.findManyByProject(project.id, tx);
      return toProjectDTO(updated, aliases);
    });

    // AFTER the commit (CLAUDE.md: external side effects live outside the
    // transaction), so a rolled-back update can never orphan a still-referenced
    // object. `deletePublicAsset` is idempotent, so a retry is safe.
    if (oldImageKeyToDelete) {
      await deletePublicAsset(oldImageKeyToDelete);
    }

    return dto;
  },

  /**
   * Store an uploaded project LOGO and return its object KEY (MOTIR-2677) — the
   * backend `POST /api/upload/project-image` is the thin HTTP layer over. Writes
   * to the per-PROJECT `projects/<projectId>/` prefix so the returned key passes
   * `updateDetails`'s `isOwnProjectImageRef` gate; the caller then PATCHes it as
   * `image`. Returns a key rather than a URL so no hosting origin is persisted —
   * `storedAssetUrl` composes the URL on read, at the DTO boundary.
   *
   * ⚠️ **ADMIN-GATED BEFORE A SINGLE BYTE IS STORED**, which is the one place
   * this deliberately differs from `usersService.uploadAvatar`. An avatar's owner
   * IS the session user, so that route needs no further question. A project logo
   * lands under a prefix keyed to a PROJECT, so without this gate any signed-in
   * member of any workspace could write objects into any project's prefix — they
   * could never make one APPEAR (that is `updateDetails`'s gate) but they could
   * consume storage and plant objects a later reader would read as the project's.
   * Gate the write, not only the attach.
   *
   * Keeps NO audit row: a logo's lifecycle is owned entirely by `Project.image`
   * and its GC by `updateDetails`, exactly as an avatar's is by `User.image`.
   */
  async uploadImage(input: {
    key: string;
    ctx: WorkspaceContext;
    file: File;
  }): Promise<{ key: string }> {
    const projectId = await withWorkspaceContext(input.ctx, async (tx) => {
      const project = await resolveProjectByKeyInTx(input.key, input.ctx.workspaceId, tx);
      await projectAccessService.assertCanManage(project.id, input.ctx, tx);
      return project.id;
    });

    // The narrow project-logo policy, not the shared attachment allowlist — see
    // `lib/projects/imageUpload.ts` for why the two differ.
    if (input.file.size > PROJECT_IMAGE_MAX_BYTES) {
      throw new FileTooLargeError(PROJECT_IMAGE_MAX_BYTES);
    }
    if (!isProjectImageType(input.file.type)) {
      throw new UnsupportedFileTypeError(input.file.type);
    }

    const pathname = `${projectImagePrefix(projectId)}${input.file.name}`;
    return putPublicAsset(pathname, input.file, input.file.type);
  },

  /**
   * Read the project's public HERO — the three fields `motir.co/p/<key>` renders
   * from what an admin wrote: the README body, the tagline and the tags. The
   * initial values for the **Settings › Project › Public page** room
   * (`design/projects/design-notes.md` § *Public page — the room in project
   * settings*, MOTIR-4205 · MOTIR-4243).
   *
   * A plain browse-scoped read; the WRITE ({@link setPublicOverview}) is
   * admin-gated. Each field is independently nullable — `publicOverviewMd` /
   * `publicTagline` are `null` until authored (the public page falls back to its
   * auto-intro for the first), and `publicTags` is `[]` rather than null, which
   * is the column's own default.
   *
   * ⚠️ WIDENED FROM `getPublicOverview`, WHICH RETURNED THE BODY ALONE
   * (MOTIR-4243). That method was the 6.12.8 read for the in-place editor on the
   * app-hosted public page, and it lost its last caller when MOTIR-3951 deleted
   * that page — a tested method with nothing calling it, which is exactly the
   * shape the room's own door was found in. The room needs all three fields, so
   * the read is widened rather than joined by a second one that would run the
   * same query. (The `getPublicOverview` in `lib/publicProjects/viewerContext.ts`
   * is an unrelated `cache()` wrapper over `publicProjectsService.getOverview` —
   * a name collision, not this method.)
   */
  async getPublicHero(input: { key: string; ctx: WorkspaceContext }): Promise<{
    publicOverviewMd: string | null;
    publicTagline: string | null;
    publicTags: string[];
  }> {
    return withWorkspaceContext(input.ctx, async (tx) => {
      const project = await resolveProjectByKeyInTx(input.key, input.ctx.workspaceId, tx);
      return {
        publicOverviewMd: project.publicOverviewMd,
        publicTagline: project.publicTagline,
        publicTags: project.publicTags,
      };
    });
  },

  /**
   * Set the project's public HERO fields — the Overview/README body (Story 6.12
   * · Subtask 6.12.8) plus the tagline + tags (Story 6.16 · Subtask 6.16.3, the
   * in-place public-page editing). Admin-gated (the same `assertCanManage` gate
   * as `updateDetails`). A PARTIAL author: each field is optional, so an absent
   * field is left untouched (the `updateDetails` idiom) and a caller can save one
   * field in place without clobbering the others. Validation per field:
   *   - `publicOverviewMd` — trimmed; empty clears it (`null`); capped at
   *     `PUBLIC_OVERVIEW_MAX_LENGTH` (`ProjectOverviewTooLongError`).
   *   - `publicTagline` — trimmed; empty / `null` clears it (`null`); capped at
   *     `PUBLIC_TAGLINE_MAX_LENGTH` (`ProjectTaglineTooLongError`).
   *   - `publicTags` — trimmed + empties dropped + de-duplicated; each capped at
   *     `PUBLIC_TAG_MAX_LENGTH` and the count at `PUBLIC_TAGS_MAX_COUNT`
   *     (`ProjectTagsInvalidError`).
   * One transaction. Returns the project DTO (the inline save reads the success
   * response as confirmation — no whole-tree refresh).
   */
  async setPublicOverview(input: {
    key: string;
    ctx: WorkspaceContext;
    publicOverviewMd?: string;
    publicTagline?: string | null;
    publicTags?: string[];
  }): Promise<ProjectDTO> {
    // Validate + shape the partial write BEFORE opening the transaction (no DB
    // touch on a rejected edit).
    const data: {
      publicOverviewMd?: string | null;
      publicTagline?: string | null;
      publicTags?: string[];
    } = {};

    if (input.publicOverviewMd !== undefined) {
      const trimmed = input.publicOverviewMd.trim();
      if (trimmed.length > PUBLIC_OVERVIEW_MAX_LENGTH) {
        throw new ProjectOverviewTooLongError(PUBLIC_OVERVIEW_MAX_LENGTH);
      }
      data.publicOverviewMd = trimmed.length > 0 ? trimmed : null;
    }

    if (input.publicTagline !== undefined) {
      const trimmed = (input.publicTagline ?? '').trim();
      if (trimmed.length > PUBLIC_TAGLINE_MAX_LENGTH) {
        throw new ProjectTaglineTooLongError(PUBLIC_TAGLINE_MAX_LENGTH);
      }
      data.publicTagline = trimmed.length > 0 ? trimmed : null;
    }

    if (input.publicTags !== undefined) {
      data.publicTags = normalizePublicTags(input.publicTags);
    }

    return withWorkspaceContext(input.ctx, async (tx) => {
      const project = await resolveProjectByKeyInTx(input.key, input.ctx.workspaceId, tx);
      await projectAccessService.assertCanManage(project.id, input.ctx, tx);

      const updated = await projectRepository.setPublicOverview(project.id, data, tx);
      const aliases = await projectKeyAliasRepository.findManyByProject(project.id, tx);
      return toProjectDTO(updated, aliases);
    });
  },

  /**
   * Change a project's key (identifier) mid-project, Jira-faithfully (Story
   * 6.8). Admin-gated. ONE transaction:
   *   1. resolve + admin-gate the project by its CURRENT key;
   *   2. FOR-UPDATE lock the project row (the lock-before-read-derived-update
   *      rule) so a concurrent rename OR issue creation serializes on it, then
   *      RE-READ the identifier under the lock (the committed-current value);
   *   3. no-op guard (new == current → IdentifierUnchangedError);
   *   4. collision guards across ONE key namespace — a LIVE identifier of
   *      another project → IdentifierTakenError; an ALIAS of another project →
   *      IdentifierReservedError; the project's OWN alias → RECLAIM (delete that
   *      alias row so the key goes live again — the verified revert path);
   *   5. a SINGLE bulk `UPDATE work_item SET identifier = <new>-<key>` (the
   *      identifier is derived data — no per-row loop, no revision rows, the
   *      `key` number untouched); this IS the "re-index", synchronous + atomic;
   *   6. record the OLD key as an alias (reserve it — old links keep working);
   *   7. set `project.identifier` to the new key.
   * The new key is validated STRICTLY (rejected, not coerced — see
   * isValidIdentifierShape). Returns the DTO with `previousKeys`.
   */
  async changeKey(input: {
    key: string;
    newKey: string;
    ctx: WorkspaceContext;
  }): Promise<ProjectDTO> {
    const requested = input.newKey.trim().toUpperCase();
    if (!isValidIdentifierShape(requested)) throw new InvalidIdentifierError(input.newKey);
    const { workspaceId } = input.ctx;

    return withWorkspaceContext(input.ctx, async (tx) => {
      const resolved = await resolveProjectByKeyInTx(input.key, workspaceId, tx);
      await projectAccessService.assertCanManage(resolved.id, input.ctx, tx);

      // Serialize on the project row, then re-read the current key under the
      // lock — a concurrent rename committed between the resolve and the lock is
      // now visible, and a concurrent issue creation (whose allocateWorkItemNumber
      // UPDATEs this same row) blocks until we commit.
      await projectRepository.lockById(resolved.id, tx);
      const locked = await projectRepository.findById(resolved.id, tx);
      if (!locked) throw new ProjectNotFoundError(input.key);
      const current = locked.identifier;

      if (requested === current) throw new IdentifierUnchangedError(current);

      // Collision guard across the single (live identifiers ∪ aliases) namespace.
      const liveOther = await projectRepository.findByIdentifier(workspaceId, requested, tx);
      if (liveOther && liveOther.id !== resolved.id) throw new IdentifierTakenError(requested);

      const alias = await projectKeyAliasRepository.findByWorkspaceAndIdentifier(
        workspaceId,
        requested,
        tx,
      );
      if (alias) {
        if (alias.projectId !== resolved.id) throw new IdentifierReservedError(requested);
        // Reclaiming the project's OWN previous key — delete that alias so the
        // key becomes live again (the verified Jira revert path).
        await projectKeyAliasRepository.deleteByWorkspaceAndIdentifier(workspaceId, requested, tx);
      }

      // The bulk rewrite (one statement) + reserve the old key + set the new key.
      //
      // Concurrency backstop (the rename∥rename race). The FOR-UPDATE lock above
      // serializes two concurrent renames, and the loser SHOULD re-read the
      // now-committed key under the lock and bail at a pre-check (steps 3–4). But
      // under load the loser can still act on a stale snapshot — slipping past the
      // guards and reaching these writes, where the duplicate old-key alias create
      // trips the DB unique constraint and a raw P2002 surfaces. A raw DB error
      // must NEVER escape this service, so translate it to the typed conflict
      // callers handle — the requested key is no longer freely assignable by this
      // losing attempt. The throw rolls this attempt back; the winner's
      // single-valued end state stands. (The OTHER race-loss outcome — the loser
      // resolving AFTER the winner commits, when the old key is already an alias —
      // is a plain ProjectNotFoundError from the deliberately-not-alias-aware
      // resolve; both are legitimate, non-corrupting outcomes.)
      try {
        await workItemRepository.rewriteIdentifiersForProject(resolved.id, requested, tx);
        await projectKeyAliasRepository.create(
          { workspaceId, projectId: resolved.id, identifier: current },
          tx,
        );
        const updated = await projectRepository.updateIdentifier(resolved.id, requested, tx);

        const aliases = await projectKeyAliasRepository.findManyByProject(resolved.id, tx);
        return toProjectDTO(updated, aliases);
      } catch (err) {
        if (isUniqueViolation(err)) throw new IdentifierTakenError(requested);
        throw err;
      }
    });
  },

  /**
   * Release a retired key (Story 6.8 — the Jira Cloud "Previous project keys"
   * remove): delete one of the project's alias rows, un-reserving the key (it
   * becomes available to other projects) and BREAKING its old links (they 404
   * thereafter — the verified mirror consequence). Admin-gated. A key that is
   * not one of THIS project's aliases → AliasNotFoundError (404). Returns the
   * DTO with the remaining `previousKeys`.
   */
  async releaseAlias(input: {
    key: string;
    alias: string;
    ctx: WorkspaceContext;
  }): Promise<ProjectDTO> {
    const aliasKey = input.alias.trim().toUpperCase();
    return withWorkspaceContext(input.ctx, async (tx) => {
      const project = await resolveProjectByKeyInTx(input.key, input.ctx.workspaceId, tx);
      await projectAccessService.assertCanManage(project.id, input.ctx, tx);

      const removed = await projectKeyAliasRepository.deleteByProjectAndIdentifier(
        project.id,
        aliasKey,
        tx,
      );
      if (removed === 0) throw new AliasNotFoundError(aliasKey);

      const fresh = await projectRepository.findById(project.id, tx);
      const aliases = await projectKeyAliasRepository.findManyByProject(project.id, tx);
      return toProjectDTO(fresh ?? project, aliases);
    });
  },
};

/**
 * Resolve a project by its workspace-scoped key inside a transaction, throwing
 * ProjectNotFoundError when no LIVE project carries it (no existence leak — a
 * key in another workspace, or a key that is only an ALIAS, is indistinguishable
 * from a missing project; alias-aware resolution is Subtask 6.8.2's job, not the
 * admin write path's). Mirrors projectMembersService.resolveProjectInTx.
 */
async function resolveProjectByKeyInTx(
  key: string,
  workspaceId: string,
  tx: Prisma.TransactionClient,
): Promise<Project> {
  const identifier = key.trim().toUpperCase();
  const project = await projectRepository.findByIdentifier(workspaceId, identifier, tx);
  if (!project) throw new ProjectNotFoundError(key);
  return project;
}
