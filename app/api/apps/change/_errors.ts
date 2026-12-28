import { NextResponse } from 'next/server';
import { MotirAiError } from '@/lib/ai/errors';
import {
  DIRECT_CHANGE_CONFIRM_STATUS,
  DIRECT_CHANGE_CONVERSATION_STATUS,
  DirectChangeConfirmRefusedError,
  DirectChangeConversationError,
  DirectChangeCreditRefusedError,
} from '@/lib/buildDirectly/errors';
import { ProjectAccessDeniedError, ProjectNotFoundError } from '@/lib/projects/errors';
import { WorkspacePermissionDeniedError } from '@/lib/workspaces/errors';

// The Change conversation's refusals, mapped to their statuses (Story MOTIR-9816 ·
// MOTIR-13579). Anything this does not recognise is rethrown by the route, so a raw
// datastore error stays a 5xx and never reads as a refusal or an empty thread.

const noStore = { 'Cache-Control': 'private, no-store' };

function notBuildDirectly(): NextResponse {
  return NextResponse.json(
    {
      code: 'direct_change_not_build_directly',
      error: 'This project has no app that was built directly.',
    },
    { status: 404, headers: noStore },
  );
}

export function noActiveProject(): NextResponse {
  return NextResponse.json(
    { code: 'NO_ACTIVE_PROJECT', error: 'No active project.' },
    { status: 404, headers: noStore },
  );
}

/** The request named a project other than the caller's active one. Hidden like any project the caller cannot see. */
export function projectMismatch(): NextResponse {
  return notBuildDirectly();
}

export function badRequest(error: string): NextResponse {
  return NextResponse.json({ code: 'BAD_REQUEST', error }, { status: 400, headers: noStore });
}

export function mapDirectChangeError(err: unknown): NextResponse | null {
  if (err instanceof DirectChangeConversationError) {
    return NextResponse.json(
      {
        code: err.code,
        error: err.message,
        ...(err.running ? { runningChange: err.running } : {}),
      },
      { status: DIRECT_CHANGE_CONVERSATION_STATUS[err.code], headers: noStore },
    );
  }
  if (err instanceof DirectChangeConfirmRefusedError) {
    return NextResponse.json(
      {
        code: err.code,
        error: err.message,
        ...(err.running ? { runningChange: err.running } : {}),
      },
      { status: DIRECT_CHANGE_CONFIRM_STATUS[err.code], headers: noStore },
    );
  }
  if (err instanceof DirectChangeCreditRefusedError) {
    return NextResponse.json(
      { code: err.code, error: err.message },
      { status: 402, headers: noStore },
    );
  }
  // A project the caller cannot see answers exactly as one that is not build-directly.
  if (err instanceof ProjectNotFoundError || err instanceof ProjectAccessDeniedError) {
    return notBuildDirectly();
  }
  // The key the caller lacks, and no role.
  if (err instanceof WorkspacePermissionDeniedError) {
    return NextResponse.json(
      {
        code: err.code,
        error: 'You cannot ask for changes to this app.',
        permission: err.permission,
      },
      { status: 403, headers: noStore },
    );
  }
  // motir-ai could not be reached or refused the job for a reason that is not credit.
  if (err instanceof MotirAiError) {
    return NextResponse.json(
      { code: err.code, error: err.message },
      { status: 502, headers: noStore },
    );
  }
  return null;
}
