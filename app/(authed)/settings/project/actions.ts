'use server';

import { redirect } from 'next/navigation';
import { getSession } from '@/lib/auth';
import { getActiveProject } from '@/lib/projects';
import { projectsService } from '@/lib/services/projectsService';
import { projectPhaseService } from '@/lib/services/projectPhaseService';
import {
  AliasNotFoundError,
  IdentifierReservedError,
  IdentifierTakenError,
  IdentifierUnchangedError,
  InvalidIdentifierError,
  InvalidProjectImageError,
  InvalidProjectNameError,
  NotProjectAdminError,
  ProjectNotFoundError,
  ProjectOverviewTooLongError,
  ProjectPhaseLockedError,
  ProjectTaglineTooLongError,
  ProjectTagsInvalidError,
} from '@/lib/projects/errors';
import { PROJECT_PHASE_VALUES, type ProjectDTO, type ProjectPhase } from '@/lib/dto/projects';
import { AUTHED_LANDING_PATH } from '@/lib/navigation/landing';

// Server Actions for the editable project Details page (Story 6.8 · Subtask
// 6.8.4). Transport only (per CLAUDE.md, Server Actions are the route-layer
// equivalent): resolve session + active project, call ONE service method, and
// translate the typed error into a discriminated RESULT the client maps to its
// i18n string. The service owns the transaction, RLS context, and the
// admin gate — so a non-admin POSTing these directly still fails server-side
// (the UI hide is presentation; the service is the gate).
//
// Why results carry a `code` (not a translated message, unlike the workflow
// actions): the change-key modal renders DISTINCT copy per failure cause — a
// live-key collision vs a reserved-alias collision have distinct remedies — and
// the wording lives ONCE in the `settings.details` i18n catalog (the design
// contract: "the route returns the typed code; 6.8.4 maps code → the string").

interface ResolvedContext {
  userId: string;
  workspaceId: string;
  key: string;
}

async function requireProjectContext(): Promise<ResolvedContext> {
  const session = await getSession();
  if (!session) redirect('/sign-in');
  const ctx = await getActiveProject();
  // ⚠️ RE-POINTED at the landing constant (MOTIR-4874). This spelled
  // `/dashboard` — a route literal under a guard about where a reader with
  // no project goes, which is the exact shape `landing-owner-guard` exists
  // to catch. The branch itself is unreachable now (MOTIR-4870); the
  // literal was reachable by every future reader of this file.
  if (!ctx) redirect(AUTHED_LANDING_PATH);
  return { userId: ctx.userId, workspaceId: ctx.workspaceId, key: ctx.project.identifier };
}

// ── updateDetails (the name — the save bar) ──────────────────────────────────
// The LOGO is not here: it commits on pick, through `updateProjectLogoAction`
// below. This action is the save bar's, and the save bar carries the name.

export type UpdateDetailsResult =
  | { ok: true; project: ProjectDTO }
  | { ok: false; code: 'INVALID_NAME' | 'NOT_ADMIN' | 'UNKNOWN' };

export interface UpdateProjectDetailsInput {
  name?: string;
}

export async function updateProjectDetailsAction(
  input: UpdateProjectDetailsInput,
): Promise<UpdateDetailsResult> {
  const { userId, workspaceId, key } = await requireProjectContext();
  try {
    const project = await projectsService.updateDetails({
      key,
      ctx: { userId, workspaceId },
      name: input.name,
    });
    return { ok: true, project };
  } catch (err) {
    if (err instanceof InvalidProjectNameError) return { ok: false, code: 'INVALID_NAME' };
    if (err instanceof NotProjectAdminError) return { ok: false, code: 'NOT_ADMIN' };
    if (err instanceof ProjectNotFoundError) return { ok: false, code: 'UNKNOWN' };
    throw err;
  }
}

// ── updateLogo (the Details logo row — MOTIR-2678) ───────────────────────────

export type UpdateLogoResult =
  | { ok: true; image: string | null }
  | { ok: false; code: 'INVALID_IMAGE' | 'NOT_ADMIN' | 'UNKNOWN' };

/**
 * Persist (or clear) the project's logo. Takes the object KEY the upload route
 * returned — never a URL — and returns the RESOLVED absolute URL the field
 * renders, so the key never reaches the client. `null` removes the logo, and
 * `updateDetails` collects the replaced object after its transaction commits.
 *
 * Separate from `updateProjectDetailsAction` on purpose: the logo is NOT part of
 * the card's save bar. It commits the moment a file is picked (the account Photo
 * row's behaviour, which this composes), whereas the name batches through Save —
 * folding them together would either make the logo wait for a Save the person
 * did not press, or make the name commit on keystroke.
 */
export async function updateProjectLogoAction(image: string | null): Promise<UpdateLogoResult> {
  const { userId, workspaceId, key } = await requireProjectContext();
  try {
    const project = await projectsService.updateDetails({
      key,
      ctx: { userId, workspaceId },
      image,
    });
    return { ok: true, image: project.image };
  } catch (err) {
    if (err instanceof InvalidProjectImageError) return { ok: false, code: 'INVALID_IMAGE' };
    if (err instanceof NotProjectAdminError) return { ok: false, code: 'NOT_ADMIN' };
    if (err instanceof ProjectNotFoundError) return { ok: false, code: 'UNKNOWN' };
    throw err;
  }
}

// ── updateOverview (the public Overview/README authoring view, 6.12.8) ───────

