import { NextResponse } from 'next/server';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';
import { parsePage } from '@/lib/issues/issueListView';
import { releaseErrorResponse } from '@/lib/releases/errorResponse';
import { readReleaseDelete, readReleaseEdit } from '@/lib/releases/requestBody';
import { releasePageService } from '@/lib/services/releasePageService';
import { releaseService } from '@/lib/services/releaseService';

// /api/projects/[key]/releases/[releaseId] — one release (Story MOTIR-7138 ·
// MOTIR-13853). Everyone who can browse the project reads it, and a project administrator
// changes it. One that has gone out refuses both changes with a 409.
//
// GET    ?page= → 200 the release, its progress and one page of its cards (MOTIR-13921)
// PATCH  { version? | releaseDate? | description? } → 200 the release as stored
// DELETE { moveCardsTo? } → 204. The release's cards go to that open release, or out of any
//        for null; with no choice, a release that has cards is a 409 (MOTIR-13922)

type Params = { params: Promise<{ key: string; releaseId: string }> };

export async function GET(req: Request, { params }: Params): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { key, releaseId } = await params;
  const page = parsePage(new URL(req.url).searchParams.get('page') ?? undefined);
  try {
    return NextResponse.json(
      await releasePageService.readPage({ key, ctx: gate.ctx, releaseId, page }),
      { headers: { 'Cache-Control': 'private, no-store' } },
    );
  } catch (err) {
    const refused = releaseErrorResponse(err);
    if (refused) return refused;
    throw err;
  }
}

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

export async function DELETE(req: Request, { params }: Params): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { key, releaseId } = await params;
  const read = await readReleaseDelete(req);
  if (!read.ok) return read.response;
  try {
    await releaseService.deleteRelease({ key, ctx: gate.ctx, releaseId, ...read.input });
    return new Response(null, { status: 204 });
  } catch (err) {
    const refused = releaseErrorResponse(err);
    if (refused) return refused;
    throw err;
  }
}
