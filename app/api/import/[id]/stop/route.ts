import { NextResponse } from 'next/server';
import { importService } from '@/lib/services/importService';
import { importErrorResponse } from '@/lib/import/httpErrors';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';

// POST /api/import/:id/stop (MOTIR-13898) — ask a running import to stop. It ends
// before its next issue and closes as `stopped`, which `GET /api/import/:id` then
// reports; the answer is the import as it stands now.

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;

  const { id } = await params;
  try {
    return NextResponse.json(await importService.stopRun(id, gate.ctx));
  } catch (err) {
    return importErrorResponse(err);
  }
}
