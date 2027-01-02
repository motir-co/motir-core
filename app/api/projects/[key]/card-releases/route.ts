import { NextResponse } from 'next/server';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';
import { readCardReleaseSave } from '@/lib/releases/cardReleaseBody';
import { releaseErrorResponse } from '@/lib/releases/errorResponse';
import { workItemReleaseService } from '@/lib/services/workItemReleaseService';

// POST /api/projects/[key]/card-releases { cardIds, releaseId, skipDone?, confirmedCardIds? }
// → 200 what was saved (`work_item:edit`). Puts the cards into a release, or takes them out
// of theirs: all of them or none (Story MOTIR-7139 · MOTIR-13915).

export async function POST(
  req: Request,
  { params }: { params: Promise<{ key: string }> },
): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { key } = await params;
  const read = await readCardReleaseSave(req);
  if (!read.ok) return read.response;
  try {
    return NextResponse.json(
      await workItemReleaseService.saveCards({ key, ctx: gate.ctx, ...read.input }),
    );
  } catch (err) {
    const refused = releaseErrorResponse(err);
    if (refused) return refused;
    throw err;
  }
}
