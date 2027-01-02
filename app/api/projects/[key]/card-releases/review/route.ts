import { NextResponse } from 'next/server';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';
import { readCardReleaseReview } from '@/lib/releases/cardReleaseBody';
import { releaseErrorResponse } from '@/lib/releases/errorResponse';
import { workItemReleaseService } from '@/lib/services/workItemReleaseService';

// POST /api/projects/[key]/card-releases/review { cardIds, releaseId | releaseDate } → 200
// what the save would do (`work_item:edit`). It stores nothing; it is a POST because a
// selection can be longer than an address (Story MOTIR-7139 · MOTIR-13915).

export async function POST(
  req: Request,
  { params }: { params: Promise<{ key: string }> },
): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { key } = await params;
  const read = await readCardReleaseReview(req);
  if (!read.ok) return read.response;
  try {
    return NextResponse.json(
      await workItemReleaseService.reviewCards({ key, ctx: gate.ctx, ...read.input }),
    );
  } catch (err) {
    const refused = releaseErrorResponse(err);
    if (refused) return refused;
    throw err;
  }
}
