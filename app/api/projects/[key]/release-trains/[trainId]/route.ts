import { NextResponse } from 'next/server';
import type { UpdateReleaseTrainInput } from '@/lib/dto/releaseTrains';
import { answerReleaseTrains, readJsonObject } from '@/lib/releaseTrains/routeHandler';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { releaseTrainService } from '@/lib/services/releaseTrainService';

// PATCH /api/projects/[key]/release-trains/[trainId] (Story MOTIR-7138 · MOTIR-13853):
// store the fields the body names and answer the train as it was re-scheduled. A field
// left out keeps its value. `project:administer`.

type Params = { params: Promise<{ key: string; trainId: string }> };

export async function PATCH(req: Request, { params }: Params): Promise<Response> {
  const { key, trainId } = await params;
  return answerReleaseTrains(key, async (project, projectId) => {
    await projectAccessService.assertCanManage(projectId, project.ctx);
    const read = await readJsonObject(req);
    if (!read.ok) return read.response;
    const input: UpdateReleaseTrainInput = read.body;
    return NextResponse.json(await releaseTrainService.updateTrain({ ...project, trainId, input }));
  });
}