export type UpdateOverviewResult =
  | { ok: true; project: ProjectDTO }
  | {
      ok: false;
      code: 'TOO_LONG' | 'TAGLINE_TOO_LONG' | 'TAGS_INVALID' | 'NOT_ADMIN' | 'UNKNOWN';
    };

export interface UpdateProjectOverviewInput {
  /** The full public Overview/README Markdown body; empty clears it. Omit to leave unchanged. */
  publicOverviewMd?: string;
  /** The public hero tagline; empty / null clears it. Omit to leave unchanged. */
  publicTagline?: string | null;
  /** The public hero tags (trimmed/deduped/capped server-side). Omit to leave unchanged. */
  publicTags?: string[];
}

export async function updateProjectOverviewAction(
  input: UpdateProjectOverviewInput,
): Promise<UpdateOverviewResult> {
  const { userId, workspaceId, key } = await requireProjectContext();
  try {
    const project = await projectsService.setPublicOverview({
      key,
      ctx: { userId, workspaceId },
      publicOverviewMd: input.publicOverviewMd,
      publicTagline: input.publicTagline,
      publicTags: input.publicTags,
    });
    return { ok: true, project };
  } catch (err) {
    if (err instanceof ProjectOverviewTooLongError) return { ok: false, code: 'TOO_LONG' };
    if (err instanceof ProjectTaglineTooLongError) return { ok: false, code: 'TAGLINE_TOO_LONG' };
    if (err instanceof ProjectTagsInvalidError) return { ok: false, code: 'TAGS_INVALID' };
    if (err instanceof NotProjectAdminError) return { ok: false, code: 'NOT_ADMIN' };
    if (err instanceof ProjectNotFoundError) return { ok: false, code: 'UNKNOWN' };
    throw err;
  }
}

// ── changeKey (the guarded modal flow) ───────────────────────────────────────

export type ChangeKeyResult =
  | { ok: true; project: ProjectDTO }
  | {
      ok: false;
      code:
        | 'INVALID_IDENTIFIER'
        | 'IDENTIFIER_TAKEN'
        | 'IDENTIFIER_RESERVED'
        | 'IDENTIFIER_UNCHANGED'
        | 'NOT_ADMIN'
        | 'UNKNOWN';
    };

export async function changeProjectKeyAction(newKey: string): Promise<ChangeKeyResult> {
  const { userId, workspaceId, key } = await requireProjectContext();
  try {
    const project = await projectsService.changeKey({ key, newKey, ctx: { userId, workspaceId } });
    return { ok: true, project };
  } catch (err) {
    if (err instanceof InvalidIdentifierError) return { ok: false, code: 'INVALID_IDENTIFIER' };
    if (err instanceof IdentifierTakenError) return { ok: false, code: 'IDENTIFIER_TAKEN' };
    if (err instanceof IdentifierReservedError) return { ok: false, code: 'IDENTIFIER_RESERVED' };
    if (err instanceof IdentifierUnchangedError) return { ok: false, code: 'IDENTIFIER_UNCHANGED' };
    if (err instanceof NotProjectAdminError) return { ok: false, code: 'NOT_ADMIN' };
    if (err instanceof ProjectNotFoundError) return { ok: false, code: 'UNKNOWN' };
    throw err;
  }
}

// ── releaseAlias (the Previous-keys "Release" confirm) ───────────────────────

export type ReleaseAliasResult =
  | { ok: true; project: ProjectDTO }
  | { ok: false; code: 'ALIAS_NOT_FOUND' | 'NOT_ADMIN' | 'UNKNOWN' };

export async function releaseProjectKeyAction(alias: string): Promise<ReleaseAliasResult> {
  const { userId, workspaceId, key } = await requireProjectContext();
  try {
    const project = await projectsService.releaseAlias({
      key,
      alias,
      ctx: { userId, workspaceId },
    });
    return { ok: true, project };
  } catch (err) {
    if (err instanceof AliasNotFoundError) return { ok: false, code: 'ALIAS_NOT_FOUND' };
    if (err instanceof NotProjectAdminError) return { ok: false, code: 'NOT_ADMIN' };
    if (err instanceof ProjectNotFoundError) return { ok: false, code: 'UNKNOWN' };
    throw err;
  }
}

// ── setPhase (the Phase room's control — MOTIR-13808) ────────────────────────

export type SetProjectPhaseResult =
  | { ok: true; phase: ProjectPhase }
  | { ok: false; code: 'PHASE_LOCKED' | 'NOT_ADMIN' | 'INVALID_PHASE' | 'UNKNOWN' };

/**
 * Move the project between Developing and Live. `phase` crosses the wire from a
 * client, so its declared type is not evidence: a value outside the two phases is
 * refused here, before any service call.
 */
export async function setProjectPhaseAction(phase: ProjectPhase): Promise<SetProjectPhaseResult> {
  const { userId, workspaceId, key } = await requireProjectContext();
  if (!PROJECT_PHASE_VALUES.includes(phase)) return { ok: false, code: 'INVALID_PHASE' };
  try {
    const stored = await projectPhaseService.setProjectPhase({
      key,
      ctx: { userId, workspaceId },
      phase,
    });
    return { ok: true, phase: stored };
  } catch (err) {
    if (err instanceof ProjectPhaseLockedError) return { ok: false, code: 'PHASE_LOCKED' };
    if (err instanceof NotProjectAdminError) return { ok: false, code: 'NOT_ADMIN' };
    if (err instanceof ProjectNotFoundError) return { ok: false, code: 'UNKNOWN' };
    throw err;
  }
}
