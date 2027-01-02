import { NextResponse } from 'next/server';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';
import { releaseErrorResponse } from '@/lib/releases/errorResponse';
import { readReleaseEdit } from '@/lib/releases/requestBody';
import { releaseService } from '@/lib/services/releaseService';

// /api/projects/[key]/releases/[releaseId] — one release (Story MOTIR-7138 ·
// MOTIR-13853), for a project administrator. One that has gone out refuses both with a 409.
//
// PATCH  { version? | releaseDate? | description? } → 200 the release as stored
// DELETE → 204

type Params = { params: Promise<{ key: string; releaseId: string }> };

export async function PATCH(req: Request, { params }: Params): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { key, releaseId } = await params;
  const read = await readReleaseEdit(req);
  if (!read.ok) return read.response;
  try {
    return NextResponse.json(
      await releaseService.updateRelease({ key, ctx: gate.ctx, releaseId, input: read.input }),
    );
  } catch (err) {
    const refused = releaseErrorResponse(err);
    if (refused) return refused;
    throw err;
  }
}

export async function DELETE(_req: Request, { params }: Params): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { key, releaseId } = await params;
  try {
    await releaseService.deleteRelease({ key, ctx: gate.ctx, releaseId });
    return new Response(null, { status: 204 });
  } catch (err) {
    const refused = releaseErrorResponse(err);
    if (refused) return refused;
    throw err;
  }
}
