import { NextResponse } from 'next/server';
import { answerReleaseTrains } from '@/lib/releaseTrains/routeHandler';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { releaseTrainService } from '@/lib/services/releaseTrainService';

// POST /api/projects/[key]/release-trains/[trainId]/pause (Story MOTIR-7138 · MOTIR-13853):
// stop scheduling; what is scheduled stays.
// Takes no body. `project:administer`.

type Params = { params: Promise<{ key: string; trainId: string }> };

export async function POST(_req: Request, { params }: Params): Promise<Response> {
  const { key, trainId } = await params;
  return answerReleaseTrains(key, async (project, projectId) => {
    await projectAccessService.assertCanManage(projectId, project.ctx);
    return NextResponse.json(await releaseTrainService.pauseTrain({ ...project, trainId }));
  });
}
