import { NextResponse } from 'next/server';
import { projectHostedAgentSettingsService } from '@/lib/services/projectHostedAgentSettingsService';
import { projectErrorResponse } from '@/lib/projects/projectErrorResponse';
import { HostedModelNotOfferedError, HostedModelsUnavailableError } from '@/lib/hostedRuns/errors';
import {
  isMotirAiUnreadable,
  OrgModelChoiceNotQualifiedError,
  PlannerModelNotOfferedError,
  PlannerModelUnreachableError,
} from '@/lib/ai/errors';
import {
  PROJECT_MODEL_KEYS,
  type UpdateProjectHostedAgentSettingsInput,
} from '@/lib/dto/projectHostedAgentSettings';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';

// GET / PATCH /api/projects/[key]/hosted-agent-settings (Story MOTIR-6989 ·
// MOTIR-6993, widened by MOTIR-12498) — the project's model override for every AI
// function (Planning, Guide, Debug, Ask, Review agent, the four difficulty levels,
// Design run): what it chose, what it inherits and what a job uses.
//
// Thin transport per CLAUDE.md — the session context, ONE service call, typed
// errors mapped:
//   ProjectNotFoundError             → 404 (missing / cross-tenant / non-browsable)
//   PermissionDeniedError            → 403 (PATCH without `ai:configure`)
//   OrgModelChoiceNotQualifiedError  → 403 ORG_MODEL_CHOICE_NOT_QUALIFIED (org below the tier)
//   *ModelNotOfferedError            → 422 HOSTED_MODEL_NOT_OFFERED (nothing written)
//   PlannerModelUnreachableError     → 422 MODEL_UNREACHABLE (nothing written)
//   HostedModelsUnavailableError / motir-ai unreadable → 503 HOSTED_MODELS_UNAVAILABLE

interface RouteParams {
  params: Promise<{ key: string }>;
}

function errorResponse(err: unknown): Response | null {
  if (err instanceof HostedModelNotOfferedError || err instanceof PlannerModelNotOfferedError) {
    return NextResponse.json(
      { code: 'HOSTED_MODEL_NOT_OFFERED', error: err.message, model: err.model },
      { status: 422 },
    );
  }
  if (err instanceof PlannerModelUnreachableError) {
    return NextResponse.json(
      { code: 'MODEL_UNREACHABLE', error: err.message, model: err.model, reason: err.reason },
      { status: 422 },
    );
  }
  if (err instanceof OrgModelChoiceNotQualifiedError) {
    return NextResponse.json(
      {
        code: err.code,
        error: 'This organisation’s plan does not include choosing models.',
      },
      { status: 403 },
    );
  }
  if (err instanceof HostedModelsUnavailableError || isMotirAiUnreadable(err)) {
    return NextResponse.json(
      {
        code: 'HOSTED_MODELS_UNAVAILABLE',
        error: 'The models a Motir agent run may use could not be read. Try again shortly.',
      },
      { status: 503 },
    );
  }
  return projectErrorResponse(err);
}

export async function GET(_req: Request, { params }: RouteParams): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { key } = await params;
  try {
    return NextResponse.json(await projectHostedAgentSettingsService.get(key, gate.ctx), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (err) {
    const res = errorResponse(err);
    if (res) return res;
    throw err;
  }
}

export async function PATCH(req: Request, { params }: RouteParams): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { key } = await params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { code: 'BAD_REQUEST', error: 'Expected a JSON body.' },
      { status: 400 },
    );
  }

  // Forward only the PRESENT keys — the patch is partial, and `null` (a reset)
  // must be forwarded rather than dropped. The service owns every value check.
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json(
      { code: 'BAD_REQUEST', error: 'Expected a JSON object.' },
      { status: 400 },
    );
  }
  const raw = body as Record<string, unknown>;
  const patch: UpdateProjectHostedAgentSettingsInput = {};
  for (const key of PROJECT_MODEL_KEYS) {
    if (key in raw) patch[key] = raw[key] as string | null;
  }

  try {
    return NextResponse.json(await projectHostedAgentSettingsService.update(key, patch, gate.ctx));
  } catch (err) {
    const res = errorResponse(err);
    if (res) return res;
    throw err;
  }
}
