import { NextResponse } from 'next/server';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';
import { releaseErrorResponse } from '@/lib/releases/errorResponse';
import { readNewRelease } from '@/lib/releases/requestBody';
import { releaseService } from '@/lib/services/releaseService';

// /api/projects/[key]/releases — a live project's releases (Story MOTIR-7138 ·
// MOTIR-13853). The service decides who may call, and in which order it refuses: a
// developing project is a 404 to everyone, before a permission is asked.
//
// GET  → 200 { releases }, planned first and then the released ones (`project:browse`)
// POST { version, releaseDate, description? } → 201 the release (`project:administer`)

type Params = { params: Promise<{ key: string }> };

export async function GET(_req: Request, { params }: Params): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { key } = await params;
  try {
    return NextResponse.json({
      releases: await releaseService.listReleases({ key, ctx: gate.ctx }),
    });
  } catch (err) {
    const refused = releaseErrorResponse(err);
    if (refused) return refused;
    throw err;
  }
}

export async function POST(req: Request, { params }: Params): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { key } = await params;
  const read = await readNewRelease(req);
  if (!read.ok) return read.response;
  try {
    const release = await releaseService.createRelease({ key, ctx: gate.ctx, input: read.input });
    return NextResponse.json(release, { status: 201 });
  } catch (err) {
    const refused = releaseErrorResponse(err);
    if (refused) return refused;
    throw err;
  }
}
